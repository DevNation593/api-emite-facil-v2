import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { fiscalDateOf } from '../../../src/sequence/fiscal-clock.js';
import { coverage } from '../../../src/subscription/payment-rules.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, newOwner } from '../../support/scenario.js';
import { registerAndLogin, startTestApp, type TestApp } from '../../support/test-app.js';

/*
 * Pagos de las suscripciones: los registra y anula la administración de la plataforma, ponen el plan y la
 * vigencia de la cuenta, y no se cuentan dos veces ni se borran.
 */
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let admin: string;
let adminId: string;
let adminEmail: string;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, { EINVOICE_RATE_LIMIT_WRITES: '1000000' });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const user = await registerAndLogin(testApp.http);
  await db.query('UPDATE users SET platform_admin = true WHERE id = $1', [user.userId]);
  admin = user.accessToken;
  adminId = user.userId;
  adminEmail = (await db.query('SELECT email FROM users WHERE id = $1', [adminId])).rows[0].email as string;
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

const http = () => testApp.http;
const today = fiscalDateOf(new Date());
function plusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function payment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { plan: 'SME', period: 'MONTHLY', amount: '10.35', paidOn: today, method: 'TRANSFER', ...overrides };
}
const register = (tenant: string, body: object = payment(), key: string = randomUUID()) =>
  http()
    .post(`/api/v1/admin/subscriptions/${tenant}/payments`)
    .set('Authorization', bearer(admin))
    .set('Idempotency-Key', key)
    .send(body);
const voidPayment = (tenant: string, id: string, reason = 'Transferencia rechazada') =>
  http()
    .post(`/api/v1/admin/subscriptions/${tenant}/payments/${id}/void`)
    .set('Authorization', bearer(admin))
    .send({ reason });
const history = async (tenant: string) =>
  (
    await http()
      .get(`/api/v1/admin/subscriptions/${tenant}/payments`)
      .set('Authorization', bearer(admin))
      .expect(200)
  ).body as { items: Array<Record<string, unknown>>; total: number };
const subscription = async (tenant: string) =>
  (await http().get(`/api/v1/admin/subscriptions/${tenant}`).set('Authorization', bearer(admin)).expect(200))
    .body as Record<string, unknown>;
const change = (tenant: string, body: Record<string, unknown>) =>
  http()
    .put(`/api/v1/admin/subscriptions/${tenant}`)
    .set('Authorization', bearer(admin))
    .send({ plan: 'SME', status: 'ACTIVE', modules: ['INVOICE'], ...body })
    .expect(200);

async function auditOf(paymentId: string) {
  const rows = await db.query(
    'SELECT action, tenant_id, actor_id, metadata FROM audit_events WHERE entity_id = $1 ORDER BY created_at',
    [paymentId],
  );
  return rows.rows as Array<{ action: string; tenant_id: string; actor_id: string; metadata: object }>;
}

it('solo la administración de la plataforma ve, registra y anula pagos', async () => {
  const owner = await newOwner(http());
  const paid = await register(owner.tenant).expect(201);
  const path = `/api/v1/admin/subscriptions/${owner.tenant}/payments`;
  for (const [auth, status] of [
    [undefined, 401],
    [bearer(owner.token), 403],
  ] as const) {
    for (const call of [
      () => http().get(path),
      () => http().post(path).set('Idempotency-Key', randomUUID()).send(payment()),
      () => http().post(`${path}/${paid.body.id}/void`).send({ reason: 'x' }),
    ]) {
      const req = call();
      await (auth === undefined ? req : req.set('Authorization', auth)).expect(status);
    }
  }
  expect((await history(owner.tenant)).items).toEqual([expect.objectContaining({ voidedAt: null })]);
});

