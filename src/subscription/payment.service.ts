import { type Kysely, sql, type Transaction } from 'kysely';
import { requestHash } from '../billing/request-hash.js';
import { ApiException } from '../common/api-exception.js';
import { formatDecimal, parseDecimal } from '../common/decimals.js';
import { type PageResponse, pageRequest } from '../common/pagination.js';
import { strip } from '../common/text.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import type { UserIdentity } from '../identity/request-identity.js';
import { fiscalDateOf } from '../sequence/fiscal-clock.js';
import { coverage, type PaymentMethod, type PaymentPeriod } from './payment-rules.js';
import { requireOffered } from './plan.service.js';

/** Un pago de la cuenta de una empresa, como lo ve el panel de administración. */
export interface PaymentView {
  id: string;
  plan: string;
  planName: string;
  period: PaymentPeriod;
  /** Lo recibido, en dólares. */
  amount: string;
  paidOn: string;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
  coversFrom: string;
  coversTo: string;
  registeredAt: string;
  registeredBy: string;
  voidedAt: string | null;
  voidedBy: string | null;
  voidReason: string | null;
  /** Si se puede anular: solo el último que sigue en pie. */
  voidable: boolean;
}

export interface VoidedPaymentView {
  payment: PaymentView;
  /** Si la cuenta volvió a como estaba antes del pago; no, si alguien cambió su suscripción después. */
  subscriptionRestored: boolean;
}

export interface PaymentInput {
  plan: string;
  period: PaymentPeriod;
  amount: string;
  paidOn: string;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
}

interface Row {
  id: string;
  plan: string;
  planName: string;
  period: string;
  amount: string;
  paidOn: string;
  method: string;
  reference: string | null;
  note: string | null;
  coversFrom: string;
  coversTo: string;
  createdAt: Date;
  registeredBy: string;
  voidedAt: Date | null;
  voidedBy: string | null;
  voidReason: string | null;
  voidable: boolean;
}

/**
 * Los pagos de las suscripciones, que registra a mano la administración (solo platformAdmin, que comprueba
 * PlatformAdminGuard). Son de la cuenta que paga la empresa. Registrar y anular bloquean la fila de la
 * cuenta: ni dos envíos a la vez ni un cambio de la suscripción al mismo tiempo se pisan.
 */
