import { Logger } from '@nestjs/common';
import pg from 'pg';
import type { Registry } from 'prom-client';
import { METRICS_REGISTRY } from '../../../src/observability/metrics.js';
import { DocumentPipeline } from '../../../src/orchestration/document-pipeline.js';
import { WorkerSchedule } from '../../../src/orchestration/worker-schedule.js';
import { ArtifactIntegrityVerifier } from '../../../src/storage/artifact-integrity-verifier.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { billingScenario, invoiceJson, issueInvoice, uploadTestCertificate } from '../../support/scenario.js';
import { SriStub, sriTestEnv } from '../../support/sri-stub.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de storage/ArtifactIntegrityIT.java: el verificador recalcula la huella de cada artefacto guardado y
// señala el que ya no coincide.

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
/** Lo que medirá einvoice_artifacts_corrupt (Task 10): artefactos cuya última verificación falló. */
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

async function tamper(artifact: string, statement: string): Promise<void> {
  await db.query('ALTER TABLE document_artifacts DISABLE TRIGGER document_artifacts_immutable');
  try {
    await db.query(statement, [artifact]);
  } finally {
    await db.query('ALTER TABLE document_artifacts ENABLE TRIGGER document_artifacts_immutable');
  }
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

  // Alguien con acceso de dueño a la base retira el disparador y cambia un byte.
  await tamper(altered, "UPDATE document_artifacts SET content = content || '\\x20'::bytea WHERE id = $1");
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
    await tamper(
      altered,
      'UPDATE document_artifacts SET content = substring(content FROM 1 FOR length(content) - 1) WHERE id = $1',
    );
  }

  // Corregido el contenido, la siguiente pasada lo da por bueno.
  await verifier().verifyNext(EVERYTHING);
  expect(await verdict(altered)).toBe(true);
  expect(await corrupt()).toBe(before);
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