it('el pago activa la cuenta con su plan y su vigencia, y queda en el historial y en la auditoría', async () => {
  const owner = await newOwner(http());
  await change(owner.tenant, { plan: 'FREE', status: 'SUSPENDED' });
  const covers = coverage(null, today, 'MONTHLY');
  const res = await register(owner.tenant, payment({ amount: '10.5', reference: ' 00123 ', note: '  ' })).expect(201);
  expect(res.body).toEqual({
    id: expect.any(String),
    plan: 'SME',
    planName: 'Pyme',
    period: 'MONTHLY',
    amount: '10.50',
    paidOn: today,
    method: 'TRANSFER',
    reference: '00123',
    note: null,
    coversFrom: covers.from,
    coversTo: covers.to,
    registeredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    registeredBy: adminEmail,
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    voidable: true,
  });
  expect(await subscription(owner.tenant)).toMatchObject({
    plan: 'SME',
    status: 'ACTIVE',
    validUntil: covers.to,
    paymentStatus: 'CURRENT',
    lastPayment: { paidOn: today, amount: '10.50' },
  });
  expect(await auditOf(res.body.id as string)).toEqual([
    {
      action: 'PAYMENT_REGISTERED',
      tenant_id: owner.tenant,
      actor_id: adminId,
      metadata: expect.objectContaining({
        amount: '10.50',
        coversTo: covers.to,
        previous: { plan: 'FREE', status: 'SUSPENDED', validUntil: null },
      }),
    },
  ]);

  // El siguiente empieza donde termina el anterior.
  const next = await register(owner.tenant, payment({ period: 'YEARLY' })).expect(201);
  expect(next.body).toMatchObject({ coversFrom: plusDays(covers.to, 1), coversTo: coverage(covers.to, today, 'YEARLY').to });
  expect((await history(owner.tenant)).items.map((p) => [p.id, p.voidable])).toEqual([
    [next.body.id, true],
    [res.body.id, false],
  ]);
});

