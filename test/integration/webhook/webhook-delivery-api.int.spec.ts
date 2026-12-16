import { APP_CONFIG, type AppConfig } from '../../../src/config/app-config.js';
import { bearer, type BillingScenario, memberToken } from '../../support/scenario.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import { WebhookHarness, type Subscribed } from '../../support/webhook-scenario.js';

// Traducción de webhook/WebhookDeliveryApiIT.java: el historial de avisos de una suscripción y el reintento manual.
let h: WebhookHarness;
let s: BillingScenario;

beforeAll(async () => {
  h = await WebhookHarness.start();
}, 300_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  s = await h.scenario();
});

const history = (token: string, subscription: string, query = '') =>
  h.http.get(`/api/v1/webhooks/subscriptions/${subscription}/deliveries${query}`).set('Authorization', bearer(token));
const retry = (token: string, delivery: string) =>
  h.http.post(`/api/v1/webhooks/deliveries/${delivery}/retry`).set('Authorization', bearer(token));
const settings = () => h.testApp.app.get<symbol, AppConfig>(APP_CONFIG).webhooks;

/** Un aviso que agotó sus intentos. */
async function failedNotification(subscribed: Subscribed): Promise<string> {
  h.receiver.on(subscribed.name, reply.status(500));
  const document = await h.invoiceIn(s, 'AUTHORIZED');
  await h.db.query('UPDATE webhook_deliveries SET attempt_count = $1 WHERE document_id = $2', [
    settings().retryMaxAttempts - 1,
    document,
  ]);
  await h.webhooks.process(s.tenant, document);
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'FAILED' });
  return document;
}

it('theHistoryShowsWhatWasSentAndWhatFailedNewestFirst', async () => {
  const subscribed = await h.subscribe(s, 'document.received', 'document.authorized');
  const other = await h.subscribe(s, 'document.authorized');
  const sent = await h.invoiceIn(s, 'AUTHORIZED');
  await h.webhooks.process(s.tenant, sent);
  h.receiver.on(subscribed.name, reply.status(500));
  const failing = await h.invoiceIn(s, 'AUTHORIZED');
  await h.webhooks.process(s.tenant, failing);

  const all = (await history(s.owner, subscribed.id).expect(200)).body;
  expect(all.total).toBe(4);
  expect(all.items).toHaveLength(4);
  // Los dos del segundo comprobante, que fallaron, van primero.
  expect(all.items[0]).toMatchObject({ documentId: failing, status: 'PENDING', attemptCount: 1, lastStatus: 500 });
  expect(all.items[0].lastError).toEqual(expect.any(String));
  expect(all.items[0].nextAttemptAt).toEqual(expect.any(String));
  expect(all.items[0].sentAt).toBeNull();
  expect(all.items[3]).toMatchObject({ documentId: sent, status: 'SENT', lastStatus: 200 });
  expect(all.items[3].sentAt).toEqual(expect.any(String));
  expect(all.items[3].eventId).toEqual(expect.any(String));
  expect(all.items[3].eventType).toEqual(expect.any(String));
  const page = (await history(s.owner, subscribed.id, '?page=1&size=3').expect(200)).body;
  expect(page.items).toHaveLength(1);
  expect(page).toMatchObject({ page: 1, total: 4 });
  expect((await history(s.owner, other.id).expect(200)).body.total).toBe(2);
  await history(s.owner, subscribed.id, '?size=1000').expect(400);
});

it('aFailedNotificationCanBeSentAgain', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const document = await failedNotification(subscribed);
  const { id } = await h.notification(document, 'document.authorized');
  h.receiver.on(subscribed.name, reply.status(200));

  await retry(s.owner, id).expect(202);

  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'PENDING', attempt_count: 0 });
  const due = await h.db.query('SELECT next_attempt_at <= now() AS ok FROM webhook_deliveries WHERE id = $1', [id]);
  expect(due.rows[0].ok).toBe(true);
  expect(await h.webhooks.process(s.tenant, document)).toBe(1);
  const row = await h.notification(document, 'document.authorized');
  expect(row).toMatchObject({ status: 'SENT' });
  // El reenvío lleva el identificador de siempre: el receptor puede reconocerlo.
  expect(h.receiver.received(subscribed.name).map((r) => r.headers['webhook-id'])).toEqual([
    row.event_id,
    row.event_id,
  ]);
  const audited = await h.db.query(
    "SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1 AND action = 'WEBHOOK_DELIVERY_RETRIED'",
    [s.tenant],
  );
  expect(Number(audited.rows[0].n)).toBe(1);
});

it('onlyAFailedNotificationOfAnActiveSubscriptionIsRetried', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const sent = await h.invoiceIn(s, 'AUTHORIZED');
  await h.webhooks.process(s.tenant, sent);
  const pending = await h.invoiceIn(s, 'AUTHORIZED');
  for (const document of [sent, pending]) {
    const res = await retry(s.owner, (await h.notification(document, 'document.authorized')).id).expect(409);
    expect(res.body.errorCode).toBe('WEBHOOK_DELIVERY_NOT_RETRYABLE');
  }
  await retry(s.owner, crypto.randomUUID()).expect(404);
  const failed = await failedNotification(subscribed);
  await h.http
    .put(`/api/v1/webhooks/subscriptions/${subscribed.id}`)
    .set('Authorization', bearer(s.owner))
    .send({ url: h.receiver.url(subscribed.name), eventTypes: ['document.authorized'], enabled: false })
    .expect(200);

  const res = await retry(s.owner, (await h.notification(failed, 'document.authorized')).id).expect(409);

  expect(res.body.errorCode).toBe('WEBHOOK_SUBSCRIPTION_DISABLED');
  expect(await h.notification(failed, 'document.authorized')).toMatchObject({ status: 'FAILED' });
});

it('theHistoryAndTheRetryAreForOwnersAndAdministratorsOfThatCompany', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const { id } = await h.notification(await failedNotification(subscribed), 'document.authorized');
  for (const role of ['BILLER', 'AUDITOR']) {
    const token = await memberToken(h.http, h.db, s.tenant, role);
    await history(token, subscribed.id).expect(403);
    await retry(token, id).expect(403);
  }
  const stranger = await h.scenario();
  await history(stranger.owner, subscribed.id).expect(404);
  await retry(stranger.owner, id).expect(404);
  const status = await h.db.query('SELECT status FROM webhook_deliveries WHERE id = $1', [id]);
  expect(status.rows[0].status).toBe('FAILED');

  await history(await memberToken(h.http, h.db, s.tenant, 'ADMIN'), subscribed.id).expect(200);
  await retry(await memberToken(h.http, h.db, s.tenant, 'ADMIN'), id).expect(202);
});
