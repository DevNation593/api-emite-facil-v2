import { Logger } from '@nestjs/common';
import pg from 'pg';
import type { Registry } from 'prom-client';
import { METRICS_REGISTRY } from '../../../src/observability/metrics.js';
import { DocumentPipeline } from '../../../src/orchestration/document-pipeline.js';
import { WorkerSchedule } from '../../../src/orchestration/worker-schedule.js';
import { ArtifactIntegrityVerifier } from '../../../src/storage/artifact-integrity-verifier.js';
import type { ArtifactKind } from '../../../src/storage/artifact-kind.js';
import { artifactKey } from '../../../src/storage/object-keys.js';
import { sha256Hex } from '../../../src/storage/stored-file.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { billingScenario, invoiceJson, issueInvoice, uploadTestCertificate } from '../../support/scenario.js';
import { SriStub, sriTestEnv } from '../../support/sri-stub.js';
import { objectsOf } from '../../support/stored-files.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// El verificador recalcula la huella de cada artefacto guardado (en el bucket, o en la base si es de antes del
// bucket) y señala el que ya no coincide o falta.

/** Más que todos los artefactos que las demás pruebas hayan dejado en la base. */
const EVERYTHING = 1_000_000;
let stack: StackHandle;
let sri: SriStub;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  sri = await SriStub.start();
  testApp = await startTestApp(stack, sriTestEnv(sri));
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await sri?.close();
  await stack?.stop();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const verifier = () => testApp.app.get(ArtifactIntegrityVerifier);
const gauge = async (name: string) => {
  const metric = await testApp.app.get<symbol, Registry>(METRICS_REGISTRY).getSingleMetric(name)!.get();
  return metric.values[0]!.value;
};
/** Lo que mide einvoice_artifacts_corrupt: artefactos cuya última verificación falló. */
const corrupt = async () =>
  Number((await db.query('SELECT count(*) AS n FROM artifact_integrity WHERE NOT ok')).rows[0].n);

async function archivedDocumentArtifacts(): Promise<string[]> {
  const s = await billingScenario(testApp.http, db);
  await uploadTestCertificate(testApp.http, s.owner, s.taxpayer);
  const document = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));
  let state = '';
  for (let step = 0; step < 10 && state !== 'AUTHORIZED'; step++) {
    state = await testApp.app.get(DocumentPipeline).advance(s.tenant, document);
  }
  expect(state).toBe('AUTHORIZED');
  const ids = (
    await db.query<{ id: string }>('SELECT id FROM document_artifacts WHERE document_id = $1 ORDER BY kind', [document])
  ).rows.map((row) => row.id);
  expect(ids.length).toBeGreaterThanOrEqual(3);
  return ids;
}

async function verdict(artifact: string): Promise<boolean | null> {
  const rows = (await db.query('SELECT ok FROM artifact_integrity WHERE artifact_id = $1', [artifact])).rows;
  return rows.length === 0 ? null : (rows[0].ok as boolean);
}

/** La clave del artefacto en el bucket. */
async function objectKey(artifact: string): Promise<string> {
  const row = (
    await db.query<{ tenant_id: string; document_id: string; kind: ArtifactKind; sha256: string }>(
      'SELECT tenant_id, document_id, kind, sha256 FROM document_artifacts WHERE id = $1',
      [artifact],
    )
  ).rows[0]!;
  return artifactKey(row.tenant_id, row.document_id, row.kind, row.sha256);
}

it('intactArtifactsAreMarkedAsVerified', async () => {
  const artifacts = await archivedDocumentArtifacts();
  for (const id of artifacts) expect(await verdict(id)).toBeNull();

  const result = await verifier().verifyNext(EVERYTHING);

  expect(result.checked).toBeGreaterThanOrEqual(artifacts.length);
  for (const id of artifacts) expect(await verdict(id)).toBe(true);
});

it('anAlteredArtifactIsReportedWithoutItsContent', async () => {
  const artifacts = await archivedDocumentArtifacts();
  const altered = artifacts[0]!;
  await verifier().verifyNext(EVERYTHING);
  const before = await corrupt();
  const logged: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
  }

  // Alguien con acceso al bucket añade un byte al objeto.
  const key = await objectKey(altered);
  const original = (await objectsOf(testApp.app).get(key))!;
  await objectsOf(testApp.app).put(key, Buffer.concat([original, Buffer.from(' ')]));
  try {
    const result = await verifier().verifyNext(EVERYTHING);

    expect(result.corrupt).toBeGreaterThanOrEqual(1);
    expect(await verdict(altered)).toBe(false);
    for (const id of artifacts.slice(1)) expect(await verdict(id)).toBe(true);
    expect(await corrupt()).toBe(before + 1);
    // El aviso nombra el artefacto, no lo copia.
    const all = logged.join('\n');
    expect(all).toContain(altered);
    expect(all).not.toContain('<factura');
  } finally {
    await objectsOf(testApp.app).put(key, original);
  }

  // Corregido el contenido, la siguiente pasada lo da por bueno.
  await verifier().verifyNext(EVERYTHING);
  expect(await verdict(altered)).toBe(true);
  expect(await corrupt()).toBe(before);
});

