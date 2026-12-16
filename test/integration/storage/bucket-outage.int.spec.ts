import pg from 'pg';
import { startStack, type StackHandle } from '../../support/containers.js';
import {
  bearer,
  billingScenario,
  invoiceJson,
  issueInvoice,
  processDocument,
  uploadTestCertificate,
} from '../../support/scenario.js';
import { tamperArtifact } from '../../support/stored-files.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// El bucket caído o alterado frente a la aplicación entera.
let stack: StackHandle;
let app: TestApp;
let down: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  app = await startTestApp(stack);
  // La misma base con un bucket al que no se puede llegar.
  down = await startTestApp(stack, { S3_ENDPOINT: 'http://127.0.0.1:9' });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await down?.close();
  await app?.close();
  await stack?.stop();
});

const state = async (document: string) =>
  (await db.query('SELECT state FROM fiscal_documents WHERE id = $1', [document])).rows[0].state as string;
const artifacts = async (document: string) =>
  Number((await db.query('SELECT count(*) AS n FROM document_artifacts WHERE document_id = $1', [document])).rows[0].n);

it('con el bucket caído el comprobante no avanza ni deja artefactos, y avanza cuando vuelve', async () => {
  const s = await billingScenario(app.http, db);
  await uploadTestCertificate(app.http, s.owner, s.taxpayer);
  const document = await issueInvoice(app.http, s.owner, invoiceJson(s, '1', '11.50'));
  const before = await state(document);

  await expect(processDocument(down.app, s.tenant, document)).rejects.toThrow();

  expect(await state(document)).toBe(before);
  expect(await artifacts(document)).toBe(0);
  expect(await processDocument(app.app, s.tenant, document)).toBe('SIGNED');
  expect(await artifacts(document)).toBe(2);
});

it('un artefacto alterado en el bucket no se descarga: 500 sin su contenido', async () => {
  const s = await billingScenario(app.http, db);
  await uploadTestCertificate(app.http, s.owner, s.taxpayer);
  const document = await issueInvoice(app.http, s.owner, invoiceJson(s, '1', '11.50'));
  expect(await processDocument(app.app, s.tenant, document)).toBe('SIGNED');
  const path = `/api/v1/documents/${document}/artifacts/xml-signed`;
  await app.http.get(path).set('Authorization', bearer(s.owner)).expect(200);

  await tamperArtifact(app.app, db, document, 'XML_SIGNED', Buffer.from('<alterado/>'));

  const res = await app.http.get(path).set('Authorization', bearer(s.owner)).expect(500);
  expect(res.text).not.toContain('alterado/>');
  // De otra empresa sigue siendo 404, sin tocar el bucket.
  const other = await billingScenario(app.http, db);
  await app.http.get(path).set('Authorization', bearer(other.owner)).expect(404);
});