it('repetir el envío no registra ni amplía dos veces, tampoco a la vez', async () => {
  const owner = await newOwner(http());
  const key = randomUUID();
  const sent = await Promise.all([1, 2, 3].map(() => register(owner.tenant, payment(), key)));
  expect(sent.map((r) => r.status)).toEqual([201, 201, 201]);
  expect(new Set(sent.map((r) => r.body.id)).size).toBe(1);
  // El mismo importe escrito de otra forma es el mismo pago.
  expect((await register(owner.tenant, payment({ amount: '010.35' }), key).expect(201)).body.id).toBe(
    sent[0]!.body.id,
  );
  const reused = await register(owner.tenant, payment({ amount: '11' }), key).expect(409);
  expect(reused.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
  expect((await history(owner.tenant)).total).toBe(1);
  expect((await subscription(owner.tenant)).validUntil).toBe(coverage(null, today, 'MONTHLY').to);

  // La clave es de la cuenta: otra empresa puede llevar la misma y no recibe el pago de esta.
  const other = await newOwner(http());
  expect((await register(other.tenant, payment(), key).expect(201)).body.id).not.toBe(sent[0]!.body.id);

  const missing = await http()
    .post(`/api/v1/admin/subscriptions/${owner.tenant}/payments`)
    .set('Authorization', bearer(admin))
    .send(payment())
    .expect(400);
  expect(missing.body.errorCode).toBe('IDEMPOTENCY_KEY_REQUIRED');
});

it('dos pagos distintos a la vez se encadenan sin pisarse', async () => {
  const owner = await newOwner(http());
  const results = await Promise.all([register(owner.tenant), register(owner.tenant)]);
  expect(results.map((r) => r.status)).toEqual([201, 201]);
  const [first, second] = results.map((r) => r.body).sort((a, b) => (a.coversFrom < b.coversFrom ? -1 : 1));
  expect(second.coversFrom).toBe(plusDays(first.coversTo as string, 1));
  expect((await subscription(owner.tenant)).validUntil).toBe(second.coversTo);
});

it('anular devuelve la cuenta a como estaba, del último pago hacia atrás', async () => {
  const owner = await newOwner(http());
  const validUntil = plusDays(today, 3);
  await change(owner.tenant, { plan: 'ENTREPRENEUR', status: 'TRIAL', validUntil });
  const first = (await register(owner.tenant).expect(201)).body;
  const second = (await register(owner.tenant, payment({ plan: 'ENTERPRISE' })).expect(201)).body;

  expect((await voidPayment(owner.tenant, first.id).expect(409)).body.errorCode).toBe('PAYMENT_NOT_LAST');
  // Un doble clic: el pago se anula una sola vez.
  const twice = await Promise.all([voidPayment(owner.tenant, second.id), voidPayment(owner.tenant, second.id)]);
  expect(twice.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
  expect(twice.find((r) => r.status === 409)!.body.errorCode).toBe('PAYMENT_ALREADY_VOIDED');
  expect(twice.find((r) => r.status === 200)!.body).toMatchObject({
    subscriptionRestored: true,
    payment: { id: second.id, voidedBy: adminEmail, voidReason: 'Transferencia rechazada', voidable: false },
  });
  expect(await subscription(owner.tenant)).toMatchObject({ plan: 'SME', validUntil: first.coversTo });

  await voidPayment(owner.tenant, first.id).expect(200);
  expect(await subscription(owner.tenant)).toMatchObject({
    plan: 'ENTREPRENEUR',
    status: 'TRIAL',
    validUntil,
    paymentStatus: 'DUE_SOON',
    lastPayment: null,
  });
  expect((await history(owner.tenant)).total).toBe(2);
  expect((await auditOf(second.id)).map((e) => e.action)).toEqual(['PAYMENT_REGISTERED', 'PAYMENT_VOIDED']);
});

it('si alguien cambió la suscripción después del pago, anularlo no la toca', async () => {
  const owner = await newOwner(http());
  const paid = (await register(owner.tenant).expect(201)).body;
  const validUntil = plusDays(today, 90);
  await change(owner.tenant, { validUntil });
  expect((await voidPayment(owner.tenant, paid.id).expect(200)).body.subscriptionRestored).toBe(false);
  expect(await subscription(owner.tenant)).toMatchObject({ plan: 'SME', status: 'ACTIVE', validUntil, lastPayment: null });
});

it('un pago no se anula desde otra empresa, y una empresa que no existe responde 404', async () => {
  const [owner, other] = [await newOwner(http()), await newOwner(http())];
  const paid = (await register(owner.tenant).expect(201)).body;
  await voidPayment(other.tenant, paid.id).expect(404);
  await register(randomUUID()).expect(404);
  expect((await history(other.tenant)).items).toEqual([]);
  expect((await history(owner.tenant)).items[0]).toMatchObject({ id: paid.id, voidedAt: null });
});

it('rechaza lo que no es un pago válido', async () => {
  const owner = await newOwner(http());
  for (const [overrides, field] of [
    [{ amount: '0.00' }, 'amount'],
    [{ amount: '-5' }, 'amount'],
    [{ amount: '1.999' }, 'amount'],
    [{ paidOn: plusDays(today, 1) }, 'paidOn'],
    [{ paidOn: null }, 'paidOn'],
    [{ reference: 'x'.repeat(101) }, 'reference'],
  ] as const) {
    const res = await register(owner.tenant, payment(overrides)).expect(400);
    expect(res.body.errorCode).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toContainEqual(expect.objectContaining({ field }));
  }
  for (const [overrides, code] of [
    [{ plan: 'FREE' }, 'PLAN_PERIOD_NOT_AVAILABLE'],
    [{ plan: 'NO_EXISTE' }, 'PLAN_NOT_AVAILABLE'],
  ] as const) {
    expect((await register(owner.tenant, payment(overrides)).expect(422)).body.errorCode).toBe(code);
  }
  expect(await subscription(owner.tenant)).toMatchObject({ plan: 'FREE', validUntil: null, paymentStatus: 'FREE' });
  const paid = (await register(owner.tenant).expect(201)).body;
  await voidPayment(owner.tenant, paid.id, '  ').expect(400);
});

it('quien ya tiene un plan que dejó de ofrecerse lo renueva; a los demás no se les cobra', async () => {
  const plan = { name: `Plan ${randomUUID().slice(0, 8)}`, monthlyPrice: '5', documentsQuota: 10, featured: false, position: 9 };
  const send = (method: 'post' | 'put', path: string, offered: boolean) =>
    http()[method](path).set('Authorization', bearer(admin)).send({ ...plan, offered });
  const { code } = (await send('post', '/api/v1/admin/plans', true).expect(201)).body as { code: string };
  const owner = await newOwner(http());
  await register(owner.tenant, payment({ plan: code })).expect(201);
  await send('put', `/api/v1/admin/plans/${code}`, false).expect(200);

  await register(owner.tenant, payment({ plan: code })).expect(201);
  // No tiene precio anual.
  const yearly = await register(owner.tenant, payment({ plan: code, period: 'YEARLY' })).expect(422);
  expect(yearly.body.errorCode).toBe('PLAN_PERIOD_NOT_AVAILABLE');
  const other = await newOwner(http());
  expect((await register(other.tenant, payment({ plan: code })).expect(422)).body.errorCode).toBe('PLAN_NOT_AVAILABLE');
});

it('la lista dice cómo va el pago de cada empresa y filtra por ello', async () => {
  const cases = [
    ['FREE', { plan: 'FREE', validUntil: plusDays(today, -1) }],
    ['NO_DATE', {}],
    ['OVERDUE', { validUntil: plusDays(today, -1) }],
    ['DUE_SOON', { validUntil: today }],
    ['DUE_SOON', { validUntil: plusDays(today, 7) }],
    ['CURRENT', { validUntil: plusDays(today, 8) }],
  ] as const;
  const mark = randomUUID().slice(0, 8);
  const expected: Array<[string, string]> = [];
  for (const [status, body] of cases) {
    const owner = await newOwner(http());
    await db.query('UPDATE tenants SET name = $1 WHERE id = $2', [`Pagos ${mark}`, owner.tenant]);
    await change(owner.tenant, body);
    expected.push([owner.tenant, status]);
  }
  const list = (query: object) =>
    http().get('/api/v1/admin/subscriptions').query(query).set('Authorization', bearer(admin));
  for (const status of ['', 'FREE', 'NO_DATE', 'OVERDUE', 'DUE_SOON', 'CURRENT']) {
    const { body } = await list({ q: mark, payment: status }).expect(200);
    const wanted = expected.filter(([, s]) => status === '' || s === status);
    const found = (body.items as Array<{ tenantId: string; paymentStatus: string }>).map((i) => [i.tenantId, i.paymentStatus]);
    expect(body.total).toBe(wanted.length);
    expect(new Map(found as Array<[string, string]>)).toEqual(new Map(wanted));
  }
  await list({ payment: 'PAGADO' }).expect(400);
});

it('la base no deja borrar ni alterar un pago, ni anularlo dos veces', async () => {
  const owner = await newOwner(http());
  const { id } = (await register(owner.tenant).expect(201)).body as { id: string };
  const voided = `voided_at = now(), voided_by = '${adminId}', void_reason = 'x'`;
  const rejected = async (statement: string) =>
    expect(db.query(statement)).rejects.toMatchObject({ code: '23000' });
  await rejected(`DELETE FROM subscription_payments WHERE id = '${id}'`);
  await rejected('TRUNCATE subscription_payments');
  await rejected(`UPDATE subscription_payments SET amount = 1 WHERE id = '${id}'`);
  await rejected(`UPDATE subscription_payments SET ${voided}, amount = 1 WHERE id = '${id}'`);
  await voidPayment(owner.tenant, id).expect(200);
  await rejected(`UPDATE subscription_payments SET ${voided} WHERE id = '${id}'`);
  await rejected(
    `UPDATE subscription_payments SET voided_at = NULL, voided_by = NULL, void_reason = NULL WHERE id = '${id}'`,
  );
});
