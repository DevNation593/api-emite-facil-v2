import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, billingScenario, invoiceJson, invoiceRequest, issueInvoice, newOwner } from '../../support/scenario.js';
import { registerAndLogin, startTestApp, type TestApp } from '../../support/test-app.js';

/*
 * Planes: su administración (solo platformAdmin), los que lee la portada sin credenciales y lo que un
 * cambio de plan hace a las cuentas que ya lo tienen.
 */
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let admin: string;
let adminId: string;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, { EINVOICE_RATE_LIMIT_WRITES: '1000000' });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  const user = await registerAndLogin(testApp.http);
  await db.query('UPDATE users SET platform_admin = true WHERE id = $1', [user.userId]);
  admin = user.accessToken;
  adminId = user.userId;
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

const http = () => testApp.http;

function plan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `Plan ${randomUUID().slice(0, 8)}`,
    description: 'Para probar.',
    monthlyPrice: '12.5',
    yearlyPrice: '125',
    documentsQuota: 100,
    offered: true,
    featured: false,
    position: 50,
    ...overrides,
  };
}
const create = (body: object) => http().post('/api/v1/admin/plans').set('Authorization', bearer(admin)).send(body);
const update = (code: string, body: object) =>
  http().put(`/api/v1/admin/plans/${code}`).set('Authorization', bearer(admin)).send(body);
const assign = (tenant: string, code: string) =>
  http()
    .put(`/api/v1/admin/subscriptions/${tenant}`)
    .set('Authorization', bearer(admin))
    .send({ plan: code, status: 'ACTIVE', modules: ['INVOICE'] });
const offered = async () => (await http().get('/api/v1/plans').expect(200)).body as Array<Record<string, unknown>>;

async function auditOf(action: string, code: string) {
  const rows = await db.query(
    `SELECT tenant_id, actor_id, entity_type, metadata FROM audit_events WHERE action = $1 AND metadata->>'code' = $2`,
    [action, code],
  );
  return rows.rows;
}

it('la migración deja los planes de la portada, que cualquiera lee sin credenciales', async () => {
  const plans = await offered();
  expect(plans.map((p) => [p.code, p.name, p.monthlyPrice, p.yearlyPrice, p.documentsQuota, p.featured])).toEqual([
    ['FREE', 'Gratis', '0.00', null, 15, false],
    ['ENTREPRENEUR', 'Emprendedor', '4.00', '40.00', 80, false],
    ['SME', 'Pyme', '9.00', '90.00', 250, true],
    ['ENTERPRISE', 'Empresa', '19.00', '190.00', null, false],
  ]);
  // Lo interno no sale: ni cuántas cuentas lo tienen ni quién lo cambió.
  expect(Object.keys(plans[0]!).sort()).toEqual(
    ['code', 'description', 'documentsQuota', 'featured', 'monthlyPrice', 'name', 'yearlyPrice'].sort(),
  );
});

it('solo la administración de la plataforma ve y cambia los planes', async () => {
  const owner = await newOwner(http());
  for (const [auth, status] of [
    [undefined, 401],
    [bearer(owner.token), 403],
  ] as const) {
    for (const call of [
      () => http().get('/api/v1/admin/plans'),
      () => http().post('/api/v1/admin/plans').send(plan()),
      () => http().put('/api/v1/admin/plans/SME').send(plan()),
    ]) {
      const req = call();
      await (auth === undefined ? req : req.set('Authorization', auth)).expect(status);
    }
  }
  expect((await offered()).find((p) => p.code === 'SME')).toMatchObject({ name: 'Pyme', documentsQuota: 250 });
});

it('crea un plan con su código, lo ofrece y lo deja en la auditoría de la plataforma', async () => {
  const body = plan({ name: '  Comercio  ', yearlyPrice: null });
  const { body: created } = await create(body).expect(201);
  expect(created).toEqual({
    code: expect.stringMatching(/^PLAN_[0-9A-F]{12}$/),
    name: 'Comercio',
    description: 'Para probar.',
    monthlyPrice: '12.50',
    yearlyPrice: null,
    documentsQuota: 100,
    offered: true,
    featured: false,
    position: 50,
    accounts: 0,
    updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
  });
  expect((await offered()).map((p) => p.code)).toContain(created.code);
  expect(await auditOf('PLAN_CREATED', created.code)).toEqual([
    {
      tenant_id: null,
      actor_id: adminId,
      entity_type: 'PLAN',
      metadata: expect.objectContaining({ name: 'Comercio', monthlyPrice: '12.50', documentsQuota: 100 }),
    },
  ]);

  // Dos planes no comparten nombre, tampoco cambiando las mayúsculas ni con dos envíos a la vez.
  const taken = await create(plan({ name: 'COMERCIO' })).expect(409);
  expect(taken.body.errorCode).toBe('PLAN_NAME_TAKEN');
  expect((await update('SME', plan({ name: 'comercio' })).expect(409)).body.errorCode).toBe('PLAN_NAME_TAKEN');
  const twice = plan();
  const results = await Promise.all([create(twice), create(twice)]);
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
});

