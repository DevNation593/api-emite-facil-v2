import type { Kysely, Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import type { DB } from '../database/schema.js';
import { isActive, isPlan, moduleOfDocumentType, PLAN_QUOTAS, withinQuota } from './subscription-rules.js';
import { quotaInUse } from './subscription-usage.js';

const PRODUCTION = '2';

/**
 * Comprueba, dentro de la transacción de la emisión y antes de reservar el secuencial, que la
 * suscripción deja emitir el comprobante:
 * - 403 SUBSCRIPTION_INACTIVE si la cuenta está suspendida, cancelada o vencida, o si la empresa no
 *   tiene cuenta (creada fuera de la API y sin propietario);
 * - 403 MODULE_NOT_ENABLED si la empresa no tiene el submódulo del tipo;
 * - 403 DOCUMENT_QUOTA_REACHED si es de producción y la cuenta ya llegó al cupo del mes, contando los
 *   autorizados en el mes y los que siguen en trámite. El ambiente de pruebas no cuenta.
 * Con cupo, bloquea la fila de la cuenta hasta el final de la transacción: dos emisiones a la vez de la
 * misma cuenta no pasan el cupo entre las dos.
 */
export async function requireEnabledModule(
  db: Kysely<DB> | Transaction<DB>,
  tenantId: string,
  documentType: string,
  environment: string,
  today: string,
): Promise<void> {
  const subscription = await db
    .selectFrom('tenant_subscriptions as s')
    .leftJoin('account_subscriptions as a', 'a.user_id', 's.account_user_id')
    .select(['s.modules', 's.account_user_id', 'a.plan', 'a.status', 'a.valid_until'])
    .where('s.tenant_id', '=', tenantId)
    .executeTakeFirst();
  const account = subscription?.account_user_id ?? null;
  if (
    subscription === undefined ||
    account === null ||
    subscription.status === null ||
    !isActive(subscription.status, subscription.valid_until, today)
  ) {
    throw new ApiException(
      403,
      'SUBSCRIPTION_INACTIVE',
      'La suscripción de la cuenta no está activa: no puede emitir comprobantes',
    );
  }
  if (!subscription.modules.includes(moduleOfDocumentType(documentType))) {
    throw new ApiException(
      403,
      'MODULE_NOT_ENABLED',
      'La suscripción de la empresa no incluye este tipo de comprobante',
    );
  }
  const plan = subscription.plan !== null && isPlan(subscription.plan) ? subscription.plan : 'FREE';
  if (environment !== PRODUCTION || PLAN_QUOTAS[plan] === null) return;
  // Vuelve a leer el plan con la cuenta bloqueada: un cambio del panel a la vez no se pierde.
  const locked = await db
    .selectFrom('account_subscriptions')
    .select('plan')
    .where('user_id', '=', account)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const lockedPlan = isPlan(locked.plan) ? locked.plan : 'FREE';
  if (!withinQuota(lockedPlan, await quotaInUse(db, account, today))) {
    throw new ApiException(
      403,
      'DOCUMENT_QUOTA_REACHED',
      'Llegó al cupo de comprobantes de su plan este mes: suba de plan o espere al mes siguiente',
    );
  }
}
