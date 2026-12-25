import { type Kysely, sql } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import { escapeLike } from '../common/like-terms.js';
import { type PageResponse, pageRequest } from '../common/pagination.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { fiscalDateOf } from '../sequence/fiscal-clock.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';
import { DUE_SOON_DAYS, isPaymentStatus, type PaymentStatus } from './payment-rules.js';
import { requireOffered } from './plan.service.js';
import {
  canonicalModules,
  COMPANIES_PER_ACCOUNT,
  isActive,
  isStatus,
  type Submodule,
  type SubscriptionStatus,
} from './subscription-rules.js';
import { authorizedThisMonth, companiesOf, PRODUCTION, TESTING } from './subscription-usage.js';

/**
 * La suscripción de una empresa tal como la ve el panel de administración: el plan, el estado, la
 * vigencia y el consumo son de la cuenta que la paga (y valen para todas sus empresas); los submódulos,
 * de la empresa.
 */
export interface SubscriptionView {
  tenantId: string;
  tenantName: string;
  ruc: string | null;
  accountEmail: string;
  plan: string;
  planName: string;
  status: SubscriptionStatus;
  validUntil: string | null;
  modules: Submodule[];
  documentsUsed: number;
  documentsQuota: number | null;
  /** Autorizados en el ambiente de pruebas este mes: informativo, no cuentan para el cupo. */
  testDocuments: number;
  companiesUsed: number;
  companiesLimit: number;
  /** Cómo va el pago de la cuenta: sale del plan y la vigencia. */
  paymentStatus: PaymentStatus;
  /** El último pago sin anular de la cuenta. */
  lastPayment: { paidOn: string; amount: string } | null;
  updatedAt: string;
}

/** La suscripción de la empresa activa, como la ven sus miembros. */
export interface TenantSubscriptionView {
  plan: string;
  planName: string;
  status: SubscriptionStatus;
  validUntil: string | null;
  /** Si hoy puede emitir: en prueba o activa, y sin vencer. */
  active: boolean;
  modules: Submodule[];
  documentsUsed: number;
  documentsQuota: number | null;
  /** Autorizados en el ambiente de pruebas este mes: informativo, no cuentan para el cupo. */
  testDocuments: number;
  companiesUsed: number;
  companiesLimit: number;
}

export interface SubscriptionChange {
  plan: string;
  status: SubscriptionStatus;
  validUntil: string | null;
  modules: string[];
}

interface Row {
  tenantId: string;
  tenantName: string;
  ruc: string | null;
  accountEmail: string;
  plan: string;
  planName: string;
  documentsQuota: number | null;
  status: string;
  validUntil: string | null;
  modules: string[];
  documentsUsed: string | number;
  testDocuments: string | number;
  companiesUsed: string | number;
  paymentStatus: PaymentStatus;
  lastPayment: { paidOn: string; amount: string } | null;
  updatedAt: Date;
}

/**
 * Suscripciones: las lee y cambia el panel de administración (solo platformAdmin, que comprueba
 * PlatformAdminGuard) y cada empresa lee la suya. Una empresa sin cuenta (creada fuera de la API y sin
 * propietario) no tiene suscripción: no aparece y responde 404. Lo usado del mes son los comprobantes de
 * producción de todas las empresas de la cuenta autorizados desde el primero del mes (Ecuador).
 */
