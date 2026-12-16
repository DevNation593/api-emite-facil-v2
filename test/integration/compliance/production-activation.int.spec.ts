import pg from 'pg';
import { DocumentPipeline } from '../../../src/orchestration/document-pipeline.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import {
  bearer,
  billingScenario,
  type BillingScenario,
  invoiceJson,
  issueInvoice,
  memberToken,
  newOwner,
  randomRuc,
  taxpayerJson,
  uploadTestCertificate,
} from '../../support/scenario.js';
import { SriStub, sriTestEnv } from '../../support/sri-stub.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de compliance/ProductionActivationIT.java: un emisor solo llega a producción con evidencia (certificado
// vigente y un comprobante autorizado en pruebas) y la declaración de su propietario. Aquí la transmisión a producción
// está abierta en la plataforma, que es justo cuando la puerta por emisor importa.
const DECLARED = { sriProductionAuthorized: true };
let stack: StackHandle;
let sri: SriStub;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  sri = await SriStub.start();
  testApp = await startTestApp(stack, {
    ...sriTestEnv(sri),
    SRI_ENABLED_ENVIRONMENTS: '1,2',
    EINVOICE_PROVIDER_RUC: '1790099999001',
  });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await sri?.close();
  await stack?.stop();
});

const http = () => testApp.http;
const one = async (query: string, params: unknown[]) =>
  (await db.query(query, params)).rows[0] as Record<string, unknown>;
const state = async (document: string) =>
  (await one('SELECT state FROM fiscal_documents WHERE id = $1', [document])).state as string;
const key = async (document: string) =>
  (await one('SELECT access_key FROM fiscal_documents WHERE id = $1', [document])).access_key as string;
const environment = async (taxpayer: string) =>
  (await one('SELECT default_environment FROM taxpayers WHERE id = $1', [taxpayer])).default_environment as string;
const activationEvents = async (taxpayer: string) =>
  Number(
    (
      await one(
        "SELECT count(*) AS n FROM audit_events WHERE action = 'TAXPAYER_PRODUCTION_ENABLED' AND entity_id = $1",
        [taxpayer],
      )
    ).n,
  );

/** Lleva el comprobante tan lejos como llegue por sí solo. */
async function process(s: BillingScenario, document: string): Promise<string> {
  const pipeline = testApp.app.get(DocumentPipeline);
  let current = await state(document);
  for (let step = 0; step < 10; step++) {
    const next = await pipeline.advance(s.tenant, document);
    if (next === current) break;
    current = next;
  }
  return state(document);
}

/** Emisor con certificado vigente y una factura autorizada en el ambiente de pruebas. */
async function certified(): Promise<BillingScenario> {
  const s = await billingScenario(http(), db);
  await uploadTestCertificate(http(), s.owner, s.taxpayer);
  const document = await issueInvoice(http(), s.owner, invoiceJson(s, '2', '23.00'));
  expect(await process(s, document)).toBe('AUTHORIZED');
  return s;
}

const readiness = (token: string, taxpayer: string) =>
  http().get(`/api/v1/taxpayers/${taxpayer}/production-readiness`).set('Authorization', bearer(token));
const activate = (token: string, taxpayer: string, body: object) =>
  http().post(`/api/v1/taxpayers/${taxpayer}/production-activation`).set('Authorization', bearer(token)).send(body);
const fields = (body: { errors: Array<{ field: string }> }) => body.errors.map((e) => e.field).sort();

it('aTaxpayerCannotBeCreatedDirectlyInProduction', async () => {
  const { token } = await newOwner(http());
  const res = await http()
    .post('/api/v1/taxpayers')
    .set('Authorization', bearer(token))
    .send({ ...taxpayerJson(randomRuc()), defaultEnvironment: '2' })
    .expect(422);
  expect(res.body.errorCode).toBe('PRODUCTION_NOT_ENABLED');
});

