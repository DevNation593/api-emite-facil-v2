import { bearer, type BillingScenario } from '../../support/scenario.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import { eventType, WebhookHarness } from '../../support/webhook-scenario.js';

// Con el worker encendido, de punta a punta: el aviso sale solo, por el outbox, RabbitMQ y WebhookWorker. Un aviso que
// falla vuelve con el mismo identificador.
let h: WebhookHarness;
let s: BillingScenario;

beforeAll(async () => {
  h = await WebhookHarness.start({ EINVOICE_WORKER_ENABLED: 'true', EINVOICE_WORKER_POLL_INTERVAL_MS: '200' });
}, 300_000);
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  s = await h.scenario();
});

const arrived = (name: string, count: number) =>
  vi.waitFor(
    () => {
      const received = h.receiver.received(name);
      if (received.length < count) throw new Error(`han llegado ${received.length} de ${count}`);
      return received;
    },
    { timeout: 30_000, interval: 200 },
  );

it('un aviso de prueba pedido por la API llega sin que nadie lo procese a mano', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');

  const id = (
    await h.http
      .post(`/api/v1/webhooks/subscriptions/${subscribed.id}/test`)
      .set('Authorization', bearer(s.owner))
      .expect(202)
  ).body.id as string;

  const [request] = await arrived(subscribed.name, 1);
  expect(eventType(request!)).toBe('webhook.test');
  await vi.waitFor(
    async () => {
      const row = (await h.db.query('SELECT status FROM webhook_deliveries WHERE id = $1', [id])).rows[0];
      if (row.status !== 'SENT') throw new Error(row.status as string);
    },
    { timeout: 10_000, interval: 200 },
  );
});

it('un aviso que falla se reintenta solo con el mismo webhook-id', async () => {
  const subscribed = await h.subscribe(s, 'document.authorized');
  h.receiver.on(subscribed.name, reply.status(503), reply.status(200));
  const document = await h.invoiceIn(s, 'AUTHORIZED');

  await arrived(subscribed.name, 1);
  // Sin esperar el minuto del primer reintento.
  await vi.waitFor(
    async () => {
      const row = await h.notification(document, 'document.authorized');
      if (row.status !== 'PENDING' || row.attempt_count !== 1) throw new Error(row.status);
    },
    { timeout: 10_000, interval: 200 },
  );
  await h.makeDue(document);

  const received = await arrived(subscribed.name, 2);
  expect(received[1]!.headers['webhook-id']).toBe(received[0]!.headers['webhook-id']);
  await vi.waitFor(
    async () => {
      const row = await h.notification(document, 'document.authorized');
      if (row.status !== 'SENT') throw new Error(row.status);
    },
    { timeout: 10_000, interval: 200 },
  );
}, 60_000);