export class PaymentService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly audit: AuditLog,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async list(tenantId: string, page: number, size: number): Promise<PageResponse<PaymentView>> {
    const request = pageRequest(page, size);
    const account = await accountOf(this.db, tenantId);
    const [rows, total] = await Promise.all([
      this.rows(account).orderBy('y.number', 'desc').limit(request.size).offset(request.offset).execute(),
      this.db
        .selectFrom('subscription_payments')
        .select(sql<string>`count(*)`.as('n'))
        .where('account_user_id', '=', account)
        .executeTakeFirstOrThrow(),
    ]);
    return { items: (rows as Row[]).map(view), page: request.page, size: request.size, total: Number(total.n) };
  }

  /**
   * Registra el pago y deja la cuenta activa, con el plan pagado y vigente hasta el último día que cubre.
   * Repetir la misma clave con el mismo pago devuelve el que ya se registró, sin volver a ampliar nada.
   */
  async register(
    admin: UserIdentity,
    tenantId: string,
    idempotencyKey: string,
    input: PaymentInput,
  ): Promise<PaymentView> {
    const amount = parseDecimal(input.amount, 8, 2);
    if (amount.isZero()) throw invalid('amount', 'must be greater than 0');
    if (input.paidOn > fiscalDateOf(this.now())) throw invalid('paidOn', 'must not be in the future');
    const payment = {
      plan: input.plan,
      period: input.period,
      amount: formatDecimal(amount, 2),
      paidOn: input.paidOn,
      method: input.method,
      reference: textOrNull(input.reference),
      note: textOrNull(input.note),
    };
    const hash = requestHash(payment);
    const account = await accountOf(this.db, tenantId);
    const id = await this.db.transaction().execute(async (trx) => {
      const current = await lockAccount(trx, account);
      const repeated = await trx
        .selectFrom('subscription_payments')
        .select(['id', 'request_hash'])
        .where('account_user_id', '=', account)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (repeated !== undefined) {
        if (repeated.request_hash === hash) return repeated.id;
        throw new ApiException(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'La clave de idempotencia ya se usó con una petición distinta',
        );
      }
      if (payment.plan !== current.plan) await requireOffered(trx, payment.plan);
      await requirePrice(trx, payment.plan, payment.period);
      const covers = coverage(current.valid_until, payment.paidOn, payment.period);
      const inserted = await trx
        .insertInto('subscription_payments')
        .values({
          account_user_id: account,
          plan: payment.plan,
          period: payment.period,
          amount: payment.amount,
          paid_on: payment.paidOn,
          method: payment.method,
          reference: payment.reference,
          note: payment.note,
          covers_from: covers.from,
          covers_to: covers.to,
          previous_plan: current.plan,
          previous_status: current.status,
          previous_valid_until: current.valid_until,
          idempotency_key: idempotencyKey,
          request_hash: hash,
          created_by: admin.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const next = { plan: payment.plan, status: 'ACTIVE', valid_until: covers.to };
      await setSubscription(trx, admin, account, next);
      await this.audit.record(trx, tenantId, admin.userId, 'PAYMENT_REGISTERED', 'SUBSCRIPTION_PAYMENT', inserted.id, {
        account,
        ...payment,
        coversFrom: covers.from,
        coversTo: covers.to,
        previous: subscriptionFacts(current),
      });
      return inserted.id;
    });
    return this.get(account, id);
  }

  /**
   * Anula el último pago en pie y devuelve la cuenta a como estaba. Si alguien cambió la suscripción
   * después del pago, ese cambio manda: el pago se anula y la suscripción queda como está.
   */
  async void(
    admin: UserIdentity,
    tenantId: string,
    paymentId: string,
    reason: string,
  ): Promise<VoidedPaymentView> {
    const account = await accountOf(this.db, tenantId);
    const subscriptionRestored = await this.db.transaction().execute(async (trx) => {
      const current = await lockAccount(trx, account);
      const payment = await trx
        .selectFrom('subscription_payments')
        .select([
          'number',
          'plan',
          'covers_to',
          'previous_plan',
          'previous_status',
          'previous_valid_until',
          'voided_at',
        ])
        .where('account_user_id', '=', account)
        .where('id', '=', paymentId)
        .executeTakeFirst();
      if (payment === undefined) throw ApiException.notFound();
      if (payment.voided_at !== null) {
        throw new ApiException(409, 'PAYMENT_ALREADY_VOIDED', 'Ese pago ya está anulado');
      }
      const later = await trx
        .selectFrom('subscription_payments')
        .select('id')
        .where('account_user_id', '=', account)
        .where('voided_at', 'is', null)
        .where('number', '>', payment.number)
        .executeTakeFirst();
      if (later !== undefined) {
        throw new ApiException(409, 'PAYMENT_NOT_LAST', 'Solo se puede anular el último pago de la cuenta');
      }
      await trx
        .updateTable('subscription_payments')
        .set({ voided_at: sql<Date>`now()`, voided_by: admin.userId, void_reason: strip(reason) })
        .where('id', '=', paymentId)
        .execute();
      const restored =
        current.plan === payment.plan &&
        current.status === 'ACTIVE' &&
        current.valid_until === payment.covers_to;
      const previous = {
        plan: payment.previous_plan,
        status: payment.previous_status,
        valid_until: payment.previous_valid_until,
      };
      if (restored) await setSubscription(trx, admin, account, previous);
      await this.audit.record(trx, tenantId, admin.userId, 'PAYMENT_VOIDED', 'SUBSCRIPTION_PAYMENT', paymentId, {
        account,
        reason: strip(reason),
        subscriptionRestored: restored,
        ...subscriptionFacts(restored ? previous : current),
        previous: subscriptionFacts(current),
      });
      return restored;
    });
    return { payment: await this.get(account, paymentId), subscriptionRestored };
  }

  private async get(account: string, id: string): Promise<PaymentView> {
    return view((await this.rows(account).where('y.id', '=', id).executeTakeFirstOrThrow()) as Row);
  }

  private rows(account: string) {
    return this.db
      .selectFrom('subscription_payments as y')
      .innerJoin('plans as p', 'p.code', 'y.plan')
      .innerJoin('users as c', 'c.id', 'y.created_by')
      .leftJoin('users as v', 'v.id', 'y.voided_by')
      .where('y.account_user_id', '=', account)
      .select([
        'y.id as id',
        'y.plan as plan',
        'p.name as planName',
        'y.period as period',
        'y.amount as amount',
        'y.paid_on as paidOn',
        'y.method as method',
        'y.reference as reference',
        'y.note as note',
        'y.covers_from as coversFrom',
        'y.covers_to as coversTo',
        'y.created_at as createdAt',
        'c.email as registeredBy',
        'y.voided_at as voidedAt',
        'v.email as voidedBy',
        'y.void_reason as voidReason',
        sql<boolean>`y.voided_at IS NULL AND NOT EXISTS (SELECT 1 FROM subscription_payments n
          WHERE n.account_user_id = y.account_user_id AND n.voided_at IS NULL AND n.number > y.number)`.as('voidable'),
      ]);
  }
}

interface Subscription {
  plan: string;
  status: string;
  valid_until: string | null;
}

/** La cuenta que paga la empresa; 404 si la empresa no existe o no tiene cuenta. */
async function accountOf(db: Kysely<DB>, tenantId: string): Promise<string> {
  const tenant = await db
    .selectFrom('tenant_subscriptions')
    .select('account_user_id')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (tenant?.account_user_id == null) throw ApiException.notFound();
  return tenant.account_user_id;
}

function lockAccount(trx: Transaction<DB>, account: string): Promise<Subscription> {
  return trx
    .selectFrom('account_subscriptions')
    .select(['plan', 'status', 'valid_until'])
    .where('user_id', '=', account)
    .forUpdate()
    .executeTakeFirstOrThrow();
}

async function setSubscription(
  trx: Transaction<DB>,
  admin: UserIdentity,
  account: string,
  next: Subscription,
): Promise<void> {
  await trx
    .updateTable('account_subscriptions')
    .set({ ...next, updated_at: sql<Date>`now()`, updated_by: admin.userId })
    .where('user_id', '=', account)
    .execute();
}

/** Solo se cobra un plan que tiene precio para ese periodo: ni Gratis, ni por año uno que solo va por mes. */
async function requirePrice(trx: Transaction<DB>, code: string, period: PaymentPeriod): Promise<void> {
  const plan = await trx
    .selectFrom('plans')
    .select(['monthly_price', 'yearly_price'])
    .where('code', '=', code)
    .executeTakeFirstOrThrow();
  const price = period === 'MONTHLY' ? plan.monthly_price : plan.yearly_price;
  if (price === null || Number(price) === 0) {
    throw new ApiException(422, 'PLAN_PERIOD_NOT_AVAILABLE', 'Ese plan no tiene precio para ese periodo');
  }
}

function subscriptionFacts(subscription: Subscription): Record<string, unknown> {
  return { plan: subscription.plan, status: subscription.status, validUntil: subscription.valid_until };
}

function invalid(field: string, message: string): ApiException {
  return new ApiException(400, 'VALIDATION_FAILED', 'Los datos del pago no son válidos', [{ field, message }]);
}

function textOrNull(value: string | null): string | null {
  const text = value === null ? '' : strip(value);
  return text === '' ? null : text;
}

function view(row: Row): PaymentView {
  return {
    id: row.id,
    plan: row.plan,
    planName: row.planName,
    // La base los restringe con CHECK.
    period: row.period as PaymentPeriod,
    amount: row.amount,
    paidOn: row.paidOn,
    method: row.method as PaymentMethod,
    reference: row.reference,
    note: row.note,
    coversFrom: row.coversFrom,
    coversTo: row.coversTo,
    registeredAt: row.createdAt.toISOString(),
    registeredBy: row.registeredBy,
    voidedAt: row.voidedAt?.toISOString() ?? null,
    voidedBy: row.voidedBy,
    voidReason: row.voidReason,
    voidable: row.voidable,
  };
}