it('aNewTaxpayerIsMissingEverything', async () => {
  const s = await billingScenario(http(), db);

  const res = await readiness(s.owner, s.taxpayer).expect(200);
  expect(res.body).toEqual({
    certificateValidUntil: null,
    authorizedTestDocuments: 0,
    transmissionOpen: true,
    activatedAt: null,
    missing: ['CERTIFICATE', 'TEST_AUTHORIZATION'],
  });

  const refused = await activate(s.owner, s.taxpayer, DECLARED).expect(422);
  expect(refused.body.errorCode).toBe('PRODUCTION_REQUIREMENTS_NOT_MET');
  expect(fields(refused.body)).toEqual(['certificate', 'testAuthorization']);
  expect(await environment(s.taxpayer)).toBe('1');
});

it('theOwnerMustDeclareThatTheSriEnabledProduction', async () => {
  const s = await certified();
  const ready = (await readiness(s.owner, s.taxpayer).expect(200)).body;
  expect(ready.missing).toEqual([]);
  expect(ready.certificateValidUntil).toEqual(expect.any(String));
  expect(ready.authorizedTestDocuments).toBe(1);

  for (const body of [{}, { sriProductionAuthorized: false }]) {
    const res = await activate(s.owner, s.taxpayer, body).expect(422);
    expect(res.body.errorCode).toBe('PRODUCTION_REQUIREMENTS_NOT_MET');
    expect(fields(res.body)).toEqual(['sriProductionAuthorized']);
  }
  expect(await environment(s.taxpayer)).toBe('1');
});

it('withEvidenceAndDeclarationTheTaxpayerMovesToProduction', async () => {
  const s = await certified();

  const res = await activate(s.owner, s.taxpayer, DECLARED).expect(200);
  expect(res.body.activatedAt).toEqual(expect.any(String));
  expect(res.body.missing).toEqual([]);

  expect(await environment(s.taxpayer)).toBe('2');
  expect(await activationEvents(s.taxpayer)).toBe(1);
  const taxpayer = (
    await http().get(`/api/v1/taxpayers/${s.taxpayer}`).set('Authorization', bearer(s.owner)).expect(200)
  ).body;
  expect(taxpayer.defaultEnvironment).toBe('2');
  expect(taxpayer.productionEnabledAt).toEqual(expect.any(String));

  // Las facturas siguientes son de producción, con su propia numeración.
  const next = await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
  expect((await one('SELECT environment FROM fiscal_documents WHERE id = $1', [next])).environment).toBe('2');
  expect((await key(next)).charAt(23)).toBe('2');

  // Activar otra vez no cambia nada ni deja un segundo evento.
  await activate(s.owner, s.taxpayer, DECLARED).expect(200);
  expect(await activationEvents(s.taxpayer)).toBe(1);
});

it('onlyTheOwnerOfThatCompanyCanActivate', async () => {
  const s = await certified();

  const admin = await activate(await memberToken(http(), db, s.tenant, 'ADMIN'), s.taxpayer, DECLARED).expect(403);
  expect(admin.body.errorCode).toBe('ROLE_FORBIDDEN');

  const { token: stranger } = await newOwner(http());
  await activate(stranger, s.taxpayer, DECLARED).expect(404);
  await readiness(stranger, s.taxpayer).expect(404);

  expect(await environment(s.taxpayer)).toBe('1');
  expect(await activationEvents(s.taxpayer)).toBe(0);
});

it('anExpiredCertificateDoesNotCount', async () => {
  const s = await certified();
  await db.query("UPDATE certificates SET valid_to = now() - interval '1 day' WHERE taxpayer_id = $1", [s.taxpayer]);

  const ready = (await readiness(s.owner, s.taxpayer).expect(200)).body;
  expect(ready.missing).toEqual(['CERTIFICATE']);
  expect(ready.certificateValidUntil).toBeNull();
  const res = await activate(s.owner, s.taxpayer, DECLARED).expect(422);
  expect(fields(res.body)).toEqual(['certificate']);
});