it('rechaza precios, cupos y nombres que no valen, y un cupo que falta', async () => {
  for (const [change, field] of [
    [{ monthlyPrice: '-1' }, 'monthlyPrice'],
    [{ monthlyPrice: '1.999' }, 'monthlyPrice'],
    [{ monthlyPrice: null }, 'monthlyPrice'],
    [{ yearlyPrice: '123456789' }, 'yearlyPrice'],
    [{ documentsQuota: 0 }, 'documentsQuota'],
    [{ documentsQuota: undefined }, 'documentsQuota'],
    [{ name: '   ' }, 'name'],
    [{ name: 'x'.repeat(61) }, 'name'],
    [{ offered: null }, 'offered'],
  ] as const) {
    const res = await create(plan(change)).expect(400);
    expect(res.body.errorCode).toBe('VALIDATION_FAILED');
    expect(res.body.errors).toContainEqual(expect.objectContaining({ field }));
  }
  await update('NO_EXISTE', plan()).expect(404);
});

it('Gratis siempre se ofrece y no lleva precio, pero su cupo sí cambia', async () => {
  const free = { name: 'Gratis', monthlyPrice: '0', yearlyPrice: null, position: 1 };
  for (const change of [{ offered: false }, { monthlyPrice: '1' }, { yearlyPrice: '0' }]) {
    const res = await update('FREE', plan({ ...free, ...change })).expect(422);
    expect(res.body.errorCode).toBe('FREE_PLAN_FIXED');
  }
  await update('FREE', plan({ ...free, documentsQuota: 20 })).expect(200);
  await update('FREE', plan({ ...free, documentsQuota: 15 })).expect(200);
});

it('un plan que deja de ofrecerse lo conserva quien lo tiene, y no se asigna a nadie más', async () => {
  const { code, name } = (await create(plan()).expect(201)).body as { code: string; name: string };
  const holder = await newOwner(http());
  await assign(holder.tenant, code).expect(200);

  const res = await update(code, plan({ name, offered: false })).expect(200);
  expect(res.body).toMatchObject({ offered: false, accounts: 1 });
  expect((await offered()).map((p) => p.code)).not.toContain(code);

  // Guardar la suscripción sin cambiar el plan sigue valiendo.
  expect((await assign(holder.tenant, code).expect(200)).body).toMatchObject({ plan: code, planName: name });
  const other = await newOwner(http());
  for (const unavailable of [code, 'GOLD', '']) {
    expect((await assign(other.tenant, unavailable).expect(422)).body.errorCode).toBe('PLAN_NOT_AVAILABLE');
  }
  expect((await assign(other.tenant, 'SME').expect(200)).body.planName).toBe('Pyme');
});

it('el cupo nuevo vale al momento para quien tiene el plan, también si ya lo pasó o deja de haber límite', async () => {
  const { code, name } = (await create(plan({ documentsQuota: 3 })).expect(201)).body as { code: string; name: string };
  const s = await billingScenario(http(), db);
  await assign(s.tenant, code).expect(200);
  await db.query("UPDATE taxpayers SET default_environment = '2', production_enabled_at = now() WHERE id = $1", [
    s.taxpayer,
  ]);
  const invoice = () => invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID());
  for (let i = 0; i < 2; i++) await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));

  await update(code, plan({ name, documentsQuota: 1 })).expect(200);
  expect((await invoice().expect(403)).body.errorCode).toBe('DOCUMENT_QUOTA_REACHED');
  await update(code, plan({ name, documentsQuota: 3, offered: false })).expect(200);
  await invoice().expect(202);
  await invoice().expect(403);
  await update(code, plan({ name, documentsQuota: null, offered: false })).expect(200);
  await invoice().expect(202);

  const audit = await auditOf('PLAN_UPDATED', code);
  expect(audit).toHaveLength(3);
  expect(audit[0]!.metadata).toMatchObject({ documentsQuota: 1, previous: { documentsQuota: 3 } });
});
