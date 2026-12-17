import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { BackgroundWork } from '../../../src/orchestration/background-work.js';
import { TickService } from '../../../src/orchestration/tick.service.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { deliveryTestEnv } from '../../support/delivery-scenario.js';
import {
  accessKeyOf,
  bearer,
  billingScenario,
  invoiceJson,
  invoiceRequest,
  uploadTestCertificate,
} from '../../support/scenario.js';
import { ScriptedSmtp } from '../../support/scripted-smtp.js';
import { Reply, SriStub, sriTestEnv } from '../../support/sri-stub.js';
import { received } from '../../support/sri-soap-samples.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';
import { WebhookReceiverStub } from '../../support/webhook-receiver-stub.js';
import { WEBHOOK_TEST_ENV } from '../../support/webhook-scenario.js';

// El trabajo en segundo plano tras la petición, en modo tick y SIN ningún tick en marcha (salvo la prueba que los mezcla):
// la factura llega a AUTHORIZED por sí sola, también con la espera de 1 s tras RECIBIDA.
let stack: StackHandle;
let sri: SriStub;
let smtp: ScriptedSmtp;
let testApp: TestApp;
let db: pg.Client;
let receiver: WebhookReceiverStub;

beforeAll(async () => {
  stack = await startStack();
  sri = await SriStub.start();
  smtp = await ScriptedSmtp.start();
  receiver = await WebhookReceiverStub.start();
  testApp = await startTestApp(stack, {
    ...sriTestEnv(sri),
    ...deliveryTestEnv(smtp),
    ...WEBHOOK_TEST_ENV,
    EINVOICE_WORKER_ENABLED: 'false',
    EINVOICE_TICK_SECRET: 'x'.repeat(32),
    RABBITMQ_URL: '',
    SRI_CONNECT_TIMEOUT: '2s',
    SRI_READ_TIMEOUT: '5s',
    SRI_AUTHORIZATION_DELAY: '1s',
  });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await smtp?.close();
  await receiver?.close();
  await sri?.close();
  await stack?.stop();
});

const stateOf = async (document: string): Promise<string> =>
  (await db.query<{ state: string }>('SELECT state FROM fiscal_documents WHERE id = $1', [document])).rows[0]!.state;

async function invoiceScenario(customerEmail: string | null = null) {
  const s = await billingScenario(testApp.http, db);
  await uploadTestCertificate(testApp.http, s.owner, s.taxpayer);
  await db.query('UPDATE customers SET email = $1 WHERE id = $2', [customerEmail, s.customer]);
  return s;
}

it('una factura emitida llega a AUTHORIZED sin ningún tick y la respuesta del POST es la de siempre', async () => {
  const s = await invoiceScenario();
  const res = await invoiceRequest(testApp.http, s.owner, invoiceJson(s, '2', '23.00'), randomUUID());

  // Idéntica a la de invoice-api: 202, las mismas claves y el estado confirmado al responder.
  expect(res.status).toBe(202);
  expect(Object.keys(res.body as object)).toEqual(['id', 'state', 'statusUrl']);
  const id = (res.body as { id: string }).id;
  expect(res.body).toEqual({ id, state: 'RESERVED', statusUrl: `/api/v1/documents/${id}` });

  await vi.waitFor(async () => expect(await stateOf(id)).toBe('AUTHORIZED'), { timeout: 60_000, interval: 200 });
  const key = await accessKeyOf(db, id);
  expect(sri.receptionCalls(key)).toBe(1);
}, 90_000);

