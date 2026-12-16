import type { Kysely, Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import type { DB } from '../database/schema.js';
import { isActive, moduleOfDocumentType } from './subscription-rules.js';

/**
 * Comprueba, dentro de la transacción de la emisión, que la suscripción de la empresa deja emitir el
 * tipo de comprobante: 403 SUBSCRIPTION_INACTIVE si está suspendida, cancelada o vencida, y 403
 * MODULE_NOT_ENABLED si no tiene el submódulo. Sin suscripción (no debería pasar: la crea un
 * disparador con la empresa) no se emite.
 */
export async function requireEnabledModule(
  db: Kysely<DB> | Transaction<DB>,
  tenantId: string,
  documentType: string,
  today: string,
): Promise<void> {
  const subscription = await db
    .selectFrom('tenant_subscriptions')
    .select(['status', 'valid_until', 'modules'])
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (subscription === undefined || !isActive(subscription.status, subscription.valid_until, today)) {
    throw new ApiException(
      403,
      'SUBSCRIPTION_INACTIVE',
      'La suscripción de la empresa no está activa: no puede emitir comprobantes',
    );
  }
  if (!subscription.modules.includes(moduleOfDocumentType(documentType))) {
    throw new ApiException(
      403,
      'MODULE_NOT_ENABLED',
      'La suscripción de la empresa no incluye este tipo de comprobante',
    );
  }
}
