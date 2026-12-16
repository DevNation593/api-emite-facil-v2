import pg from 'pg';
import type { Kysely } from 'kysely';
import { SECRET_CIPHER, type AesGcmSecretCipher } from '../../../src/certificate/secret-cipher.js';
import { AuditLog } from '../../../src/compliance/audit-log.js';
import { APP_CONFIG, type AppConfig } from '../../../src/config/app-config.js';
import { DATABASE } from '../../../src/database/database.module.js';
import type { DB } from '../../../src/database/schema.js';
import { TenantAccess } from '../../../src/tenancy/tenant-access.js';
import { webhookKey } from '../../../src/webhook/webhook-signer.js';
import { webhookSecretContext, WebhookSubscriptionService } from '../../../src/webhook/webhook-subscription.service.js';
import { WebhookUrlPolicy } from '../../../src/webhook/webhook-url-policy.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, memberToken, newOwner } from '../../support/scenario.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de webhook/WebhookSubscriptionApiIT.java, más lo que añade el plan de E6 (secreto ligado a su
// suscripción, altas y pruebas simultáneas, resolución fuera de la transacción). Con los interruptores de desarrollo
// encendidos, como AbstractIntegrationTest de Java.
const BASE = '/api/v1/webhooks/subscriptions';
/** Con una ficha en la consulta, como es habitual: no debe salir de la tabla de suscripciones. */
const URL = 'https://93.184.216.34/facturas?ficha=ficha-del-receptor';

let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let owner: string;
let ownerId: string;
let tenant: string;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, {
    EINVOICE_WEBHOOKS_ENABLED: 'true',
    EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP: 'true',
    EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES: 'true',
  });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});
beforeEach(async () => {
  ({ token: owner, userId: ownerId, tenant } = await newOwner(testApp.http));
});

const http = () => testApp.http;
const body = (url: string, ...eventTypes: string[]) => ({ url, eventTypes });
const create = (token: string, json: object) => http().post(BASE).set('Authorization', bearer(token)).send(json);
const created = async (...eventTypes: string[]) =>
  (await create(owner, body(URL, ...eventTypes)).expect(201)).body as { id: string; secret: string };
const list = (token: string) => http().get(BASE).set('Authorization', bearer(token));
const update = (token: string, id: string, json: object) =>
  http().put(`${BASE}/${id}`).set('Authorization', bearer(token)).send(json);
const rotate = (token: string, id: string) => http().post(`${BASE}/${id}/secret`).set('Authorization', bearer(token));
const remove = (token: string, id: string) => http().delete(`${BASE}/${id}`).set('Authorization', bearer(token));
const test = (token: string, id: string) => http().post(`${BASE}/${id}/test`).set('Authorization', bearer(token));
const events = async (action: string) =>
  Number(
    (await db.query('SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = $2', [tenant, action]))
      .rows[0].n,
  );

it('theSecretIsShownOnceAndStoredEncrypted', async () => {
  const response = await created('document.authorized', 'document.rejected');

  expect(response.secret).toMatch(/^whsec_/);
  expect((response as unknown as { status: string }).status).toBe('ACTIVE');
  const listed = (await list(owner).expect(200)).body as Array<Record<string, unknown>>;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ id: response.id, url: URL, consecutiveFailures: 0 });
  expect(listed[0]?.eventTypes).toHaveLength(2);
  expect(listed[0]).not.toHaveProperty('secret');
  // En la base no está ni el secreto ni su clave en claro.
  const stored = (await db.query('SELECT secret FROM webhook_subscriptions WHERE id = $1', [response.id])).rows[0]
    .secret as Buffer;
  const text = stored.toString('latin1');
  expect(text).not.toContain(response.secret);
  expect(text).not.toContain(response.secret.slice(6));
  expect(text).not.toContain(webhookKey(response.secret).toString('latin1'));
});

it('el secreto guardado se descifra con el contexto de su suscripción y no con el de otra', async () => {
  const first = await created('document.authorized');
  const second = await created('document.authorized');
  const cipher = testApp.app.get<symbol, AesGcmSecretCipher>(SECRET_CIPHER);
  const stored = (await db.query('SELECT secret FROM webhook_subscriptions WHERE id = $1', [first.id])).rows[0]
    .secret as Buffer;

  expect(cipher.decrypt(stored, webhookSecretContext(tenant, first.id)).toString('utf8')).toBe(first.secret);
  expect(() => cipher.decrypt(stored, webhookSecretContext(tenant, second.id))).toThrow();
});

it('onlyOwnersAndAdministratorsManageSubscriptions', async () => {
  const { id } = await created('document.authorized');

  await create(await memberToken(http(), db, tenant, 'ADMIN'), body(URL, 'document.received')).expect(201);
  for (const role of ['BILLER', 'AUDITOR']) {
    const token = await memberToken(http(), db, tenant, role);
    await create(token, body(URL, 'document.received')).expect(403);
    await list(token).expect(403);
    await update(token, id, { url: URL, eventTypes: ['document.received'], enabled: false }).expect(403);
    await remove(token, id).expect(403);
    await rotate(token, id).expect(403);
  }
});

