import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { fiscalDateOf } from '../../../src/sequence/fiscal-clock.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import {
  bearer,
  type BillingScenario,
  billingScenario,
  creditNoteJson,
  creditNoteRequest,
  creditLine,
  debitNoteJson,
  debitNoteRequest,
  invoiceJson,
  invoiceRequest,
  issueInvoice,
  memberToken,
  newOwner,
  setState,
} from '../../support/scenario.js';
import { registerAndLogin, startTestApp, type TestApp } from '../../support/test-app.js';

/*
 * Suscripciones: el panel de administración de la plataforma (solo platformAdmin), la suscripción que
 * ve cada empresa y el corte de la emisión cuando la empresa no está activa o no tiene el submódulo.
 */
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, { EINVOICE_RATE_LIMIT_WRITES: '1000000' });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

const http = () => testApp.http;
const today = () => fiscalDateOf(new Date());
function plusDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Una cuenta con platform_admin, puesta por SQL como se hace en producción. */
async function adminToken(): Promise<string> {
  const admin = await registerAndLogin(http());
  await db.query('UPDATE users SET platform_admin = true WHERE id = $1', [admin.userId]);
  return admin.accessToken;
}

function change(
  admin: string,
  tenant: string,
  body: Record<string, unknown>,
): ReturnType<ReturnType<typeof http>['put']> {
  return http()
    .put(`/api/v1/admin/subscriptions/${tenant}`)
    .set('Authorization', bearer(admin))
    .send(body);
}

describe('platformAdmin en /auth/me', () => {
  it('es false para cualquier cuenta y true para la que se marcó en la base', async () => {
    const user = await registerAndLogin(http());
    const before = await http().get('/api/v1/auth/me').set('Authorization', bearer(user.accessToken)).expect(200);
    expect(before.body.platformAdmin).toBe(false);
    await db.query('UPDATE users SET platform_admin = true WHERE id = $1', [user.userId]);
    // Se lee de la base en cada petición: no hace falta volver a entrar.
    const after = await http().get('/api/v1/auth/me').set('Authorization', bearer(user.accessToken)).expect(200);
    expect(after.body.platformAdmin).toBe(true);
  });
});

describe('acceso al panel', () => {
  it('responde 403 FORBIDDEN a quien no administra la plataforma, aunque sea propietario', async () => {
    const owner = await newOwner(http());
    const auth = bearer(owner.token);
    for (const call of [
      () => http().get('/api/v1/admin/subscriptions').set('Authorization', auth),
      () => http().get(`/api/v1/admin/subscriptions/${owner.tenant}`).set('Authorization', auth),
      () =>
        http()
          .put(`/api/v1/admin/subscriptions/${owner.tenant}`)
          .set('Authorization', auth)
          .send({ plan: 'SME', status: 'ACTIVE', modules: [] }),
    ]) {
      const res = await call().expect(403);
      expect(res.body.errorCode).toBe('FORBIDDEN');
    }
    const row = await db.query('SELECT plan FROM tenant_subscriptions WHERE tenant_id = $1', [owner.tenant]);
    expect(row.rows).toEqual([{ plan: 'FREE' }]);
  });

  it('pide la sesión de una persona: sin token 401 y con una API key 403', async () => {
    await http().get('/api/v1/admin/subscriptions').expect(401);
    const s = await billingScenario(http(), db);
    const created = await http()
      .post('/api/v1/api-keys')
      .set('Authorization', bearer(s.owner))
      .send({ name: 'ERP' })
      .expect(201);
    const res = await http()
      .get('/api/v1/admin/subscriptions')
      .set('X-Api-Key', created.body.key as string)
      .expect(403);
    expect(res.body.errorCode).toBe('API_KEY_NOT_ALLOWED');
  });
});