it('el trabajo en segundo plano y un tick a la vez sobre la misma factura: una sola recepción', async () => {
  const tickService = testApp.app.get(TickService, { strict: false });
  const background = testApp.app.get(BackgroundWork, { strict: false });
  const s = await invoiceScenario();
  // Se emite sin que el POST arranque el segundo plano: este lo lanza la prueba, a mano, y se ve en qué punto está.
  const after = vi.spyOn(BackgroundWork.prototype, 'after').mockImplementation(() => undefined);
  const response = await invoiceRequest(testApp.http, s.owner, invoiceJson(s, '2', '23.00'), randomUUID());
  after.mockRestore();
  const id = (response.body as { id: string }).id;
  const key = await accessKeyOf(db, id);
  // La recepción tarda, pero menos que el plazo de lectura (5 s): el intento queda abierto en SENDING un buen rato.
  sri.onReception(key, Reply.delayed(3_000, Reply.xml(received())));

  let finished = false;
  const running = background.advanceNow(s.tenant, id).then(() => void (finished = true));
  await vi.waitFor(
    async () => {
      expect(sri.receptionCalls(key)).toBe(1);
      expect(await stateOf(id)).toBe('SENDING');
    },
    { timeout: 30_000, interval: 50 },
  );
  // Hay una recepción en vuelo: el tick entra ahora, con el comprobante vencido, y no puede reenviar.
  expect(finished).toBe(false);
  await db.query('UPDATE fiscal_documents SET next_attempt_at = now() WHERE id = $1', [id]);
  await tickService.tick(45_000);
  expect(sri.receptionCalls(key)).toBe(1);

  await running;
  await vi.waitFor(async () => expect(await stateOf(id)).toBe('AUTHORIZED'), { timeout: 60_000, interval: 200 });
  expect(sri.receptionCalls(key)).toBe(1);
}, 120_000);

it('una entrega pedida por POST /documents/{id}/deliveries se envía sin tick', async () => {
  const customerEmail = `c-${randomUUID()}@cliente.test`;
  const s = await invoiceScenario(customerEmail);
  const response = await invoiceRequest(testApp.http, s.owner, invoiceJson(s, '2', '23.00'), randomUUID());
  const id = (response.body as { id: string }).id;
  await vi.waitFor(async () => expect(await stateOf(id)).toBe('AUTHORIZED'), { timeout: 60_000, interval: 200 });
  // La automática al cliente también sale sola.
  await vi.waitFor(async () => expect(smtp.raw(customerEmail)).toHaveLength(1), { timeout: 60_000, interval: 200 });

  const other = `otro-${randomUUID()}@cliente.test`;
  const res = await testApp.http
    .post(`/api/v1/documents/${id}/deliveries`)
    .set('Authorization', bearer(s.owner))
    .send({ email: other });
  expect(res.status).toBe(202);
  await vi.waitFor(async () => expect(smtp.raw(other)).toHaveLength(1), { timeout: 60_000, interval: 200 });
}, 120_000);

async function subscribe(s: { owner: string }, name: string): Promise<string> {
  const res = await testApp.http
    .post('/api/v1/webhooks/subscriptions')
    .set('Authorization', bearer(s.owner))
    .send({ url: receiver.url(name), eventTypes: ['document.authorized'] });
  if (res.status !== 201) throw new Error(`Se esperaba 201 y llegó ${res.status}: ${res.text}`);
  return (res.body as { id: string }).id;
}

/** Pide un aviso de prueba sin que el POST arranque el segundo plano: queda vencido en webhook_deliveries. */
async function requestTestQuietly(s: { owner: string }, subscription: string): Promise<void> {
  const after = vi.spyOn(BackgroundWork.prototype, 'after').mockImplementation(() => undefined);
  try {
    await testApp.http
      .post(`/api/v1/webhooks/subscriptions/${subscription}/test`)
      .set('Authorization', bearer(s.owner))
      .expect(202);
  } finally {
    after.mockRestore();
  }
}

it('el aviso de prueba pedido por POST en modo tick se entrega sin tick', async () => {
  const s = await invoiceScenario();
  const name = `r-${randomUUID()}`;
  const subscription = await subscribe(s, name);
  await testApp.http
    .post(`/api/v1/webhooks/subscriptions/${subscription}/test`)
    .set('Authorization', bearer(s.owner))
    .expect(202);
  await vi.waitFor(() => expect(receiver.received(name)).toHaveLength(1), { timeout: 30_000, interval: 100 });
}, 60_000);

