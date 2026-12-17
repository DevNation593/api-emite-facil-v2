import { randomUUID } from 'node:crypto';
import pg from 'pg';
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

// El trabajo en segundo plano tras la petición, en modo tick y SIN ningún tick en marcha (salvo la prueba que los mezcla):
// la factura llega a AUTHORIZED por sí sola, también con la espera de 1 s tras RECIBIDA.
let stack: StackHandle;
let sri: SriStub;
let smtp: ScriptedSmtp;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  sri = await SriStub.start();
  smtp = await ScriptedSmtp.start();
  testApp = await startTestApp(stack, {
    ...sriTestEnv(sri),
    ...deliveryTestEnv(smtp),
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

it('el tick y el trabajo en segundo plano a la vez sobre la misma factura: una sola recepción', async () => {
  const tickService = testApp.app.get(TickService, { strict: false });
  const s = await invoiceScenario();
  const body = invoiceJson(s, '2', '23.00');
  const key = randomUUID();
  // La recepción tarda: el tick llega mientras el intento en segundo plano sigue dentro de ella.
  const response = await invoiceRequest(testApp.http, s.owner, body, key);
  const id = (response.body as { id: string }).id;
  const access = await accessKeyOf(db, id);
  const ticking = (async () => {
    for (let i = 0; i < 8; i++) {
      await tickService.tick(45_000);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  })();
  await ticking;
  await vi.waitFor(async () => expect(await stateOf(id)).toBe('AUTHORIZED'), { timeout: 60_000, interval: 200 });
  expect(sri.receptionCalls(access)).toBe(1);
}, 120_000);

it('con la recepción lenta, el intento en segundo plano y un tick simultáneos siguen enviando una sola vez', async () => {
  const tickService = testApp.app.get(TickService, { strict: false });
  const s = await invoiceScenario();
  // La clave de acceso solo se conoce tras emitir: se deja la respuesta lenta para todo lo que llegue después.
  const response = await invoiceRequest(testApp.http, s.owner, invoiceJson(s, '2', '23.00'), randomUUID());
  const id = (response.body as { id: string }).id;
  const key = await accessKeyOf(db, id);
  sri.onReception(key, Reply.delayed(1_500, Reply.xml(received())));
  await Promise.all([tickService.tick(45_000), tickService.tick(45_000)]);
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