export class SubscriptionService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly audit: AuditLog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(
    term: string,
    status: string,
    payment: string,
    page: number,
    size: number,
  ): Promise<PageResponse<SubscriptionView>> {
    const request = pageRequest(page, size);
    const escaped = escapeLike(term);
    if ((status !== '' && !isStatus(status)) || (payment !== '' && !isPaymentStatus(payment))) {
      throw new ApiException(400, 'MALFORMED_REQUEST', 'La petición está mal formada');
    }
    let filtered = this.base();
    if (status !== '') filtered = filtered.where('a.status', '=', status);
    if (payment !== '') filtered = filtered.where(paymentStatus(this.today()), '=', payment as PaymentStatus);
    if (escaped !== '') {
      filtered = filtered.where((eb) =>
        eb.or([
          sql<boolean>`lower(t.name) LIKE lower('%' || ${escaped} || '%') ESCAPE '\\'`,
          sql<boolean>`EXISTS (SELECT 1 FROM taxpayers x WHERE x.tenant_id = t.id AND x.ruc LIKE ${escaped} || '%' ESCAPE '\\')`,
          sql<boolean>`u.email LIKE lower('%' || ${escaped} || '%') ESCAPE '\\'`,
        ]),
      );
    }
    const [rows, total] = await Promise.all([
      this.withColumns(filtered)
        .orderBy('t.name')
        .orderBy('t.id')
        .limit(request.size)
        .offset(request.offset)
        .execute(),
      filtered.select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow(),
    ]);
    return {
      items: (rows as Row[]).map(view),
      page: request.page,
      size: request.size,
      total: Number(total.n),
    };
  }

  async get(tenantId: string): Promise<SubscriptionView> {
    const row = await this.withColumns(this.base().where('t.id', '=', tenantId)).executeTakeFirst();
    if (row === undefined) throw ApiException.notFound();
    return view(row as Row);
  }

  /**
   * Cambia el plan, el estado y la vigencia de la cuenta que paga la empresa (valen para todas sus
   * empresas) y los submódulos de la empresa, y deja su evento de auditoría en la empresa con lo que
   * había antes.
   */
  async update(admin: UserIdentity, tenantId: string, change: SubscriptionChange): Promise<SubscriptionView> {
    const modules = canonicalModules(change.modules);
    await this.db.transaction().execute(async (trx) => {
      const tenant = await trx
        .selectFrom('tenant_subscriptions')
        .select(['account_user_id', 'modules'])
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (tenant?.account_user_id == null) throw ApiException.notFound();
      const account = tenant.account_user_id;
      const previous = await trx
        .selectFrom('account_subscriptions')
        .select(['plan', 'status', 'valid_until'])
        .where('user_id', '=', account)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (change.plan !== previous.plan) await requireOffered(trx, change.plan);
      await trx
        .updateTable('account_subscriptions')
        .set({
          plan: change.plan,
          status: change.status,
          valid_until: change.validUntil,
          updated_at: sql<Date>`now()`,
          updated_by: admin.userId,
        })
        .where('user_id', '=', account)
        .execute();
      await trx
        .updateTable('tenant_subscriptions')
        .set({ modules, updated_at: sql<Date>`now()`, updated_by: admin.userId })
        .where('tenant_id', '=', tenantId)
        .execute();
      await this.audit.record(trx, tenantId, admin.userId, 'SUBSCRIPTION_UPDATED', 'TENANT', tenantId, {
        account,
        plan: change.plan,
        status: change.status,
        validUntil: change.validUntil,
        modules,
        previous: {
          plan: previous.plan,
          status: previous.status,
          validUntil: previous.valid_until,
          modules: tenant.modules,
        },
      });
    });
    return this.get(tenantId);
  }

  /** La suscripción de la empresa activa de la petición. */
  async current(access: TenantAccess): Promise<TenantSubscriptionView> {
    const subscription = await this.get(access.tenantId);
    return {
      plan: subscription.plan,
      planName: subscription.planName,
      status: subscription.status,
      validUntil: subscription.validUntil,
      active: isActive(subscription.status, subscription.validUntil, this.today()),
      modules: subscription.modules,
      documentsUsed: subscription.documentsUsed,
      documentsQuota: subscription.documentsQuota,
      testDocuments: subscription.testDocuments,
      companiesUsed: subscription.companiesUsed,
      companiesLimit: subscription.companiesLimit,
    };
  }

  private today(): string {
    return fiscalDateOf(this.now());
  }

  private base() {
    return this.db
      .selectFrom('tenant_subscriptions as s')
      .innerJoin('tenants as t', 't.id', 's.tenant_id')
      .innerJoin('account_subscriptions as a', 'a.user_id', 's.account_user_id')
      .innerJoin('plans as p', 'p.code', 'a.plan')
      .innerJoin('users as u', 'u.id', 'a.user_id');
  }

  private withColumns(query: ReturnType<SubscriptionService['base']>) {
    const today = this.today();
    return query.select([
      't.id as tenantId',
      't.name as tenantName',
      'u.email as accountEmail',
      'a.plan as plan',
      'p.name as planName',
      'p.document_quota as documentsQuota',
      'a.status as status',
      'a.valid_until as validUntil',
      's.modules as modules',
      // Lo último que cambió: el plan de la cuenta o los submódulos de la empresa.
      sql<Date>`greatest(a.updated_at, s.updated_at)`.as('updatedAt'),
      // El RUC del primer emisor que registró la empresa.
      sql<string | null>`(SELECT x.ruc FROM taxpayers x WHERE x.tenant_id = t.id
        ORDER BY x.created_at, x.id LIMIT 1)`.as('ruc'),
      authorizedThisMonth(sql.ref('a.user_id'), today, PRODUCTION).as('documentsUsed'),
      authorizedThisMonth(sql.ref('a.user_id'), today, TESTING).as('testDocuments'),
      companiesOf(sql.ref('a.user_id')).as('companiesUsed'),
      paymentStatus(today).as('paymentStatus'),
      sql<Row['lastPayment']>`(SELECT json_build_object('paidOn', y.paid_on, 'amount', y.amount::text)
        FROM subscription_payments y WHERE y.account_user_id = a.user_id AND y.voided_at IS NULL
        ORDER BY y.number DESC LIMIT 1)`.as('lastPayment'),
    ]);
  }
}

/**
 * La situación de pago de la cuenta `a` con el plan `p` el día `today` (Ecuador). Va en SQL porque la lista
 * filtra por ella.
 */
function paymentStatus(today: string) {
  return sql<PaymentStatus>`CASE
    WHEN p.monthly_price = 0 AND coalesce(p.yearly_price, 0) = 0 THEN 'FREE'
    WHEN a.valid_until IS NULL THEN 'NO_DATE'
    WHEN a.valid_until < ${today}::date THEN 'OVERDUE'
    WHEN a.valid_until <= ${today}::date + ${DUE_SOON_DAYS}::int THEN 'DUE_SOON'
    ELSE 'CURRENT' END`;
}

function view(row: Row): SubscriptionView {
  // La base lo restringe con CHECK; si no cuadra, es un dato corrupto.
  if (!isStatus(row.status)) {
    throw new Error(`Suscripción con estado desconocido: ${row.status}`);
  }
  return {
    tenantId: row.tenantId,
    tenantName: row.tenantName,
    ruc: row.ruc,
    accountEmail: row.accountEmail,
    plan: row.plan,
    planName: row.planName,
    status: row.status,
    validUntil: row.validUntil,
    modules: canonicalModules(row.modules),
    documentsUsed: Number(row.documentsUsed),
    documentsQuota: row.documentsQuota,
    testDocuments: Number(row.testDocuments),
    companiesUsed: Number(row.companiesUsed),
    companiesLimit: COMPANIES_PER_ACCOUNT,
    paymentStatus: row.paymentStatus,
    lastPayment: row.lastPayment,
    updatedAt: row.updatedAt.toISOString(),
  };
}
