import { DueWebhookScheduler } from '../../../src/webhook/due-webhook-scheduler.js';
import { bearer, type BillingScenario } from '../../support/scenario.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import { WebhookHarness } from '../../support/webhook-scenario.js';

// Traducción de webhook/DueWebhookSchedulerIT.java y de la parte de cola de WebhookTestIT.java: los avisos con un
// intento vencido vuelven a su cola a través del outbox.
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

const scheduler = () => h.testApp.app.get(DueWebhookScheduler);
const dueEvents = async (document: string) =>
  Number(
    (
      await h.db.query(
        "SELECT count(*) AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'WEBHOOK_DUE'",
        [document],
      )
    ).rows[0].n,
  );

it('aDocumentWithDueNotificationsGetsOneEventAndALease', async () => {
  await h.subscribe(s, 'document.received', 'document.authorized');
  const document = await h.invoiceIn(s, 'AUTHORIZED');
  expect(await h.notifications(document)).toHaveLength(2);

  expect(await scheduler().enqueueDue()).toBeGreaterThanOrEqual(1);

  // Dos avisos del mismo comprobante, un solo evento: el worker los envía juntos.
  expect(await dueEvents(document)).toBe(1);
  const event = (
    await h.db.query(
      `SELECT tenant_id::text || '|' || (dispatched_at IS NULL) || '|' || payload::text AS t FROM outbox_events
        WHERE aggregate_id = $1 AND event_type = 'WEBHOOK_DUE'`,
      [document],
    )
  ).rows[0].t as string;
  expect(event.startsWith(`${s.tenant}|true|`)).toBe(true);
  expect(event).not.toContain('ficha');
  expect(event).not.toContain('whsec_');
  // Si el mensaje se perdiera, el aviso volvería a salir al vencer este plazo (5 minutos).
  const leased = await h.db.query(
    `SELECT bool_and(next_attempt_at BETWEEN now() + interval '4 minutes' AND now() + interval '6 minutes'
            AND status = 'PENDING') AS ok FROM webhook_deliveries WHERE document_id = $1`,
    [document],
  );
  expect(leased.rows[0].ok).toBe(true);
  await scheduler().enqueueDue();
  expect(await dueEvents(document)).toBe(1);
});

it('sentFailedWaitingAndFreshlyTakenNotificationsAreLeftAlone', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const sent = await h.invoiceIn(s, 'AUTHORIZED');
  await h.webhooks.process(s.tenant, sent);
  h.receiver.on(subscribed.name, reply.status(500));
  const waiting = await h.invoiceIn(s, 'AUTHORIZED');
  await h.webhooks.process(s.tenant, waiting);
  const failed = await h.invoiceIn(s, 'AUTHORIZED');
  await h.db.query('UPDATE webhook_deliveries SET attempt_count = 99 WHERE document_id = $1', [failed]);
  await h.webhooks.process(s.tenant, failed);
  // Y uno que otro proceso acaba de reservar: su plazo de envío no ha vencido.
  h.receiver.on(subscribed.name, reply.status(200));
  const taken = await h.invoiceIn(s, 'AUTHORIZED');
  await h.db.query(
    `UPDATE webhook_deliveries SET status = 'SENDING', sending_since = now(), attempt_count = 1,
            next_attempt_at = now() + interval '2 minutes' WHERE document_id = $1`,
    [taken],
  );

  await scheduler().enqueueDue();

  expect(await dueEvents(sent)).toBe(0);
  expect(await dueEvents(waiting)).toBe(0);
  expect(await dueEvents(failed)).toBe(0);
  expect(await dueEvents(taken)).toBe(0);
  // Cuando pasa la espera del reintento, sí.
  await h.db.query(
    'UPDATE webhook_deliveries SET retry_after = now(), next_attempt_at = now() WHERE document_id = $1',
    [waiting],
  );
  await scheduler().enqueueDue();
  expect(await dueEvents(waiting)).toBe(1);
});

it('anAbandonedSendComesBackWhenItsLeaseExpires', async () => {
  await h.subscribe(s, 'document.authorized');
  const document = await h.invoiceIn(s, 'AUTHORIZED');
  // Un proceso lo reservó y murió antes de anotar el resultado.
  const updated = await h.db.query(
    `UPDATE webhook_deliveries SET status = 'SENDING', sending_since = now() - interval '3 minutes',
            attempt_count = 1, next_attempt_at = now() - interval '1 minute' WHERE document_id = $1`,
    [document],
  );
  expect(updated.rowCount).toBe(1);

  await scheduler().enqueueDue();

  expect(await dueEvents(document)).toBe(1);
  expect(await h.webhooks.process(s.tenant, document)).toBe(1);
});

it('aDueTestGoesBackToTheQueueAsATestEvent', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  const id = (
    await h.http
      .post(`/api/v1/webhooks/subscriptions/${subscribed.id}/test`)
      .set('Authorization', bearer(s.owner))
      .expect(202)
  ).body.id as string;
  await h.db.query("UPDATE webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [id]);
  await h.db.query('DELETE FROM outbox_events WHERE tenant_id = $1', [s.tenant]);

  expect(await scheduler().enqueueDue()).toBeGreaterThanOrEqual(1);

  const events = await h.db.query('SELECT event_type, aggregate_id, payload FROM outbox_events WHERE tenant_id = $1', [
    s.tenant,
  ]);
  expect(events.rows).toEqual([
    { event_type: 'WEBHOOK_TEST', aggregate_id: subscribed.id, payload: { subscriptionId: subscribed.id } },
  ]);
});
