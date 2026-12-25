import { randomBytes } from 'node:crypto';
import { type Kysely, sql, type Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import { formatDecimal, parseDecimal } from '../common/decimals.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { FREE_PLAN } from './subscription-rules.js';

/** Un plan que se ofrece, como lo ve cualquiera en la portada. Los precios, en dólares y sin IVA. */
export interface PublicPlanView {
  code: string;
  name: string;
  description: string;
  monthlyPrice: string;
  /** null, solo se paga por mes. */
  yearlyPrice: string | null;
  /** Comprobantes autorizados en producción al mes; null, sin límite. */
  documentsQuota: number | null;
  featured: boolean;
}

/** Un plan en el panel de administración. */
export interface PlanView extends PublicPlanView {
  offered: boolean;
  position: number;
  /** Cuentas que lo tienen ahora: a todas les cambia el cupo si cambia el del plan. */
  accounts: number;
  updatedAt: string;
}

/** Lo que se puede cambiar de un plan: todo menos su código. */
export interface PlanChange {
  name: string;
  description: string;
  monthlyPrice: string;
  yearlyPrice: string | null;
  documentsQuota: number | null;
  offered: boolean;
  featured: boolean;
  position: number;
}

interface Row {
  code: string;
  name: string;
  description: string;
  monthly_price: string;
  yearly_price: string | null;
  document_quota: number | null;
  offered: boolean;
  featured: boolean;
  position: number;
  updated_at: Date;
  accounts: string | number;
}

const NAME_INDEX = 'plans_name_key';

/**
 * Los planes de la plataforma. Los administra el panel (solo platformAdmin, que comprueba
 * PlatformAdminGuard) y cualquiera lee los que se ofrecen. Un plan no se borra: se deja de ofrecer, y
 * quien ya lo tiene lo conserva.
 */
export class PlanService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly audit: AuditLog,
  ) {}

  async offered(): Promise<PublicPlanView[]> {
    const rows = await this.db
      .selectFrom('plans')
      .select(['code', 'name', 'description', 'monthly_price', 'yearly_price', 'document_quota', 'featured'])
      .where('offered', '=', true)
      .orderBy('position')
      .orderBy('name')
      .execute();
    return rows.map(publicView);
  }

  async list(): Promise<PlanView[]> {
    const rows = await this.rows().orderBy('p.position').orderBy('p.name').execute();
    return rows.map(view);
  }

  async create(admin: UserIdentity, change: PlanChange): Promise<PlanView> {
    const code = `PLAN_${randomBytes(6).toString('hex').toUpperCase()}`;
    const values = columns(change);
    await nameIsFree(() =>
      this.db.transaction().execute(async (trx) => {
        const plan = await trx
          .insertInto('plans')
          .values({ code, ...values, updated_by: admin.userId })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.audit.recordPlatform(trx, admin.userId, 'PLAN_CREATED', 'PLAN', plan.id, {
          code,
          ...auditable(values),
        });
      }),
    );
    return this.get(code);
  }

  /** Cambia el plan. El cupo nuevo vale desde ese momento para todas las cuentas que lo tienen. */
  async update(admin: UserIdentity, code: string, change: PlanChange): Promise<PlanView> {
    const values = columns(change);
    await nameIsFree(() =>
      this.db.transaction().execute(async (trx) => {
        const previous = await trx
          .selectFrom('plans')
          .select([
            'id',
            'name',
            'description',
            'monthly_price',
            'yearly_price',
            'document_quota',
            'offered',
            'featured',
            'position',
          ])
          .where('code', '=', code)
          .forUpdate()
          .executeTakeFirst();
        if (previous === undefined) throw ApiException.notFound();
        if (code === FREE_PLAN && !(change.offered && isZero(values.monthly_price) && values.yearly_price === null)) {
          throw new ApiException(
            422,
            'FREE_PLAN_FIXED',
            'El plan de las cuentas nuevas siempre se ofrece y no lleva precio',
          );
        }
        await trx
          .updateTable('plans')
          .set({ ...values, updated_at: sql<Date>`now()`, updated_by: admin.userId })
          .where('code', '=', code)
          .execute();
        const { id, ...before } = previous;
        await this.audit.recordPlatform(trx, admin.userId, 'PLAN_UPDATED', 'PLAN', id, {
          code,
          ...auditable(values),
          previous: auditable(before),
        });
      }),
    );
    return this.get(code);
  }

  private async get(code: string): Promise<PlanView> {
    return view(await this.rows().where('p.code', '=', code).executeTakeFirstOrThrow());
  }

  private rows() {
    return this.db
      .selectFrom('plans as p')
      .select([
        'p.code',
        'p.name',
        'p.description',
        'p.monthly_price',
        'p.yearly_price',
        'p.document_quota',
        'p.offered',
        'p.featured',
        'p.position',
        'p.updated_at',
        sql<string>`(SELECT count(*) FROM account_subscriptions a WHERE a.plan = p.code)`.as('accounts'),
      ]);
  }
}

/** El índice único decide si el nombre está libre, también cuando dos altas compiten. */
async function nameIsFree(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (isUniqueViolation(error, NAME_INDEX)) {
      throw new ApiException(409, 'PLAN_NAME_TAKEN', 'Ya hay un plan con ese nombre');
    }
    throw error;
  }
}

type Columns = ReturnType<typeof columns>;

function columns(change: PlanChange) {
  return {
    name: change.name.trim(),
    description: change.description.trim(),
    monthly_price: price(change.monthlyPrice),
    yearly_price: change.yearlyPrice === null ? null : price(change.yearlyPrice),
    document_quota: change.documentsQuota,
    offered: change.offered,
    featured: change.featured,
    position: change.position,
  };
}

const price = (value: string): string => formatDecimal(parseDecimal(value, 8, 2), 2);
const isZero = (value: string): boolean => parseDecimal(value, 8, 2).isZero();

/** Los valores del plan con los nombres de la API, para la auditoría. */
function auditable(values: Columns): Record<string, unknown> {
  return {
    name: values.name,
    description: values.description,
    monthlyPrice: values.monthly_price,
    yearlyPrice: values.yearly_price,
    documentsQuota: values.document_quota,
    offered: values.offered,
    featured: values.featured,
    position: values.position,
  };
}

function publicView(row: Omit<Row, 'offered' | 'position' | 'updated_at' | 'accounts'>): PublicPlanView {
  return {
    code: row.code,
    name: row.name,
    description: row.description,
    monthlyPrice: formatDecimal(row.monthly_price, 2),
    yearlyPrice: row.yearly_price === null ? null : formatDecimal(row.yearly_price, 2),
    documentsQuota: row.document_quota,
    featured: row.featured,
  };
}

function view(row: Row): PlanView {
  return {
    ...publicView(row),
    offered: row.offered,
    position: row.position,
    accounts: Number(row.accounts),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** Solo se pasa a una cuenta a un plan que se ofrece; la que ya tiene otro lo conserva. */
export async function requireOffered(trx: Transaction<DB>, code: string): Promise<void> {
  const plan = await trx.selectFrom('plans').select('offered').where('code', '=', code).executeTakeFirst();
  if (plan?.offered !== true) {
    throw new ApiException(422, 'PLAN_NOT_AVAILABLE', 'Ese plan no existe o ya no se ofrece');
  }
}
