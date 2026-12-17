import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { DocumentArchiver } from '../../../src/delivery/document-archiver.js';
import { TickService } from '../../../src/orchestration/tick.service.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { deliveryTestEnv } from '../../support/delivery-scenario.js';
import {
  accessKeyOf,
  bearer,
  billingScenario,
  invoiceJson,
  issueInvoice,
  processDocument,
  uploadTestCertificate,
} from '../../support/scenario.js';
import { ScriptedSmtp } from '../../support/scripted-smtp.js';
import { Reply, SriStub, sriTestEnv } from '../../support/sri-stub.js';
import { received } from '../../support/sri-soap-samples.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// El tick sin worker ni RabbitMQ: reclama el outbox, avanza los comprobantes, entrega y ejecuta las tareas periódicas.
const BUDGET_MS = 45_000;
let stack: StackHandle;
let sri: SriStub;
let smtp: ScriptedSmtp;
let testApp: TestApp;
let db: pg.Client;
let tickService: TickService;

beforeAll(async () => {
  stack = await startStack();
  sri = await SriStub.start();
  smtp = await ScriptedSmtp.start();
  testApp = await startTestApp(stack, {
    ...sriTestEnv(sri),
    ...deliveryTestEnv(smtp),
    EINVOICE_WORKER_ENABLED: 'false',
    EINVOICE_TICK_SECRET: 'x'.repeat(32),
    // Vacío = sin RABBITMQ_URL: nada del tick puede depender del broker.
    RABBITMQ_URL: '',
    SRI_CONNECT_TIMEOUT: '2s',
    SRI_READ_TIMEOUT: '5s',
    SRI_AUTHORIZATION_DELAY: '0s',
    // Sin intento en segundo plano tras las peticiones: aquí los avances los hace el tick, a mano.
    EINVOICE_INLINE_BUDGET_MS: '1',
  });
  tickService = testApp.app.get(TickService, { strict: false });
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

/** Tick tras tick hasta que se cumpla la condición. */
async function tickUntil(condition: () => Promise<boolean>, timeout = 60_000): Promise<void> {
  await vi.waitFor(
    async () => {
      await tickService.tick(BUDGET_MS);
      expect(await condition()).toBe(true);
    },
    { timeout, interval: 100 },
  );
}

const attemptsOf = async (document: string, operation: string): Promise<string[]> =>
  (
    await db.query<{ outcome: string }>(
      'SELECT outcome FROM sri_attempts WHERE document_id = $1 AND operation = $2 ORDER BY started_at',
      [document, operation],
    )
  ).rows.map((row) => row.outcome);

async function invoiceWithCertificate() {
  const s = await billingScenario(testApp.http, db);
  await uploadTestCertificate(testApp.http, s.owner, s.taxpayer);
  return s;
}

it('el tick lleva una factura emitida hasta AUTHORIZED con una sola recepción', async () => {
  const s = await invoiceWithCertificate();
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));

  await tickUntil(async () => (await stateOf(document)) === 'AUTHORIZED');

  const key = await accessKeyOf(db, document);
  expect(sri.receptionCalls(key)).toBe(1);
  const ride = await testApp.http
    .get(`/api/v1/documents/${document}/artifacts/ride`)
    .set('Authorization', bearer(s.owner));
  expect(ride.status).toBe(200);
  expect(
    (await db.query('SELECT 1 FROM document_artifacts WHERE document_id = $1 AND kind = $2', [document, 'RIDE_PDF'])).rowCount,
  ).toBe(1);
}, 90_000);

it('tras un corte en la recepción el siguiente tick consulta la autorización y no reenvía', async () => {
  const s = await invoiceWithCertificate();
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));
  const key = await accessKeyOf(db, document);
  // La recepción tarda más que el plazo de lectura (5 s): la llamada queda incierta y el documento en SENDING.
  sri.onReception(key, Reply.delayed(8_000, Reply.xml(received())));

  await tickService.tick(BUDGET_MS);

  expect(await stateOf(document)).toBe('SENDING');
  expect(sri.receptionCalls(key)).toBe(1);
  expect(sri.authorizationCalls(key)).toBe(0);

  // Vence la espera de reintento: el intento ya está cerrado como incierto (no hay envío en curso), pero la consulta
  // espera el retroceso desde su último resultado (`completed_at`), así que se envejece, y el comprobante vuelve a estar vencido.
  await db.query(
    `UPDATE sri_attempts SET started_at = started_at - interval '1 hour', completed_at = completed_at - interval '1 hour'
      WHERE document_id = $1 AND operation = 'RECEPTION'`,
    [document],
  );
  await db.query('UPDATE fiscal_documents SET next_attempt_at = now() WHERE id = $1', [document]);

  // Un solo tick: consulta la autorización y no vuelve a recibir.
  await tickService.tick(BUDGET_MS);
  // Con SRI_AUTHORIZATION_DELAY=0 un solo avance hace dos consultas: la que concilia el envío incierto y el sondeo.
  expect(sri.authorizationCalls(key)).toBe(2);
  expect(sri.receptionCalls(key)).toBe(1);
  expect(await attemptsOf(document, 'RECEPTION')).toEqual(['UNCERTAIN']);

  await tickUntil(async () => (await stateOf(document)) === 'AUTHORIZED');
  expect(sri.receptionCalls(key)).toBe(1);
}, 120_000);

