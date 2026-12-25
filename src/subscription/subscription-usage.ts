import { type Expression, type Kysely, type RawBuilder, sql, type Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import type { DB } from '../database/schema.js';
import { FISCAL_ZONE } from '../sequence/fiscal-clock.js';
import { COMPANIES_PER_ACCOUNT, periodStart, UNCOUNTED_FINAL_STATES } from './subscription-rules.js';

type Db = Kysely<DB> | Transaction<DB>;

const UNCOUNTED = sql.join(UNCOUNTED_FINAL_STATES.map((state) => sql.lit(state)));

/** Códigos de ambiente del SRI. Solo producción cuenta para el cupo. */
export const TESTING = '1';
export const PRODUCTION = '2';

/**
 * Comprobantes de ese ambiente, de todas las empresas de la cuenta, que el SRI autorizó desde la medianoche
 * (Ecuador) del primer día del mes de `today`. Los de producción son lo usado del cupo; los de pruebas solo
 * se muestran.
 */
export function authorizedThisMonth(
  account: Expression<string | null>,
  today: string,
  environment: typeof TESTING | typeof PRODUCTION,
): RawBuilder<string> {
  return sql<string>`(SELECT count(*) FROM fiscal_documents d
    JOIN tenant_subscriptions ts ON ts.tenant_id = d.tenant_id
    WHERE ts.account_user_id = ${account} AND d.environment = ${sql.lit(environment)} AND d.state = 'AUTHORIZED'
      AND d.authorized_at >= (${periodStart(today)}::timestamp AT TIME ZONE ${FISCAL_ZONE}))`;
}

/**
 * Comprobantes de producción de la cuenta que siguen en trámite (ni autorizados ni rechazados): apartan
 * su lugar en el cupo para que una ráfaga de emisiones no lo pase mientras el SRI responde.
 */
function inProgress(account: Expression<string | null>): RawBuilder<string> {
  return sql<string>`(SELECT count(*) FROM fiscal_documents d
    JOIN tenant_subscriptions ts ON ts.tenant_id = d.tenant_id
    WHERE ts.account_user_id = ${account} AND d.environment = '2'
      AND d.state <> 'AUTHORIZED' AND d.state NOT IN (${UNCOUNTED}))`;
}

/** Empresas que cubre la cuenta. */
export function companiesOf(account: Expression<string | null>): RawBuilder<string> {
  return sql<string>`(SELECT count(*) FROM tenant_subscriptions ts WHERE ts.account_user_id = ${account})`;
}

/** Lo que la cuenta lleva del cupo del mes, contando lo que está en trámite. */
export async function quotaInUse(db: Db, accountUserId: string, today: string): Promise<number> {
  const account = sql.val(accountUserId);
  const row = await db
    .selectNoFrom([authorizedThisMonth(account, today, PRODUCTION).as('authorized'), inProgress(account).as('pending')])
    .executeTakeFirstOrThrow();
  return Number(row.authorized) + Number(row.pending);
}

/**
 * Antes de crear una empresa: deja la cuenta de quien la crea (Gratis y activa si es la primera) y
 * comprueba, con la cuenta bloqueada para que dos altas a la vez no pasen el límite, que no tenga ya una
 * empresa (403 COMPANY_LIMIT_REACHED).
 */
export async function reserveCompany(trx: Transaction<DB>, userId: string): Promise<void> {
  await trx.insertInto('account_subscriptions').values({ user_id: userId }).onConflict((oc) => oc.doNothing()).execute();
  await trx
    .selectFrom('account_subscriptions')
    .select('user_id')
    .where('user_id', '=', userId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const row = await trx.selectNoFrom(companiesOf(sql.val(userId)).as('n')).executeTakeFirstOrThrow();
  if (Number(row.n) >= COMPANIES_PER_ACCOUNT) {
    throw new ApiException(403, 'COMPANY_LIMIT_REACHED', 'Cada cuenta lleva una sola empresa');
  }
}

/** Deja la empresa recién creada en la cuenta de quien la creó. */
export async function assignToAccount(trx: Transaction<DB>, tenantId: string, userId: string): Promise<void> {
  await trx
    .updateTable('tenant_subscriptions')
    .set({ account_user_id: userId })
    .where('tenant_id', '=', tenantId)
    .execute();
}
