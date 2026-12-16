import pg from 'pg';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, newOwner } from '../../support/scenario.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de la parte de API de webhook/WebhooksDisabledIT.java: como viene de fábrica, la función apagada. La
// parte de anotar y enviar llega con el registro de avisos (Task 5).
const BODY = { url: 'https://93.184.216.34/x', eventTypes: ['document.authorized'], enabled: true };
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack);
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

it('nothingIsRegisteredOrEnabledWhileTheFeatureIsOff', async () => {
  const { token: owner, tenant } = await newOwner(testApp.http);
  // Una suscripción que quedó de cuando estuvo encendida.
  const left = (
    await db.query(
      `INSERT INTO webhook_subscriptions (tenant_id, url, event_types, status, disabled_reason, secret, created_by)
       SELECT $1, 'https://93.184.216.34/x', ARRAY['document.authorized'], 'DISABLED', 'MANUAL', decode('00', 'hex'), user_id
         FROM memberships WHERE tenant_id = $1 RETURNING id`,
      [tenant],
    )
  ).rows[0].id as string;
  const base = '/api/v1/webhooks/subscriptions';
  const auth = bearer(owner);

  const created = await testApp.http.post(base).set('Authorization', auth).send(BODY).expect(409);
  expect(created.body.errorCode).toBe('WEBHOOKS_DISABLED');
  const enabled = await testApp.http.put(`${base}/${left}`).set('Authorization', auth).send(BODY).expect(409);
  expect(enabled.body.errorCode).toBe('WEBHOOKS_DISABLED');

  // Lo que hay se sigue viendo, y se puede apagar.
  expect((await testApp.http.get(base).set('Authorization', auth).expect(200)).body).toHaveLength(1);
  await db.query("UPDATE webhook_subscriptions SET status = 'ACTIVE', disabled_reason = NULL WHERE id = $1", [left]);
  const off = await testApp.http
    .put(`${base}/${left}`)
    .set('Authorization', auth)
    .send({ ...BODY, enabled: false })
    .expect(200);
  expect(off.body.status).toBe('DISABLED');
});