it('aMissingObjectIsReportedAndAnOldRowIsCheckedAgainstItsOwnContent', async () => {
  const artifacts = await archivedDocumentArtifacts();
  const missing = artifacts[0]!;
  const key = await objectKey(missing);
  const original = (await objectsOf(testApp.app).get(key))!;
  await objectsOf(testApp.app).delete(key);
  // Artefactos de antes del bucket, con el contenido en la base: se verifican contra ese contenido.
  const s = await billingScenario(testApp.http, db);
  const legacyDocument = await issueInvoice(testApp.http, s.owner, invoiceJson(s, '2', '23.00'));
  const good = Buffer.from('<bueno/>');
  const legacy = (
    await db.query<{ id: string }>(
      `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content)
       VALUES ($1, $2, 'XML_UNSIGNED', $3, $4), ($1, $2, 'XML_SIGNED', $3, $5) RETURNING id`,
      [s.tenant, legacyDocument, sha256Hex(good), good, Buffer.from('<malo/>')],
    )
  ).rows.map((row) => row.id);
  try {
    await verifier().verifyNext(EVERYTHING);

    expect(await verdict(missing)).toBe(false);
    expect(await verdict(legacy[0]!)).toBe(true);
    expect(await verdict(legacy[1]!)).toBe(false);
  } finally {
    await objectsOf(testApp.app).put(key, original);
  }
  await verifier().verifyNext(EVERYTHING);
  expect(await verdict(missing)).toBe(true);
});

it('whatIsStillWaitingForItsFirstVerificationIsMeasured', async () => {
  await verifier().verifyNext(EVERYTHING);
  expect(await gauge('einvoice_artifacts_unverified')).toBe(0);
  const fresh = await archivedDocumentArtifacts();

  // Una pasada que no alcanza a todo deja a la vista cuánto queda y desde cuándo espera.
  await verifier().verifyNext(1);

  expect(await gauge('einvoice_artifacts_unverified')).toBe(fresh.length - 1);
  expect(await gauge('einvoice_artifacts_unverified_oldest_seconds')).toBeGreaterThan(0);

  await verifier().verifyNext(EVERYTHING);
  expect(await gauge('einvoice_artifacts_unverified')).toBe(0);
  expect(await gauge('einvoice_artifacts_unverified_oldest_seconds')).toBe(0);
});

it('eachPassStartsWithWhatWasVerifiedLongestAgo', async () => {
  const older = await archivedDocumentArtifacts();
  await verifier().verifyNext(EVERYTHING);
  const fresh = await archivedDocumentArtifacts();

  // Lo nunca verificado va primero.
  expect((await verifier().verifyNext(fresh.length)).checked).toBe(fresh.length);
  for (const id of fresh) expect(await verdict(id)).toBe(true);

  // Después, lo que lleva más tiempo sin verificarse.
  const stale = older[0]!;
  await db.query("UPDATE artifact_integrity SET verified_at = now() - interval '30 days' WHERE artifact_id = $1", [
    stale,
  ]);
  await verifier().verifyNext(1);
  const recent = await db.query(
    "SELECT verified_at > now() - interval '1 minute' AS ok FROM artifact_integrity WHERE artifact_id = $1",
    [stale],
  );
  expect(recent.rows[0].ok).toBe(true);
});

it('vencido el plazo, la pasada para entre tandas y guarda lo ya verificado', async () => {
  await verifier().verifyNext(EVERYTHING);
  const fresh: string[] = [];
  while (fresh.length < 9) fresh.push(...(await archivedDocumentArtifacts()));
  const verified = async () => (await Promise.all(fresh.map(verdict))).filter((ok) => ok === true).length;

  // Plazo ya vencido: hace una tanda (8 lecturas) y no empieza otra.
  expect(await verifier().verifyNext(fresh.length, Date.now() - 1)).toEqual({ checked: 8, corrupt: 0 });

  expect(await verified()).toBe(8);
  expect(await gauge('einvoice_artifacts_unverified')).toBe(fresh.length - 8);

  // La siguiente pasada sigue por lo que quedó sin verificar.
  await verifier().verifyNext(fresh.length - 8);
  expect(await verified()).toBe(fresh.length);
}, 120_000);

it('aLongPassCannotHoldUpTheRestOfTheScheduledWork', async () => {
  // Una pasada detenida en la base (alguien retiene la tabla de veredictos) no frena el latido del worker.
  const ticks = vi.spyOn(WorkerSchedule.prototype, 'tick');
  const holder = new pg.Client({ connectionString: stack.databaseUrl });
  await holder.connect();
  await holder.query('BEGIN');
  await holder.query('LOCK TABLE artifact_integrity IN EXCLUSIVE MODE');
  const worker = await startTestApp(stack, {
    ...sriTestEnv(sri),
    EINVOICE_WORKER_ENABLED: 'true',
    EINVOICE_WORKER_POLL_INTERVAL_MS: '100',
    EINVOICE_INTEGRITY_INITIAL_DELAY_MS: '200',
  });
  try {
    const waiting = async () =>
      Number(
        (
          await db.query(
            `SELECT count(*) AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO artifact_integrity%'`,
          )
        ).rows[0].n,
      ) > 0;
    await vi.waitFor(
      async () => {
        if (!(await waiting())) throw new Error('la pasada aún no llegó a la tabla');
      },
      { timeout: 15_000, interval: 100 },
    );
    const start = ticks.mock.calls.length;

    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(await waiting()).toBe(true);
    expect(ticks.mock.calls.length - start).toBeGreaterThanOrEqual(5);
  } finally {
    await holder.query('COMMIT');
    await holder.end();
    await worker.close();
  }
}, 60_000);