describe('suscripciones en el panel', () => {
  it('una empresa nueva queda en prueba, sin vencimiento y con los comprobantes que la API emite', async () => {
    const admin = await adminToken();
    const s = await billingScenario(http(), db);
    const res = await http()
      .get(`/api/v1/admin/subscriptions/${s.tenant}`)
      .set('Authorization', bearer(admin))
      .expect(200);
    const owner = await db.query(
      `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1`,
      [s.tenant],
    );
    expect(res.body).toEqual({
      tenantId: s.tenant,
      tenantName: 'Empresa de prueba',
      ruc: s.ruc,
      ownerEmail: owner.rows[0].email,
      plan: 'FREE',
      status: 'TRIAL',
      validUntil: null,
      modules: ['INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE'],
      documentsUsed: 0,
      documentsQuota: 50,
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('cuenta los comprobantes de producción del mes, no los de pruebas ni los de meses anteriores', async () => {
    const admin = await adminToken();
    const s = await billingScenario(http(), db);
    const production = await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
    const old = await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
    await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
    await db.query(`UPDATE fiscal_documents SET environment = '2' WHERE id = ANY($1)`, [[production, old]]);
    await db.query(`UPDATE fiscal_documents SET issue_date = issue_date - interval '1 month' WHERE id = $1`, [old]);
    const res = await http()
      .get(`/api/v1/admin/subscriptions/${s.tenant}`)
      .set('Authorization', bearer(admin))
      .expect(200);
    expect(res.body.documentsUsed).toBe(1);
  });

  it('lista por nombre, filtra por estado y busca por nombre, RUC o correo del propietario', async () => {
    const admin = await adminToken();
    const tag = randomUUID().slice(0, 8);
    const s = await billingScenario(http(), db);
    await db.query('UPDATE tenants SET name = $1 WHERE id = $2', [`Beta ${tag}`, s.tenant]);
    const other = await newOwner(http());
    await db.query('UPDATE tenants SET name = $1 WHERE id = $2', [`Alfa ${tag}`, other.tenant]);
    await db.query(`UPDATE tenant_subscriptions SET status = 'SUSPENDED' WHERE tenant_id = $1`, [other.tenant]);

    const list = (query: Record<string, string>) =>
      http().get('/api/v1/admin/subscriptions').query(query).set('Authorization', bearer(admin)).expect(200);

    const byName = await list({ q: tag });
    expect(byName.body.items.map((i: { tenantId: string }) => i.tenantId)).toEqual([other.tenant, s.tenant]);
    expect(byName.body).toMatchObject({ page: 0, size: 20, total: 2 });

    const suspended = await list({ q: tag, status: 'SUSPENDED' });
    expect(suspended.body.items.map((i: { tenantId: string }) => i.tenantId)).toEqual([other.tenant]);

    const byRuc = await list({ q: s.ruc.slice(0, 9) });
    expect(byRuc.body.items.map((i: { tenantId: string }) => i.tenantId)).toContain(s.tenant);

    const email = await db.query(
      `SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1`,
      [other.tenant],
    );
    const byEmail = await list({ q: (email.rows[0].email as string).toUpperCase() });
    expect(byEmail.body.items.map((i: { tenantId: string }) => i.tenantId)).toEqual([other.tenant]);

    const paged = await list({ q: tag, size: '1', page: '1' });
    expect(paged.body.items.map((i: { tenantId: string }) => i.tenantId)).toEqual([s.tenant]);
    expect(paged.body.total).toBe(2);
  });

  it('rechaza un estado desconocido o una página fuera de rango', async () => {
    const admin = await adminToken();
    for (const query of [{ status: 'BORRADA' }, { size: '0' }, { q: 'x'.repeat(101) }]) {
      const res = await http()
        .get('/api/v1/admin/subscriptions')
        .query(query)
        .set('Authorization', bearer(admin))
        .expect(400);
      expect(res.body.errorCode).toBe('MALFORMED_REQUEST');
    }
  });

  it('responde 404 a una empresa que no existe y 400 a un id que no es UUID', async () => {
    const admin = await adminToken();
    await http()
      .get(`/api/v1/admin/subscriptions/${randomUUID()}`)
      .set('Authorization', bearer(admin))
      .expect(404);
    const res = await change(admin, randomUUID(), { plan: 'SME', status: 'ACTIVE', modules: [] }).expect(404);
    expect(res.body.errorCode).toBe('NOT_FOUND');
    await http().get('/api/v1/admin/subscriptions/no-es-uuid').set('Authorization', bearer(admin)).expect(400);
  });

  it('cambia plan, estado, vigencia y submódulos, en orden y sin repetir, con su auditoría', async () => {
    const admin = await adminToken();
    const { tenant } = await newOwner(http());
    const validUntil = plusDays(today(), 30);
    const res = await change(admin, tenant, {
      plan: 'SME',
      status: 'ACTIVE',
      validUntil,
      modules: ['WITHHOLDING', 'INVOICE', 'WITHHOLDING', 'DELIVERY_GUIDE'],
    }).expect(200);
    expect(res.body).toMatchObject({
      tenantId: tenant,
      plan: 'SME',
      status: 'ACTIVE',
      validUntil,
      modules: ['INVOICE', 'DELIVERY_GUIDE', 'WITHHOLDING'],
      documentsQuota: 1500,
    });
    const adminId = await db.query(
      `SELECT updated_by FROM tenant_subscriptions WHERE tenant_id = $1`,
      [tenant],
    );
    const audit = await db.query(
      `SELECT actor_id, metadata FROM audit_events
       WHERE action = 'SUBSCRIPTION_UPDATED' AND tenant_id = $1 AND entity_type = 'TENANT' AND entity_id = $1`,
      [tenant],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor_id).toBe(adminId.rows[0].updated_by);
    expect(audit.rows[0].metadata).toEqual({
      plan: 'SME',
      status: 'ACTIVE',
      validUntil,
      modules: ['INVOICE', 'DELIVERY_GUIDE', 'WITHHOLDING'],
      previous: {
        plan: 'FREE',
        status: 'TRIAL',
        validUntil: null,
        modules: ['INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE'],
      },
    });

    // Sin validUntil queda sin vencimiento.
    const again = await change(admin, tenant, { plan: 'SME', status: 'ACTIVE', modules: [] }).expect(200);
    expect(again.body).toMatchObject({ validUntil: null, modules: [] });
  });

  it('rechaza un plan, un estado o un submódulo desconocidos y la falta de campos', async () => {
    const admin = await adminToken();
    const { tenant } = await newOwner(http());
    const valid = { plan: 'SME', status: 'ACTIVE', modules: ['INVOICE'] };
    for (const [body, field] of [
      [{ ...valid, plan: 'GOLD' }, 'plan'],
      [{ ...valid, status: 'PAUSED' }, 'status'],
      [{ ...valid, modules: ['INVOICE', 'PAYROLL'] }, 'modules[1]'],
      [{ ...valid, modules: [null] }, 'modules[0]'],
      [{ plan: 'SME', status: 'ACTIVE' }, 'modules'],
      [{ status: 'ACTIVE', modules: [] }, 'plan'],
    ] as const) {
      const res = await change(admin, tenant, body).expect(400);
      // Un enum que no se lee es JSON no legible; lo demás, una restricción con su campo.
      if (res.body.errorCode === 'VALIDATION_FAILED') {
        expect(res.body.errors).toContainEqual(expect.objectContaining({ field }));
      } else {
        expect(res.body.errorCode).toBe('MALFORMED_REQUEST');
      }
    }
    const row = await db.query('SELECT plan FROM tenant_subscriptions WHERE tenant_id = $1', [tenant]);
    expect(row.rows).toEqual([{ plan: 'FREE' }]);
  });
});

describe('suscripción de la empresa activa', () => {
  it('cualquier rol la lee, con si hoy puede emitir', async () => {
    const admin = await adminToken();
    const owner = await newOwner(http());
    const auditor = await memberToken(http(), db, owner.tenant, 'AUDITOR');
    const read = async () =>
      (
        await http()
          .get('/api/v1/tenants/current/subscription')
          .set('Authorization', bearer(auditor))
          .expect(200)
      ).body;
    expect(await read()).toEqual({
      plan: 'FREE',
      status: 'TRIAL',
      validUntil: null,
      active: true,
      modules: ['INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE'],
      documentsUsed: 0,
      documentsQuota: 50,
    });
    await change(admin, owner.tenant, {
      plan: 'ENTREPRENEUR',
      status: 'ACTIVE',
      validUntil: plusDays(today(), -1),
      modules: ['INVOICE'],
    }).expect(200);
    expect(await read()).toMatchObject({ plan: 'ENTREPRENEUR', active: false, modules: ['INVOICE'] });
    await change(admin, owner.tenant, {
      plan: 'ENTREPRENEUR',
      status: 'ACTIVE',
      validUntil: today(),
      modules: ['INVOICE'],
    }).expect(200);
    expect((await read()).active).toBe(true);
  });
});

describe('la emisión respeta la suscripción', () => {
  let admin: string;
  let s: BillingScenario;

  beforeEach(async () => {
    admin ??= await adminToken();
    s = await billingScenario(http(), db);
  });

  const documentsOf = async (tenant: string) =>
    Number((await db.query('SELECT count(*) AS n FROM fiscal_documents WHERE tenant_id = $1', [tenant])).rows[0].n);

  for (const status of ['SUSPENDED', 'CANCELLED']) {
    it(`una empresa ${status} no factura y no consume secuencial`, async () => {
      await change(admin, s.tenant, { plan: 'FREE', status, modules: ['INVOICE'] }).expect(200);
      const res = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);
      expect(res.body.errorCode).toBe('SUBSCRIPTION_INACTIVE');
      expect(await documentsOf(s.tenant)).toBe(0);
      const sequences = await db.query('SELECT count(*) AS n FROM document_sequences WHERE tenant_id = $1', [s.tenant]);
      expect(Number(sequences.rows[0].n)).toBe(0);
    });
  }

  it('una suscripción vencida no factura; el último día de la vigencia sí', async () => {
    await change(admin, s.tenant, {
      plan: 'FREE',
      status: 'ACTIVE',
      validUntil: plusDays(today(), -1),
      modules: ['INVOICE'],
    }).expect(200);
    const res = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);
    expect(res.body.errorCode).toBe('SUBSCRIPTION_INACTIVE');
    await change(admin, s.tenant, {
      plan: 'FREE',
      status: 'ACTIVE',
      validUntil: today(),
      modules: ['INVOICE'],
    }).expect(200);
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(202);
  });

  it('sin el submódulo no emite ese tipo, y sí los que tiene', async () => {
    const invoice = await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
    await setState(db, invoice, 'AUTHORIZED');
    await change(admin, s.tenant, { plan: 'FREE', status: 'ACTIVE', modules: ['CREDIT_NOTE'] }).expect(200);

    const noInvoice = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);
    expect(noInvoice.body.errorCode).toBe('MODULE_NOT_ENABLED');
    const noDebit = await debitNoteRequest(http(), s.owner, debitNoteJson(s, invoice), randomUUID()).expect(403);
    expect(noDebit.body.errorCode).toBe('MODULE_NOT_ENABLED');
    await creditNoteRequest(http(), s.owner, creditNoteJson(s, invoice, [creditLine(1, '1')]), randomUUID()).expect(
      202,
    );
  });

  it('repetir la clave de una factura ya emitida la devuelve aunque luego se suspenda la empresa', async () => {
    const key = randomUUID();
    const first = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), key).expect(202);
    await change(admin, s.tenant, { plan: 'FREE', status: 'SUSPENDED', modules: ['INVOICE'] }).expect(200);
    const again = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), key).expect(202);
    expect(again.body.id).toBe(first.body.id);
  });
});
