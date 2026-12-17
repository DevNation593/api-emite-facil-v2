import { APP_CONFIG, type AppConfig } from '../../../src/config/app-config.js';
import { WebhookHistoryPurge } from '../../../src/webhook/webhook-history-purge.js';
import type { BillingScenario } from '../../support/scenario.js';
import {
  WebhookHarness,
  type Subscribed,
} from '../../support/webhook-scenario.js';

// Lo terminado y antiguo se borra; lo pendiente, nunca.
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

const purge = () => h.testApp.app.get(WebhookHistoryPurge);

/** Un aviso de prueba de la suscripción, con ese estado y de hace tantos días. */
async function delivery(
  subscribed: Subscribed,
  status: string,
  daysAgo: number,
): Promise<string> {
  const inserted = await h.db.query(
    `INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, status, occurred_at)
     VALUES ($1, $2, gen_random_uuid(), 'webhook.test', $3, now() - make_interval(days => $4)) RETURNING id`,
    [s.tenant, subscribed.id, status, daysAgo],
  );
  return inserted.rows[0].id as string;
}

const exists = async (id: string) =>
  Number(
    (
      await h.db.query(
        'SELECT count(*) AS n FROM webhook_deliveries WHERE id = $1',
        [id],
      )
    ).rows[0].n,
  ) === 1;

it('finishedNotificationsOlderThanTheRetentionAreDeletedAndNothingElse', async () => {
  expect(
    h.testApp.app.get<symbol, AppConfig>(APP_CONFIG).webhooks
      .historyRetentionMs,
  ).toBe(90 * 86_400_000);
  const subscribed = await h.subscribe(s, 'document.authorized');
  const oldSent = await delivery(subscribed, 'SENT', 91);
  const oldFailed = await delivery(subscribed, 'FAILED', 91);
  const recentSent = await delivery(subscribed, 'SENT', 89);
  // Un aviso que sigue reintentándose no se toca, por antiguo que sea.
  const oldPending = await delivery(subscribed, 'PENDING', 200);
  const oldSending = await delivery(subscribed, 'SENDING', 200);

  expect(await purge().purge()).toBeGreaterThanOrEqual(2);

  expect(await exists(oldSent)).toBe(false);
  expect(await exists(oldFailed)).toBe(false);
  expect(await exists(recentSent)).toBe(true);
  expect(await exists(oldPending)).toBe(true);
  expect(await exists(oldSending)).toBe(true);
});

it('un aviso fallido que se reintenta mientras corre la purga no se borra', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const retried = await delivery(subscribed, 'FAILED', 120);
  const other = await delivery(subscribed, 'FAILED', 120);

  // Como el reintento manual: bloquea la fila y la pasa a PENDING antes de confirmar.
  await h.db.query('BEGIN');
  try {
    await h.db.query(
      'SELECT id FROM webhook_deliveries WHERE id = $1 FOR UPDATE',
      [retried],
    );
    await h.db.query(
      `UPDATE webhook_deliveries SET status = 'PENDING', next_attempt_at = now() WHERE id = $1`,
      [retried],
    );
    const purging = purge().purge();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await h.db.query('COMMIT');
    await purging;
  } catch (error) {
    await h.db.query('ROLLBACK');
    throw error;
  }

  expect(await exists(retried)).toBe(true);
  expect(await exists(other)).toBe(false);
});

it('aLargeBacklogIsDeletedInBatchesUntilNothingIsLeft', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  await h.db.query(
    `INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, status, occurred_at)
     SELECT $1, $2, gen_random_uuid(), 'webhook.test', 'SENT', now() - interval '120 days'
       FROM generate_series(1, 2500)`,
    [s.tenant, subscribed.id],
  );

  expect(await purge().purge()).toBeGreaterThanOrEqual(2500);

  const left = await h.db.query(
    'SELECT count(*) AS n FROM webhook_deliveries WHERE subscription_id = $1',
    [subscribed.id],
  );
  expect(Number(left.rows[0].n)).toBe(0);
});

it('con el plazo ya vencido hace un único lote y para', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  await h.db.query(
    `INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, status, occurred_at)
     SELECT $1, $2, gen_random_uuid(), 'webhook.test', 'SENT', now() - interval '120 days'
       FROM generate_series(1, 2500)`,
    [s.tenant, subscribed.id],
  );

  expect(await purge().purge(0)).toBe(1000);

  const left = await h.db.query(
    'SELECT count(*) AS n FROM webhook_deliveries WHERE subscription_id = $1',
    [subscribed.id],
  );
  expect(Number(left.rows[0].n)).toBe(1500);
});
