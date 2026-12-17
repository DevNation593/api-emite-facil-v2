import { randomUUID } from 'node:crypto';
import { ArtifactStore } from '../../../src/storage/artifact-store.js';
import {
  artifactKey,
  certificateKey,
  sriResponseKey,
} from '../../../src/storage/object-keys.js';
import { OrphanObjects } from '../../../src/storage/orphan-objects.js';
import { sha256Hex } from '../../../src/storage/stored-file.js';
import {
  insertDocument,
  newScenario,
  type Scenario,
} from '../../support/billing-data.js';
import { startDb, type DbHandle } from '../../support/db-handle.js';
import { InMemoryObjectStore } from '../../support/in-memory-object-store.js';

// Limpieza de los objetos del bucket que ninguna fila referencia: los que dejó una transacción que se deshizo después
// de subirlos.
let handle: DbHandle;
beforeAll(async () => {
  handle = await startDb();
}, 300_000);
afterAll(async () => {
  await handle?.stop();
});

const DAY = 24 * 3600 * 1000;
const MIN_AGE = 7 * DAY;
const now = new Date('2026-12-16T12:00:00Z');
const old = new Date(now.getTime() - MIN_AGE - 1000);
const recent = new Date(now.getTime() - MIN_AGE + 60_000);

let objects: InMemoryObjectStore;
let orphans: OrphanObjects;
let s: Scenario;
let document: string;
beforeEach(async () => {
  objects = new InMemoryObjectStore();
  orphans = new OrphanObjects(handle.db, objects, MIN_AGE, 2);
  s = await newScenario(handle.pgc);
  document = await insertDocument(handle.pgc, s, 1, { state: 'AUTHORIZED' });
});

const sha = (text: string) => sha256Hex(Buffer.from(text));
const put = (key: string, at: Date) => objects.put(key, Buffer.from('x'), at);
const keys = () => [...objects.objects.keys()].sort();

it('borra los objetos sin fila y más viejos que el plazo, página a página', async () => {
  const lost = [1, 2, 3].map((n) =>
    artifactKey(s.tenant, document, 'RIDE_PDF', sha(`perdido-${n}`)),
  );
  for (const key of lost) await put(key, old);

  expect(await orphans.sweep(now)).toBe(3);
  expect(keys()).toEqual([]);
});

