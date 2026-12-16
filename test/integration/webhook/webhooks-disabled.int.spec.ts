import { DueWebhookScheduler } from '../../../src/webhook/due-webhook-scheduler.js';
import { bearer, invoiceJson, issueInvoice, newOwner } from '../../support/scenario.js';
import { WebhookHarness } from '../../support/webhook-scenario.js';

// Traducción de webhook/WebhooksDisabledIT.java: como viene de fábrica, la función apagada.
const BODY = { url: 'https://93.184.216.34/x', eventTypes: ['document.authorized'], enabled: true };
let h: WebhookHarness;

beforeAll(async () => {
  h = await WebhookHarness.start({ EINVOICE_WEBHOOKS_ENABLED: 'false' });
}, 300_000);
afterAll(async () => {
  await h?.stop();
});

it('nothingIsRegisteredOrEnabledWhileTheFeatureIsOff', async () => {
  const { token: owner, tenant } = await newOwner(h.http);
  // Una suscripción que quedó de cuando estuvo encendida.
  const left = (
    await h.db.query(
      `INSERT INTO webhook_subscriptions (tenant_id, url, event_types, status, disabled_reason, secret, created_by)
       SELECT $1, 'https://93.184.216.34/x', ARRAY['document.authorized'], 'DISABLED', 'MANUAL', decode('00', 'hex'), user_id
         FROM memberships WHERE tenant_id = $1 RETURNING id`,
      [tenant],
    )
  ).rows[0].id as string;
  const base = '/api/v1/webhooks/subscriptions';
  const auth = bearer(owner);

  const created = await h.http.post(base).set('Authorization', auth).send(BODY).expect(409);
  expect(created.body.errorCode).toBe('WEBHOOKS_DISABLED');
  const enabled = await h.http.put(`${base}/${left}`).set('Authorization', auth).send(BODY).expect(409);
  expect(enabled.body.errorCode).toBe('WEBHOOKS_DISABLED');

  // Lo que hay se sigue viendo, y se puede apagar.
  expect((await h.http.get(base).set('Authorization', auth).expect(200)).body).toHaveLength(1);
  await h.db.query("UPDATE webhook_subscriptions SET status = 'ACTIVE', disabled_reason = NULL WHERE id = $1", [left]);
  const off = await h.http
    .put(`${base}/${left}`)
    .set('Authorization', auth)
    .send({ ...BODY, enabled: false })
    .expect(200);
  expect(off.body.status).toBe('DISABLED');
});

it('nothingIsRecordedOrSentWhileTheFeatureIsOff', async () => {
  const s = await h.scenario();
  // Una suscripción activa que quedó de cuando estuvo encendida.
  await h.db.query(
    `INSERT INTO webhook_subscriptions (tenant_id, url, event_types, secret, created_by)
     SELECT $1, 'https://93.184.216.34/x', ARRAY['document.received','document.authorized'], decode('00', 'hex'), user_id
       FROM memberships WHERE tenant_id = $1`,
    [s.tenant],
  );
  const document = await issueInvoice(h.http, s.owner, invoiceJson(s, '2', '23.00'));

  for (let step = 0; step < 10; step++) await h.pipeline.advance(s.tenant, document);

  expect(await h.state(document)).toBe('AUTHORIZED');
  const count = await h.db.query('SELECT count(*) AS n FROM webhook_deliveries WHERE tenant_id = $1', [s.tenant]);
  expect(Number(count.rows[0].n)).toBe(0);
  expect(await h.testApp.app.get(DueWebhookScheduler).enqueueDue()).toBe(0);
  expect(await h.webhooks.process(s.tenant, document)).toBe(0);
});
