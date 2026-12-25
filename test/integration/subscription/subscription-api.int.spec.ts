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
 * ve cada empresa, el límite de empresas de la cuenta y el corte de la emisión cuando la cuenta no está
 * activa o llegó al cupo, o la empresa no tiene el submódulo.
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

/** Una cuenta con platform_admin, puesta por SQL; la de producción la crea admin:create (admin-cli.int.spec.ts). */
async function adminToken(): Promise<string> {
  const admin = await registerAndLogin(http());
  await db.query('UPDATE users SET platform_admin = true WHERE id = $1', [admin.userId]);
  return admin.accessToken;
}

/** El plan de la cuenta de esa persona, leído de la base. */
async function accountPlan(userId: string): Promise<string> {
  const row = await db.query('SELECT plan FROM account_subscriptions WHERE user_id = $1', [userId]);
  return row.rows[0].plan as string;
}

function createTenant(token: string, name = 'Otra empresa') {
  return http().post('/api/v1/tenants').set('Authorization', bearer(token)).send({ name });
}

/** Otra empresa en la cuenta de esa persona, por SQL: como las que se crearon cuando el plan admitía varias. */
async function earlierCompany(userId: string): Promise<string> {
  const id = (await db.query(`INSERT INTO tenants (name) VALUES ('Empresa anterior') RETURNING id`)).rows[0].id as string;
  await db.query(`INSERT INTO memberships (user_id, tenant_id, role) VALUES ($1, $2, 'OWNER')`, [userId, id]);
  await db.query('UPDATE tenant_subscriptions SET account_user_id = $1 WHERE tenant_id = $2', [userId, id]);
  return id;
}

