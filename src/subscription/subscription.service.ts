import { type Kysely, sql } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import { escapeLike } from '../common/like-terms.js';
import { type PageResponse, pageRequest } from '../common/pagination.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { fiscalDateOf } from '../sequence/fiscal-clock.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';
import {
  canonicalModules,
  isActive,
  isPlan,
  isStatus,
  type Plan,
  PLAN_QUOTAS,
  periodStart,
  type Submodule,
  type SubscriptionStatus,
} from './subscription-rules.js';

/** La suscripción de una empresa tal como la ve el panel de administración. */
export interface SubscriptionView {
  tenantId: string;
  tenantName: string;
  ruc: string | null;
  ownerEmail: string | null;
  plan: Plan;
  status: SubscriptionStatus;
  validUntil: string | null;
  modules: Submodule[];
  documentsUsed: number;
  documentsQuota: number;
  updatedAt: string;
}

/** La suscripción de la empresa activa, como la ven sus miembros. */
export interface TenantSubscriptionView {
  plan: Plan;
  status: SubscriptionStatus;
  validUntil: string | null;
  /** Si hoy puede emitir: en prueba o activa, y sin vencer. */
  active: boolean;
  modules: Submodule[];
  documentsUsed: number;
  documentsQuota: number;
}

export interface SubscriptionChange {
  plan: Plan;
  status: SubscriptionStatus;
  validUntil: string | null;
  modules: string[];
}

interface Row {
  tenantId: string;
  tenantName: string;
  ruc: string | null;
  ownerEmail: string | null;
  plan: string;
  status: string;
  validUntil: string | null;
  modules: string[];
  documentsUsed: string | number;
  updatedAt: Date;
}

/**
 * Suscripciones de las empresas: las lee y cambia el panel de administración (solo platformAdmin, que
 * comprueba PlatformAdminGuard) y cada empresa lee la suya. Los comprobantes del período son los de
 * producción con fecha de emisión en el mes en curso (fecha de Ecuador).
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
    page: number,
    size: number,
  ): Promise<PageResponse<SubscriptionView>> {
    const request = pageRequest(page, size);
    const escaped = escapeLike(term);
    if (status !== '' && !isStatus(status)) {
      throw new ApiException(400, 'MALFORMED_REQUEST', 'La petición está mal formada');
    }
    let filtered = this.base();
    if (status !== '') filtered = filtered.where('s.status', '=', status);
    if (escaped !== '') {
      filtered = filtered.where((eb) =>
        eb.or([
          sql<boolean>`lower(t.name) LIKE lower('%' || ${escaped} || '%') ESCAPE '\\'`,
          sql<boolean>`EXISTS (SELECT 1 FROM taxpayers x WHERE x.tenant_id = t.id AND x.ruc LIKE ${escaped} || '%' ESCAPE '\\')`,
          sql<boolean>`EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.tenant_id = t.id AND m.role = 'OWNER' AND u.email LIKE lower('%' || ${escaped} || '%') ESCAPE '\\')`,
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

  /** Cambia la suscripción y deja su evento de auditoría en la empresa, con lo que había antes. */
  async update(admin: UserIdentity, tenantId: string, change: SubscriptionChange): Promise<SubscriptionView> {
    const modules = canonicalModules(change.modules);
    await this.db.transaction().execute(async (trx) => {
      const previous = await trx
        .selectFrom('tenant_subscriptions')
        .select(['plan', 'status', 'valid_until', 'modules'])
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (previous === undefined) throw ApiException.notFound();
      await trx
        .updateTable('tenant_subscriptions')
        .set({
          plan: change.plan,
          status: change.status,
          valid_until: change.validUntil,
          modules,
          updated_at: sql<Date>`now()`,
          updated_by: admin.userId,
        })
        .where('tenant_id', '=', tenantId)
        .execute();
      await this.audit.record(trx, tenantId, admin.userId, 'SUBSCRIPTION_UPDATED', 'TENANT', tenantId, {
        plan: change.plan,
        status: change.status,
        validUntil: change.validUntil,
        modules,
        previous: {
          plan: previous.plan,
          status: previous.status,
          validUntil: previous.valid_until,
          modules: previous.modules,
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
      status: subscription.status,
      validUntil: subscription.validUntil,
      active: isActive(subscription.status, subscription.validUntil, this.today()),
      modules: subscription.modules,
      documentsUsed: subscription.documentsUsed,
      documentsQuota: subscription.documentsQuota,
    };
  }

  private today(): string {
    return fiscalDateOf(this.now());
  }

  private base() {
    return this.db
      .selectFrom('tenant_subscriptions as s')
      .innerJoin('tenants as t', 't.id', 's.tenant_id');
  }

  private withColumns(query: ReturnType<SubscriptionService['base']>) {
    const today = this.today();
    const from = periodStart(today);
    return query.select([
      't.id as tenantId',
      't.name as tenantName',
      's.plan as plan',
      's.status as status',
      's.valid_until as validUntil',
      's.modules as modules',
      's.updated_at as updatedAt',
      // El RUC del primer emisor que registró la empresa.
      sql<string | null>`(SELECT x.ruc FROM taxpayers x WHERE x.tenant_id = t.id
        ORDER BY x.created_at, x.id LIMIT 1)`.as('ruc'),
      // El correo del propietario más antiguo con la membresía activa.
      sql<string | null>`(SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = t.id AND m.role = 'OWNER' AND m.status = 'ACTIVE'
        ORDER BY m.created_at, m.id LIMIT 1)`.as('ownerEmail'),
      sql<string>`(SELECT count(*) FROM fiscal_documents d WHERE d.tenant_id = t.id
        AND d.environment = '2' AND d.issue_date >= ${from}::date AND d.issue_date <= ${today}::date)`.as(
        'documentsUsed',
      ),
    ]);
  }
}

function view(row: Row): SubscriptionView {
  // La base lo restringe con CHECK; si no cuadra, es un dato corrupto.
  if (!isPlan(row.plan) || !isStatus(row.status)) {
    throw new Error(`Suscripción con plan o estado desconocido: ${row.plan} ${row.status}`);
  }
  return {
    tenantId: row.tenantId,
    tenantName: row.tenantName,
    ruc: row.ruc,
    ownerEmail: row.ownerEmail,
    plan: row.plan,
    status: row.status,
    validUntil: row.validUntil,
    modules: canonicalModules(row.modules),
    documentsUsed: Number(row.documentsUsed),
    documentsQuota: PLAN_QUOTAS[row.plan],
    updatedAt: row.updatedAt.toISOString(),
  };
}