it('el trabajo en segundo plano no reclama avisos vencidos de otra empresa ni de otra suscripción', async () => {
  const background = testApp.app.get(BackgroundWork, { strict: false });
  const mine = await invoiceScenario();
  const other = await invoiceScenario();
  const nameMine = `r-${randomUUID()}`;
  const nameSibling = `r-${randomUUID()}`;
  const nameOther = `r-${randomUUID()}`;
  const mineSubscription = await subscribe(mine, nameMine);
  const siblingSubscription = await subscribe(mine, nameSibling);
  const otherSubscription = await subscribe(other, nameOther);
  await requestTestQuietly(mine, siblingSubscription);
  await requestTestQuietly(other, otherSubscription);

  // Un avance de otra suscripción (de la misma empresa y de otra) no toca los avisos ajenos.
  await background.advanceNow(mine.tenant, mineSubscription);
  const claimed = await db.query(
    "SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = ANY($1::uuid[]) AND event_type = 'WEBHOOK_TEST'",
    [[siblingSubscription, otherSubscription]],
  );
  expect((claimed.rows[0] as { n: number }).n).toBe(0);
  const untouched = await db.query(
    "SELECT count(*)::int AS n FROM webhook_deliveries WHERE subscription_id = ANY($1::uuid[]) AND status = 'PENDING' AND next_attempt_at <= now()",
    [[siblingSubscription, otherSubscription]],
  );
  expect((untouched.rows[0] as { n: number }).n).toBe(2);
  expect(receiver.received(nameSibling)).toHaveLength(0);
  expect(receiver.received(nameOther)).toHaveLength(0);

  // El suyo sí sale.
  await background.advanceNow(other.tenant, otherSubscription);
  expect(receiver.received(nameOther)).toHaveLength(1);
  expect(receiver.received(nameSibling)).toHaveLength(0);
}, 90_000);

it('el trabajo en segundo plano de una empresa no avanza ni encola nada de un agregado de otra', async () => {
  const background = testApp.app.get(BackgroundWork, { strict: false });
  const mine = await invoiceScenario();
  const other = await invoiceScenario();
  const name = `r-${randomUUID()}`;
  const subscription = await subscribe(other, name);
  await requestTestQuietly(other, subscription);
  const after = vi.spyOn(BackgroundWork.prototype, 'after').mockImplementation(() => undefined);
  const response = await invoiceRequest(testApp.http, other.owner, invoiceJson(other, '2', '23.00'), randomUUID());
  after.mockRestore();
  const document = (response.body as { id: string }).id;
  const key = await accessKeyOf(db, document);
  const snapshot = async () => ({
    document: (await db.query('SELECT state, next_attempt_at FROM fiscal_documents WHERE id = $1', [document])).rows,
    webhooks: (
      await db.query('SELECT status, attempt_count, next_attempt_at FROM webhook_deliveries WHERE subscription_id = $1', [
        subscription,
      ])
    ).rows,
    outbox: (
      await db.query(
        'SELECT aggregate_id, event_type, dispatched_at FROM outbox_events WHERE aggregate_id = ANY($1::uuid[]) ORDER BY id',
        [[document, subscription]],
      )
    ).rows,
  });
  const before = await snapshot();
  expect(before.outbox).toEqual([{ aggregate_id: document, event_type: 'DOCUMENT_RESERVED', dispatched_at: null }]);

  await background.advanceNow(mine.tenant, document);
  await background.advanceNow(mine.tenant, subscription);

  expect(await snapshot()).toEqual(before);
  expect(sri.receptionCalls(key) + sri.authorizationCalls(key)).toBe(0);
  expect(receiver.received(name)).toHaveLength(0);

  // Con su propia empresa sí avanza: el agregado estaba pendiente de verdad.
  await background.advanceNow(other.tenant, document);
  expect(sri.receptionCalls(key)).toBe(1);
}, 90_000);