async function ownerOf(tenant: string): Promise<string> {
  const row = await db.query('SELECT account_user_id AS id FROM tenant_subscriptions WHERE tenant_id = $1', [tenant]);
  return row.rows[0].id as string;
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
    expect(await accountPlan(owner.userId)).toBe('FREE');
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
  it('la primera empresa deja la cuenta en Gratis, activa, sin vencimiento y con los comprobantes de la API', async () => {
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
      accountEmail: owner.rows[0].email,
      plan: 'FREE',
      planName: 'Gratis',
      status: 'ACTIVE',
      validUntil: null,
      modules: ['INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE'],
      documentsUsed: 0,
      testDocuments: 0,
      documentsQuota: 15,
      companiesUsed: 1,
      companiesLimit: 1,
      paymentStatus: 'FREE',
      lastPayment: null,
      updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('cuenta los autorizados del mes en todas las empresas de la cuenta: producción en el cupo y pruebas aparte', async () => {
    const admin = await adminToken();
    const s = await billingScenario(http(), db);
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50')));
    await change(admin, s.tenant, { plan: 'SME', status: 'ACTIVE', modules: ['INVOICE'] }).expect(200);
    const second = await earlierCompany(await ownerOf(s.tenant));
    const [authorized, alsoAuthorized, lastMonth, inProgress, rejected, testing, oldTesting] = ids;
    await db.query(
      `UPDATE fiscal_documents SET environment = '2', state = 'AUTHORIZED', authorized_at = now() WHERE id = ANY($1)`,
      [[authorized, alsoAuthorized, lastMonth]],
    );
    await db.query(`UPDATE fiscal_documents SET authorized_at = now() - interval '40 days' WHERE id = $1`, [lastMonth]);
    await db.query(`UPDATE fiscal_documents SET environment = '2' WHERE id = ANY($1)`, [[inProgress, rejected]]);
    await setState(db, rejected, 'NOT_AUTHORIZED');
    await db.query(`UPDATE fiscal_documents SET state = 'AUTHORIZED', authorized_at = now() WHERE id = $1`, [testing]);
    await db.query(
      `UPDATE fiscal_documents SET state = 'AUTHORIZED', authorized_at = now() - interval '40 days' WHERE id = $1`,
      [oldTesting],
    );

    // Lo usado es de la cuenta: la otra empresa, sin comprobantes, ve lo mismo.
    for (const tenant of [s.tenant, second]) {
      const res = await http()
        .get(`/api/v1/admin/subscriptions/${tenant}`)
        .set('Authorization', bearer(admin))
        .expect(200);
      expect(res.body).toMatchObject({
        documentsUsed: 2,
        testDocuments: 1,
        documentsQuota: 250,
        companiesUsed: 2,
        companiesLimit: 1,
      });
    }
  });

  it('lista por nombre, filtra por estado y busca por nombre, RUC o correo de la cuenta', async () => {
    const admin = await adminToken();
    const tag = randomUUID().slice(0, 8);
    const s = await billingScenario(http(), db);
    await db.query('UPDATE tenants SET name = $1 WHERE id = $2', [`Beta ${tag}`, s.tenant]);
    const other = await newOwner(http());
    await db.query('UPDATE tenants SET name = $1 WHERE id = $2', [`Alfa ${tag}`, other.tenant]);
    await db.query(`UPDATE account_subscriptions SET status = 'SUSPENDED' WHERE user_id = $1`, [other.userId]);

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

  it('responde 404 a una empresa que no existe o no tiene cuenta y 400 a un id que no es UUID', async () => {
    const admin = await adminToken();
    const orphan = (await db.query(`INSERT INTO tenants (name) VALUES ('Sin cuenta') RETURNING id`)).rows[0]
      .id as string;
    for (const tenant of [randomUUID(), orphan]) {
      await http()
        .get(`/api/v1/admin/subscriptions/${tenant}`)
        .set('Authorization', bearer(admin))
        .expect(404);
      const res = await change(admin, tenant, { plan: 'SME', status: 'ACTIVE', modules: [] }).expect(404);
      expect(res.body.errorCode).toBe('NOT_FOUND');
    }
    await http().get('/api/v1/admin/subscriptions/no-es-uuid').set('Authorization', bearer(admin)).expect(400);
  });

  it('cambia plan, estado, vigencia y submódulos, en orden y sin repetir, con su auditoría', async () => {
    const admin = await adminToken();
    const { tenant, userId } = await newOwner(http());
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
      documentsQuota: 250,
      companiesLimit: 1,
    });
    const adminId = await db.query(`SELECT updated_by FROM account_subscriptions WHERE user_id = $1`, [userId]);
    const audit = await db.query(
      `SELECT actor_id, metadata FROM audit_events
       WHERE action = 'SUBSCRIPTION_UPDATED' AND tenant_id = $1 AND entity_type = 'TENANT' AND entity_id = $1`,
      [tenant],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor_id).toBe(adminId.rows[0].updated_by);
    expect(audit.rows[0].metadata).toEqual({
      account: userId,
      plan: 'SME',
      status: 'ACTIVE',
      validUntil,
      modules: ['INVOICE', 'DELIVERY_GUIDE', 'WITHHOLDING'],
      previous: {
        plan: 'FREE',
        status: 'ACTIVE',
        validUntil: null,
        modules: ['INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE'],
      },
    });

    // Sin validUntil queda sin vencimiento.
    const again = await change(admin, tenant, { plan: 'SME', status: 'ACTIVE', modules: [] }).expect(200);
    expect(again.body).toMatchObject({ validUntil: null, modules: [] });
  });

  it('rechaza un estado o un submódulo desconocidos y la falta de campos', async () => {
    const admin = await adminToken();
    const { tenant, userId } = await newOwner(http());
    const valid = { plan: 'SME', status: 'ACTIVE', modules: ['INVOICE'] };
    for (const [body, field] of [
      [{ ...valid, plan: 'X'.repeat(21) }, 'plan'],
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
    expect(await accountPlan(userId)).toBe('FREE');
  });

  it('el plan es de la cuenta: cambiarlo desde una empresa vale para las demás; los submódulos no', async () => {
    const admin = await adminToken();
    const owner = await newOwner(http());
    await change(admin, owner.tenant, { plan: 'SME', status: 'ACTIVE', modules: ['INVOICE'] }).expect(200);
    const second = await earlierCompany(owner.userId);
    await change(admin, second, { plan: 'ENTERPRISE', status: 'ACTIVE', modules: ['WITHHOLDING'] }).expect(200);
    const first = await http()
      .get(`/api/v1/admin/subscriptions/${owner.tenant}`)
      .set('Authorization', bearer(admin))
      .expect(200);
    expect(first.body).toMatchObject({
      plan: 'ENTERPRISE',
      documentsQuota: null,
      companiesUsed: 2,
      companiesLimit: 1,
      modules: ['INVOICE'],
    });
  });
});

describe('empresas de la cuenta', () => {
  it('cada cuenta lleva una sola empresa, con cualquier plan', async () => {
    const admin = await adminToken();
    const owner = await newOwner(http());
    for (const plan of ['FREE', 'ENTREPRENEUR', 'SME', 'ENTERPRISE']) {
      await change(admin, owner.tenant, { plan, status: 'ACTIVE', modules: ['INVOICE'] }).expect(200);
      const refused = await createTenant(owner.token).expect(403);
      expect(refused.body.errorCode).toBe('COMPANY_LIMIT_REACHED');
    }
    const tenants = await http().get('/api/v1/tenants').set('Authorization', bearer(owner.token)).expect(200);
    expect(tenants.body.map((t: { id: string }) => t.id)).toEqual([owner.tenant]);
  });

  it('dos primeras altas a la vez dejan una sola empresa', async () => {
    const user = await registerAndLogin(http());
    const results = await Promise.all([1, 2, 3].map(() => createTenant(user.accessToken)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 403, 403]);
  });

  it('una cuenta que ya tenía varias las conserva y sigue emitiendo', async () => {
    const s = await billingScenario(http(), db);
    const second = await earlierCompany(await ownerOf(s.tenant));
    const tenants = await http().get('/api/v1/tenants').set('Authorization', bearer(s.owner)).expect(200);
    expect(tenants.body.map((t: { id: string }) => t.id).sort()).toEqual([s.tenant, second].sort());
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID())
      .set('X-Tenant-Id', s.tenant)
      .expect(202);
    await createTenant(s.owner).expect(403);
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
      planName: 'Gratis',
      status: 'ACTIVE',
      validUntil: null,
      active: true,
      modules: ['INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE'],
      documentsUsed: 0,
      testDocuments: 0,
      documentsQuota: 15,
      companiesUsed: 1,
      companiesLimit: 1,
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

  it('una empresa sin cuenta (creada fuera de la API) no emite', async () => {
    await db.query('UPDATE tenant_subscriptions SET account_user_id = NULL WHERE tenant_id = $1', [s.tenant]);
    const res = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);
    expect(res.body.errorCode).toBe('SUBSCRIPTION_INACTIVE');
    await http().get('/api/v1/tenants/current/subscription').set('Authorization', bearer(s.owner)).expect(404);
  });

  it('al llegar al cupo no emite en producción; pruebas sí, y subir de plan lo destraba', async () => {
    await db.query("UPDATE taxpayers SET default_environment = '2', production_enabled_at = now() WHERE id = $1", [
      s.taxpayer,
    ]);
    const ids = [];
    for (let i = 0; i < 14; i++) ids.push(await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50')));
    // 13 autorizados este mes y uno en trámite: 14 de 15.
    await db.query(`UPDATE fiscal_documents SET state = 'AUTHORIZED', authorized_at = now() WHERE id = ANY($1)`, [
      ids.slice(0, 13),
    ]);

    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(202);
    const before = await documentsOf(s.tenant);
    const full = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);
    expect(full.body.errorCode).toBe('DOCUMENT_QUOTA_REACHED');
    expect(await documentsOf(s.tenant)).toBe(before);

    // Uno que el SRI no autorizó libera su lugar.
    await setState(db, ids[13], 'NOT_AUTHORIZED');
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(202);
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(403);

    await change(admin, s.tenant, { plan: 'ENTERPRISE', status: 'ACTIVE', modules: ['INVOICE'] }).expect(200);
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(202);
  });

  it('el ambiente de pruebas no cuenta ni se corta', async () => {
    const ids = [];
    for (let i = 0; i < 15; i++) ids.push(await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50')));
    await db.query(`UPDATE fiscal_documents SET state = 'AUTHORIZED', authorized_at = now() WHERE id = ANY($1)`, [ids]);
    await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), randomUUID()).expect(202);
    const res = await http()
      .get('/api/v1/tenants/current/subscription')
      .set('Authorization', bearer(s.owner))
      .expect(200);
    expect(res.body).toMatchObject({ documentsUsed: 0, testDocuments: 15 });
  });

  it('repetir la clave de una factura ya emitida la devuelve aunque luego se suspenda la empresa', async () => {
    const key = randomUUID();
    const first = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), key).expect(202);
    await change(admin, s.tenant, { plan: 'FREE', status: 'SUSPENDED', modules: ['INVOICE'] }).expect(200);
    const again = await invoiceRequest(http(), s.owner, invoiceJson(s, '1', '11.50'), key).expect(202);
    expect(again.body.id).toBe(first.body.id);
  });
});