it('aDocumentThatNeverLeftTheTestEnvironmentAuthorizedDoesNotCount', async () => {
  const s = await billingScenario(http(), db);
  await uploadTestCertificate(http(), s.owner, s.taxpayer);
  // Firmada, pero el SRI no la ha autorizado.
  await issueInvoice(http(), s.owner, invoiceJson(s, '2', '23.00'));

  expect((await readiness(s.owner, s.taxpayer).expect(200)).body.missing).toEqual(['TEST_AUTHORIZATION']);
});

it('theDatabaseRefusesProductionWithoutActivation', async () => {
  const s = await billingScenario(http(), db);

  await expect(db.query("UPDATE taxpayers SET default_environment = '2' WHERE id = $1", [s.taxpayer])).rejects.toThrow(
    /taxpayers_production_needs_activation/,
  );
});

it('aProductionDocumentOfANonActivatedTaxpayerIsNotTransmitted', async () => {
  const s = await certified();
  await activate(s.owner, s.taxpayer, DECLARED).expect(200);
  const document = await issueInvoice(http(), s.owner, invoiceJson(s, '1', '11.50'));
  // La activación desaparece (un respaldo antiguo, una corrección manual): el comprobante de producción ya existe, pero
  // su emisor no está habilitado.
  await db.query(
    `UPDATE taxpayers SET default_environment = '1', production_enabled_at = NULL, production_enabled_by = NULL
      WHERE id = $1`,
    [s.taxpayer],
  );

  expect(await process(s, document)).toBe('SIGNED');
  expect(sri.receptionCalls(await key(document))).toBe(0);

  // Con el emisor habilitado de nuevo, el mismo comprobante sí sale: era esa puerta la que lo detenía.
  await activate(s.owner, s.taxpayer, DECLARED).expect(200);
  await process(s, document);
  expect(sri.receptionCalls(await key(document))).toBe(1);
});

it('dos activaciones a la vez dejan un solo evento', async () => {
  const s = await certified();

  const both = await Promise.all([activate(s.owner, s.taxpayer, DECLARED), activate(s.owner, s.taxpayer, DECLARED)]);

  expect(both.map((res) => res.status)).toEqual([200, 200]);
  expect(both[0]!.body.activatedAt).toBe(both[1]!.body.activatedAt);
  expect(await activationEvents(s.taxpayer)).toBe(1);
});

it('las fechas salen como las escribe Jackson: sin ceros de más y con microsegundos', async () => {
  const s = await certified();
  await activate(s.owner, s.taxpayer, DECLARED).expect(200);
  const at = async (instant: string) => {
    await db.query('UPDATE taxpayers SET production_enabled_at = $1 WHERE id = $2', [instant, s.taxpayer]);
    await db.query('UPDATE certificates SET valid_to = $1 WHERE taxpayer_id = $2', [
      '2099-01-02 03:04:05.5+00',
      s.taxpayer,
    ]);
    const taxpayer = (
      await http().get(`/api/v1/taxpayers/${s.taxpayer}`).set('Authorization', bearer(s.owner)).expect(200)
    ).body;
    const ready = (await readiness(s.owner, s.taxpayer).expect(200)).body;
    expect(ready.certificateValidUntil).toBe('2099-01-02T03:04:05.500Z');
    expect(ready.activatedAt).toBe(taxpayer.productionEnabledAt);
    return taxpayer.productionEnabledAt as string;
  };

  expect(await at('2026-01-02 03:04:05.123456+00')).toBe('2026-01-02T03:04:05.123456Z');
  expect(await at('2026-01-02 03:04:05.12+00')).toBe('2026-01-02T03:04:05.120Z');
  expect(await at('2026-01-02 03:04:05+00')).toBe('2026-01-02T03:04:05Z');
});