it('no borra lo que referencia un artefacto, un certificado o un intento del SRI', async () => {
  const artifactSha = sha('artefacto');
  await handle.pgc.query(
    `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256) VALUES ($1, $2, 'XML_SIGNED', $3)`,
    [s.tenant, document, artifactSha],
  );
  const certificate = randomUUID();
  const certificateSha = sha('certificado');
  await handle.pgc.query(
    `INSERT INTO certificates (id, tenant_id, taxpayer_id, subject, issuer, serial_number, fingerprint_sha256,
      valid_from, valid_to, status, encrypted_p12_sha256, encrypted_password, created_by)
     VALUES ($1, $2, $3, 'CN=x', 'CN=x', '1', $4, now(), now() + interval '1 year', 'ACTIVE', $5, $6, $7)`,
    [
      certificate,
      s.tenant,
      s.taxpayer,
      'c'.repeat(64),
      certificateSha,
      Buffer.from('x'),
      s.user,
    ],
  );
  const responseSha = sha('respuesta');
  const attempt = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO sri_attempts (tenant_id, document_id, operation, environment, outcome, response_sha256, completed_at)
       VALUES ($1, $2, 'RECEPTION', '1', 'RECEIVED', $3, now()) RETURNING id`,
      [s.tenant, document, responseSha],
    )
  ).rows[0]!.id;
  const kept = [
    artifactKey(s.tenant, document, 'XML_SIGNED', artifactSha),
    certificateKey(s.tenant, s.taxpayer, certificate, certificateSha),
    sriResponseKey(s.tenant, document, attempt, responseSha),
  ];
  for (const key of kept) await put(key, old);
  // La misma huella bajo otra empresa, otro tipo o otro intento no está referenciada.
  const lost = [
    artifactKey(s.tenant, document, 'XML_UNSIGNED', artifactSha),
    certificateKey(s.tenant, s.taxpayer, certificate, responseSha),
    sriResponseKey(s.tenant, document, randomUUID(), responseSha),
  ];
  for (const key of lost) await put(key, old);

  expect(await orphans.sweep(now)).toBe(3);
  expect(keys()).toEqual([...kept].sort());
});

it('no borra un objeto reciente: puede ser el de una transacción a punto de confirmarse', async () => {
  const key = artifactKey(s.tenant, document, 'RIDE_PDF', sha('reciente'));
  await put(key, recent);

  expect(await orphans.sweep(now)).toBe(0);
  expect(keys()).toEqual([key]);
});

it('no toca claves fuera de tenants/ ni claves que no reconoce', async () => {
  const foreign = [
    'respaldos/2026-12-16.dump',
    `tenants/${s.tenant}/otra-cosa/archivo`,
    'tenants/no-es-uuid/documents/x',
  ];
  for (const key of foreign) await put(key, old);

  expect(await orphans.sweep(now)).toBe(0);
  expect(keys()).toEqual([...foreign].sort());
});

it('no borra un huérfano viejo que una escritura en curso vuelve a subir y referencia', async () => {
  // Una transacción que se deshizo dejó el RIDE huérfano hace más de 7 días; un reintento vuelve a generarlo, igual
  // byte a byte (la misma clave), y confirma su fila mientras la limpieza recorre el bucket.
  const content = Buffer.from('<ride/>');
  const key = artifactKey(s.tenant, document, 'RIDE_PDF', sha256Hex(content));
  await objects.put(key, content, old);
  // La limpieza lista el objeto (con su fecha vieja) y, justo después, el reintento lo sube y escribe su fila.
  let listed!: () => void;
  const hasListed = new Promise<void>((resolve) => (listed = resolve));
  let saved!: () => void;
  const hasSaved = new Promise<void>((resolve) => (saved = resolve));
  const list = objects.list.bind(objects);
  vi.spyOn(objects, 'list').mockImplementationOnce(async (...args) => {
    const page = await list(...args);
    listed();
    await hasSaved;
    return page;
  });
  const sweeping = orphans.sweep(now);
  await hasListed;
  await handle.db.transaction().execute(async (trx) => {
    await new ArtifactStore(objects).save(
      trx,
      s.tenant,
      document,
      'RIDE_PDF',
      content,
    );
    saved();
    // La limpieza llega a comprobar la clave antes de que la fila se confirme.
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  expect(await sweeping).toBe(0);
  expect(objects.objects.has(key)).toBe(true);
});

it('con el bucket caído la limpieza falla sin borrar, y scheduled no lanza', async () => {
  await put(artifactKey(s.tenant, document, 'RIDE_PDF', sha('perdido')), old);
  objects.failNext();
  await expect(orphans.sweep(now)).rejects.toThrow('Bucket no disponible');
  expect(keys()).toHaveLength(1);
  objects.failNext();
  await expect(orphans.scheduled()).resolves.toBeUndefined();
});

it('con el plazo vencido para tras la primera página y devuelve el cursor; con ese cursor sigue y termina', async () => {
  const lost = [1, 2, 3]
    .map((n) => artifactKey(s.tenant, document, 'RIDE_PDF', sha(`pagina-${n}`)))
    .sort();
  for (const key of lost) await put(key, old);

  const first = await orphans.sweepUntil(now, 0, null);
  expect(first).toEqual({ deleted: 2, next: lost[1] });
  expect(keys()).toEqual([lost[2]]);

  const second = await orphans.sweepUntil(now, 0, first.next);
  expect(second).toEqual({ deleted: 1, next: null });
  expect(keys()).toEqual([]);
});