it('si la función muere en mitad del envío (intento abierto, plazo vencido) el tick consulta antes de reenviar', async () => {
  const s = await invoiceWithCertificate();
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));
  const key = await accessKeyOf(db, document);
  // Firmado y, como si Vercel hubiera cortado la función tras pasar a SENDING, con un intento de recepción abierto
  // (sin resultado) que empezó hace mucho más que el plazo de envío.
  expect(await processDocument(testApp.app, s.tenant, document)).toBe('SIGNED');
  await db.query("UPDATE fiscal_documents SET state = 'SENDING', next_attempt_at = now() WHERE id = $1", [document]);
  await db.query(
    `INSERT INTO sri_attempts (tenant_id, document_id, operation, environment, started_at)
     VALUES ($1, $2, 'RECEPTION', '1', now() - interval '10 minutes')`,
    [s.tenant, document],
  );

  await tickService.tick(BUDGET_MS);

  expect(sri.authorizationCalls(key)).toBe(2);
  expect(sri.receptionCalls(key)).toBe(0);
  expect(await attemptsOf(document, 'RECEPTION')).toEqual(['ABANDONED']);
  await tickUntil(async () => (await stateOf(document)) === 'AUTHORIZED');
  expect(sri.receptionCalls(key)).toBe(0);
}, 120_000);

it('dos ticks concurrentes sobre una factura recién emitida hacen una sola recepción', async () => {
  const s = await invoiceWithCertificate();
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));

  await Promise.all([tickService.tick(BUDGET_MS), tickService.tick(BUDGET_MS)]);
  await tickUntil(async () => (await stateOf(document)) === 'AUTHORIZED');

  expect(sri.receptionCalls(await accessKeyOf(db, document))).toBe(1);
}, 90_000);

it('una entrega por correo pendiente se envía con un tick', async () => {
  const s = await invoiceWithCertificate();
  const email = `c-${randomUUID()}@cliente.test`;
  await db.query('UPDATE customers SET email = $1 WHERE id = $2', [email, s.customer]);
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));

  await tickUntil(async () => smtp.raw(email).length === 1);

  expect(
    (await db.query('SELECT status FROM deliveries WHERE document_id = $1', [document])).rows,
  ).toEqual([{ status: 'SENT' }]);
}, 90_000);

it('si la función se corta justo después de archivar, el siguiente tick entrega el correo', async () => {
  const s = await invoiceWithCertificate();
  const email = `c-${randomUUID()}@cliente.test`;
  await db.query('UPDATE customers SET email = $1 WHERE id = $2', [email, s.customer]);
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));
  // El archivado se confirma y, antes de que nadie haga nada más con el comprobante, la función muere.
  const archiver = testApp.app.get(DocumentArchiver, { strict: false });
  const original = archiver.archive.bind(archiver);
  let cut = 0;
  const archive = vi.spyOn(archiver, 'archive').mockImplementation(async (...args) => {
    const done = await original(...args);
    if (args[1] !== document) return done;
    cut++;
    throw new Error('la función se cortó');
  });
  try {
    await tickUntil(async () => cut === 1);
  } finally {
    archive.mockRestore();
  }
  expect(
    (
      await db.query(
        `SELECT d.next_attempt_at, EXISTS (SELECT 1 FROM document_artifacts a
                  WHERE a.document_id = d.id AND a.kind = 'RIDE_PDF') AS archived
           FROM fiscal_documents d WHERE d.id = $1`,
        [document],
      )
    ).rows,
  ).toEqual([{ next_attempt_at: null, archived: true }]);
  expect(smtp.raw(email)).toHaveLength(0);

  await tickService.tick(BUDGET_MS);

  expect(smtp.raw(email)).toHaveLength(1);
  expect((await db.query('SELECT status FROM deliveries WHERE document_id = $1', [document])).rows).toEqual([
    { status: 'SENT' },
  ]);
}, 90_000);

it('dos ticks concurrentes ejecutan cada tarea periódica una sola vez', async () => {
  await db.query('DELETE FROM scheduled_task_runs');

  const [first, second] = await Promise.all([tickService.tick(BUDGET_MS), tickService.tick(BUDGET_MS)]);

  const all = [...first.tasks, ...second.tasks];
  expect(new Set(all).size).toBe(all.length);
  expect([...all].sort()).toEqual(
    ['artifact-integrity', 'auth-purge', 'file-relocation', 'orphan-objects', 'webhook-purge'],
  );
  expect(first.elapsedMs).toBeGreaterThanOrEqual(0);
}, 90_000);