it('malformedSubscriptionsAreRejected', async () => {
  await create(owner, body(URL, 'document.cancelled')).expect(400);
  await create(owner, { url: URL, eventTypes: [] }).expect(400);
  await create(owner, { eventTypes: ['document.received'] }).expect(400);
  const ftp = await create(owner, body('ftp://93.184.216.34/x', 'document.received')).expect(422);
  expect(ftp.body.errorCode).toBe('WEBHOOK_URL_NOT_ALLOWED');
  const userInfo = await create(owner, body('https://usuario:clave@93.184.216.34/x', 'document.received')).expect(422);
  expect(userInfo.body.errorCode).toBe('WEBHOOK_URL_NOT_ALLOWED');
  expect((await list(owner).expect(200)).body).toHaveLength(0);
});

it('repeatedEventTypesCountOnce', async () => {
  const response = (await create(owner, body(URL, 'document.received', 'document.received')).expect(201)).body;

  expect(response.eventTypes).toEqual(['document.received']);
});

it('thereIsALimitToSubscriptions', async () => {
  for (let i = 0; i < 10; i++) await created('document.received');

  const res = await create(owner, body(URL, 'document.received')).expect(409);
  expect(res.body.errorCode).toBe('WEBHOOK_LIMIT_REACHED');
});

it('dos altas simultáneas con nueve existentes dejan diez, no once', async () => {
  for (let i = 0; i < 9; i++) await created('document.received');

  const statuses = (
    await Promise.all([create(owner, body(URL, 'document.received')), create(owner, body(URL, 'document.received'))])
  )
    .map((res) => res.status)
    .sort((a, b) => a - b);

  expect(statuses).toEqual([201, 409]);
  expect((await list(owner).expect(200)).body).toHaveLength(10);
});

it('aSubscriptionCanBeChangedDisabledAndEnabledAgain', async () => {
  const { id } = await created('document.authorized');
  await db.query('UPDATE webhook_subscriptions SET consecutive_failures = 7 WHERE id = $1', [id]);

  const disabled = await update(owner, id, {
    url: 'https://93.184.216.34/otra',
    eventTypes: ['document.delivered'],
    description: 'ERP',
    enabled: false,
  }).expect(200);
  expect(disabled.body).toMatchObject({
    url: 'https://93.184.216.34/otra',
    eventTypes: ['document.delivered'],
    description: 'ERP',
    status: 'DISABLED',
    disabledReason: 'MANUAL',
  });

  const enabled = await update(owner, id, {
    url: 'https://93.184.216.34/otra',
    eventTypes: ['document.delivered'],
    enabled: true,
  }).expect(200);
  expect(enabled.body).toMatchObject({ status: 'ACTIVE', disabledReason: null, consecutiveFailures: 0 });
  await update(owner, id, { url: 'ftp://93.184.216.34/x', eventTypes: ['document.delivered'], enabled: true }).expect(
    422,
  );
});

it('anAddressThatStoppedWorkingCanStillBeSwitchedOff', async () => {
  const { id } = await created('document.authorized');
  // El dominio del receptor dejó de existir después de registrarlo.
  const gone = 'https://receptor.no-existe.invalid/avisos';
  await db.query('UPDATE webhook_subscriptions SET url = $1 WHERE id = $2', [gone, id]);
  const json = (url: string, enabled: boolean) => ({ url, eventTypes: ['document.authorized'], enabled });

  const off = await update(owner, id, json(gone, false)).expect(200);
  expect(off.body.status).toBe('DISABLED');

  // Encenderla, o cambiarla a otra que tampoco existe, sí vuelve a comprobarla.
  await update(owner, id, json(gone, true)).expect(422);
  await update(owner, id, json(gone.replace('/avisos', '/otra'), false)).expect(422);
});

