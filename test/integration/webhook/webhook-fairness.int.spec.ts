import { APP_CONFIG, type AppConfig } from '../../../src/config/app-config.js';
import { WebhookRepository } from '../../../src/webhook/webhook.repository.js';
import { bearer, type BillingScenario } from '../../support/scenario.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import { WebhookHarness } from '../../support/webhook-scenario.js';

// Traducción de webhook/WebhookFairnessIT.java: los avisos de una empresa no acaparan el envío, como mucho dos a la
// vez por empresa.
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

const settings = () => h.testApp.app.get<symbol, AppConfig>(APP_CONFIG).webhooks;
const repository = () => h.testApp.app.get(WebhookRepository);

/** Un aviso de prueba de la suscripción, en ese estado; si está en curso, desde hace tantos segundos. */
async function delivery(tenant: string, subscription: string, status: string, sendingForSeconds: number) {
  const inserted = await h.db.query(
    `INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, status, sending_since,
       attempt_count, next_attempt_at)
     VALUES ($1, $2, gen_random_uuid(), 'webhook.test', $3::text,
       CASE WHEN $3::text = 'SENDING' THEN now() - make_interval(secs => $4) END, 0, now())
     RETURNING id`,
    [tenant, subscription, status, sendingForSeconds],
  );
  return inserted.rows[0].id as string;
}

const claim = (id: string) =>
  repository().claim(h.kysely, id, settings().sendLeaseMs, settings().maxConcurrentPerTenant, settings().busyDelayMs);
const row = async (id: string) =>
  (await h.db.query('SELECT * FROM webhook_deliveries WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
const sending = async (tenant: string) =>
  Number(
    (
      await h.db.query("SELECT count(*) AS n FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'SENDING'", [
        tenant,
      ])
    ).rows[0].n,
  );

it('aCompanyAtItsLimitWaitsWithoutSpendingAnAttempt', async () => {
  expect(settings().maxConcurrentPerTenant).toBe(2);
  expect(settings().busyDelayMs).toBe(5_000);
  const subscribed = await h.subscribe(s, 'document.authorized');
  await delivery(s.tenant, subscribed.id, 'SENDING', 1);
  await delivery(s.tenant, subscribed.id, 'SENDING', 1);
  const waiting = await delivery(s.tenant, subscribed.id, 'PENDING', 0);

  expect(await claim(waiting)).toBeNull();

  expect(await row(waiting)).toMatchObject({ status: 'PENDING', attempt_count: 0 });
  const delay = Number(
    (
      await h.db.query(
        'SELECT extract(epoch FROM next_attempt_at - now()) * 1000 AS ms FROM webhook_deliveries WHERE id = $1',
        [waiting],
      )
    ).rows[0].ms,
  );
  expect(Math.abs(delay - 5_000)).toBeLessThanOrEqual(1_500);
});

it('anotherCompanysSendsAndAbandonedSendsDoNotCount', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const other = await h.scenario();
  const otherSubscription = (
    await h.db.query(
      `INSERT INTO webhook_subscriptions (tenant_id, url, event_types, secret, created_by)
       SELECT $1, 'https://93.184.216.34/x', ARRAY['document.authorized'], '\\x00'::bytea, user_id
         FROM memberships WHERE tenant_id = $1 RETURNING id`,
      [other.tenant],
    )
  ).rows[0].id as string;
  await delivery(other.tenant, otherSubscription, 'SENDING', 1);
  await delivery(other.tenant, otherSubscription, 'SENDING', 1);
  // Dos envíos propios que llevan más que el plazo de envío: se dan por abandonados.
  const abandoned = settings().sendLeaseMs / 1000 + 5;
  await delivery(s.tenant, subscribed.id, 'SENDING', abandoned);
  await delivery(s.tenant, subscribed.id, 'SENDING', abandoned);
  const mine = await delivery(s.tenant, subscribed.id, 'PENDING', 0);

  expect(await claim(mine)).not.toBeNull();
  expect(await row(mine)).toMatchObject({ status: 'SENDING', attempt_count: 1 });
});

it('concurrentClaimsOfOneCompanyNeverExceedTheLimit', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const pending: string[] = [];
  for (let i = 0; i < 8; i++) pending.push(await delivery(s.tenant, subscribed.id, 'PENDING', 0));

  const claims = await Promise.all(pending.map((id) => claim(id)));

  expect(claims.filter((c) => c !== null)).toHaveLength(2);
  expect(await sending(s.tenant)).toBe(2);
});

it('aSlowReceiverDoesNotHoldBackAnotherCompany', async () => {
  const slow = await h.subscribe(s, 'document.authorized');
  h.receiver.on(slow.name, reply.delayed(3_000, 200));
  for (let i = 0; i < 10; i++) await delivery(s.tenant, slow.id, 'PENDING', 0);
  const fastCompany = await h.scenario();
  const name = `rapido-${crypto.randomUUID()}`;
  const created = await h.http
    .post('/api/v1/webhooks/subscriptions')
    .set('Authorization', bearer(fastCompany.owner))
    .send({ url: h.receiver.url(name), eventTypes: ['document.authorized'] })
    .expect(201);
  const fast = created.body.id as string;
  const fastDelivery = await delivery(fastCompany.tenant, fast, 'PENDING', 0);

  // Tres consumidores, como la cola de verdad pero más pequeña: tres mensajes de la empresa lenta llegan antes que el
  // de la rápida. Sin tope por empresa, los tres quedarían enviando a la lenta y la rápida esperaría segundos; con él,
  // el tercero la deja y atiende a la rápida.
  const started = performance.now();
  const slowOnes = [0, 1, 2].map(() => h.webhooks.processTests(s.tenant, slow.id));
  const fastMessage = h.webhooks.processTests(fastCompany.tenant, fast);

  expect(await fastMessage).toBe(1);
  expect(performance.now() - started).toBeLessThan(2_500);
  expect(await row(fastDelivery)).toMatchObject({ status: 'SENT' });
  expect(await sending(s.tenant)).toBeLessThanOrEqual(2);
  await Promise.all(slowOnes);
}, 120_000);
