import { bearer, type BillingScenario, memberToken } from '../../support/scenario.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import { eventType, json, signedWith, WebhookHarness, type Subscribed } from '../../support/webhook-scenario.js';

// Traducción de webhook/WebhookTestIT.java: probar una dirección sin emitir un comprobante. La vuelta a la cola de un
// aviso de prueba vencido está en due-webhook-scheduler.int.spec.ts.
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

const test = (token: string, subscription: string) =>
  h.http.post(`/api/v1/webhooks/subscriptions/${subscription}/test`).set('Authorization', bearer(token));
const delivery = async (id: string) =>
  (await h.db.query('SELECT * FROM webhook_deliveries WHERE id = $1', [id])).rows[0] as Record<string, unknown>;

async function requested(subscribed: Subscribed): Promise<string> {
  const res = await test(s.owner, subscribed.id).expect(202);
  expect(res.body).toMatchObject({ eventType: 'webhook.test', documentId: null, status: 'PENDING' });
  return res.body.id as string;
}

it('aTestNotificationArrivesSignedWithoutAnyDocument', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const id = await requested(subscribed);

  expect(await h.webhooks.processTests(s.tenant, subscribed.id)).toBe(1);

  const received = h.receiver.received(subscribed.name);
  expect(received).toHaveLength(1);
  const request = received[0]!;
  expect(signedWith(request, subscribed.secret)).toBe(true);
  expect(eventType(request)).toBe('webhook.test');
  const body = json(request);
  expect(Object.keys(body)).toEqual(['eventId', 'eventType', 'occurredAt', 'tenantId', 'subscriptionId']);
  expect(body).toMatchObject({ tenantId: s.tenant, subscriptionId: subscribed.id });
  expect(request.headers['webhook-id']).toBe(body.eventId);
  expect(await delivery(id)).toMatchObject({ status: 'SENT', last_status: 200 });
  const history = await h.http
    .get(`/api/v1/webhooks/subscriptions/${subscribed.id}/deliveries`)
    .set('Authorization', bearer(s.owner))
    .expect(200);
  expect(history.body.items[0]).toMatchObject({ eventType: 'webhook.test', status: 'SENT' });
});

it('aFailedTestIsTriedOnceAndDoesNotCountAgainstTheSubscription', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  h.receiver.on(subscribed.name, reply.status(500));
  const id = await requested(subscribed);

  expect(await h.webhooks.processTests(s.tenant, subscribed.id)).toBe(0);

  expect(await delivery(id)).toMatchObject({
    status: 'FAILED',
    attempt_count: 1,
    last_status: 500,
    next_attempt_at: null,
  });
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 0, failing_since: null });
  // Para probar otra vez se pide otro aviso de prueba, no se reintenta este.
  const retried = await h.http
    .post(`/api/v1/webhooks/deliveries/${id}/retry`)
    .set('Authorization', bearer(s.owner))
    .expect(409);
  expect(retried.body.errorCode).toBe('WEBHOOK_DELIVERY_NOT_RETRYABLE');
  await requested(subscribed);
});

it('onlyOneTestAtATimePerSubscription', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  await requested(subscribed);

  const again = await test(s.owner, subscribed.id).expect(409);
  expect(again.body.errorCode).toBe('WEBHOOK_TEST_PENDING');

  // Otra suscripción no está esperando nada.
  await requested(await h.subscribe(s, 'document.received'));
  await h.webhooks.processTests(s.tenant, subscribed.id);
  await requested(subscribed);
});

it('aDisabledSubscriptionIsNotTested', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  await h.db.query("UPDATE webhook_subscriptions SET status = 'DISABLED', disabled_reason = 'MANUAL' WHERE id = $1", [
    subscribed.id,
  ]);

  const res = await test(s.owner, subscribed.id).expect(409);

  expect(res.body.errorCode).toBe('WEBHOOK_SUBSCRIPTION_DISABLED');
  const count = await h.db.query('SELECT count(*) AS n FROM webhook_deliveries WHERE subscription_id = $1', [
    subscribed.id,
  ]);
  expect(Number(count.rows[0].n)).toBe(0);
});

it('onlyOwnersAndAdministratorsOfThatCompanyRequestATest', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  for (const role of ['BILLER', 'AUDITOR']) {
    await test(await memberToken(h.http, h.db, s.tenant, role), subscribed.id).expect(403);
  }
  const stranger = await h.scenario();
  await test(stranger.owner, subscribed.id).expect(404);
  await test(s.owner, crypto.randomUUID()).expect(404);

  await test(await memberToken(h.http, h.db, s.tenant, 'ADMIN'), subscribed.id).expect(202);

  const audit = await h.db.query(
    "SELECT metadata::text AS metadata FROM audit_events WHERE tenant_id = $1 AND action = 'WEBHOOK_TEST_REQUESTED'",
    [s.tenant],
  );
  expect(audit.rows).toHaveLength(1);
  expect(audit.rows[0].metadata).not.toContain(h.receiver.url(subscribed.name));
});