it('theAddressIsLookedUpOutsideAnyTransaction', async () => {
  const { id } = await created('document.authorized');
  const locksFree: boolean[] = [];
  // Resolver un nombre puede tardar lo que el receptor quiera: no puede retener una conexión ni un bloqueo. Mientras
  // resuelve, otra conexión toma sin esperar los bloqueos que el alta y el cambio toman en su transacción.
  const watching = new WebhookUrlPolicy(true, true, async () => {
    try {
      await db.query('BEGIN');
      await db.query('SELECT id FROM tenants WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [tenant]);
      await db.query('SELECT id FROM webhook_subscriptions WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [id]);
      locksFree.push(true);
    } catch {
      locksFree.push(false);
    } finally {
      await db.query('ROLLBACK');
    }
    return ['93.184.216.34'];
  });
  const config = testApp.app.get<symbol, AppConfig>(APP_CONFIG);
  const service = new WebhookSubscriptionService(
    testApp.app.get<symbol, Kysely<DB>>(DATABASE),
    testApp.app.get(AuditLog),
    testApp.app.get<symbol, AesGcmSecretCipher>(SECRET_CIPHER),
    watching,
    config.webhooks,
  );
  const access = new TenantAccess(ownerId, tenant, 'OWNER');

  await service.create(access, 'https://receptor.example/a', ['document.received'], null);
  await service.update(access, id, 'https://receptor.example/b', ['document.received'], null, true);

  expect(locksFree).toEqual([true, true]);
  expect(await events('WEBHOOK_CREATED')).toBe(2);
  expect(await events('WEBHOOK_UPDATED')).toBe(1);
});

it('un resolvedor lento no detiene otras peticiones', async () => {
  const slow = new WebhookUrlPolicy(true, true, async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return ['93.184.216.34'];
  });
  const config = testApp.app.get<symbol, AppConfig>(APP_CONFIG);
  const service = new WebhookSubscriptionService(
    testApp.app.get<symbol, Kysely<DB>>(DATABASE),
    testApp.app.get(AuditLog),
    testApp.app.get<symbol, AesGcmSecretCipher>(SECRET_CIPHER),
    slow,
    config.webhooks,
  );
  const access = new TenantAccess(ownerId, tenant, 'OWNER');

  const slowCreate = service.create(access, 'https://lento.example/a', ['document.received'], null);
  const started = performance.now();
  await list(owner).expect(200);
  const elapsed = performance.now() - started;
  await slowCreate;

  expect(elapsed).toBeLessThan(1_500);
});

it('rotatingGivesANewSecretAndKeepsTheOldOneForADay', async () => {
  const { id, secret: first } = await created('document.authorized');

  const rotated = await rotate(owner, id).expect(200);

  expect(rotated.body.previousSecretExpiresAt).toEqual(expect.any(String));
  expect(rotated.body.secret).toMatch(/^whsec_/);
  expect(rotated.body.secret).not.toBe(first);
  const window = await db.query(
    `SELECT previous_secret IS NOT NULL
        AND previous_secret_expires_at BETWEEN now() + interval '23 hours' AND now() + interval '25 hours' AS ok
       FROM webhook_subscriptions WHERE id = $1`,
    [id],
  );
  expect(window.rows[0].ok).toBe(true);
  const listed = (await list(owner).expect(200)).body as Array<Record<string, unknown>>;
  expect(listed[0]?.previousSecretExpiresAt).toEqual(expect.any(String));
  expect(listed[0]).not.toHaveProperty('secret');
});

it('aDeletedSubscriptionIsGone', async () => {
  const { id } = await created('document.authorized');

  await remove(owner, id).expect(204);

  expect((await list(owner).expect(200)).body).toHaveLength(0);
  await remove(owner, id).expect(404);
});

it('anotherCompanySeesAndChangesNothing', async () => {
  const { id } = await created('document.authorized');
  const { token: stranger } = await newOwner(http());

  expect((await list(stranger).expect(200)).body).toHaveLength(0);
  await update(stranger, id, { url: URL, eventTypes: ['document.received'], enabled: false }).expect(404);
  await rotate(stranger, id).expect(404);
  await remove(stranger, id).expect(404);
  await test(stranger, id).expect(404);
  // Y con la cabecera de la empresa ajena, ni eso.
  await list(stranger).set('X-Tenant-Id', tenant).expect(403);
  expect(((await list(owner).expect(200)).body as Array<{ status: string }>)[0]?.status).toBe('ACTIVE');
});

it('everyChangeIsAuditedWithoutTheAddressOrTheSecret', async () => {
  const { id, secret } = await created('document.authorized');
  await update(owner, id, { url: URL, eventTypes: ['document.received'], enabled: false }).expect(200);
  const rotated = (await rotate(owner, id).expect(200)).body.secret as string;
  await remove(owner, id).expect(204);

  for (const action of ['WEBHOOK_CREATED', 'WEBHOOK_UPDATED', 'WEBHOOK_SECRET_ROTATED', 'WEBHOOK_DELETED']) {
    expect(await events(action), action).toBe(1);
  }
  const audited = (
    await db.query("SELECT metadata::text AS m FROM audit_events WHERE tenant_id = $1 AND action LIKE 'WEBHOOK_%'", [
      tenant,
    ])
  ).rows
    .map((row: { m: string }) => row.m)
    .join(' ');
  for (const forbidden of ['ficha-del-receptor', '93.184.216.34', secret, secret.slice(6), rotated, 'whsec_']) {
    expect(audited).not.toContain(forbidden);
  }
});

it('dos avisos de prueba simultáneos dejan uno y un 409 WEBHOOK_TEST_PENDING', async () => {
  const { id } = await created('document.authorized');

  const responses = await Promise.all([test(owner, id), test(owner, id)]);

  expect(responses.map((res) => res.status).sort((a, b) => a - b)).toEqual([202, 409]);
  expect(responses.find((res) => res.status === 409)?.body.errorCode).toBe('WEBHOOK_TEST_PENDING');
  const count = await db.query(
    "SELECT count(*) AS n FROM webhook_deliveries WHERE subscription_id = $1 AND event_type = 'webhook.test'",
    [id],
  );
  expect(Number(count.rows[0].n)).toBe(1);
  expect(await events('WEBHOOK_TEST_REQUESTED')).toBe(1);
});
