import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { Registry } from 'prom-client';
import { FileRelocation } from '../../../src/storage/file-relocation.js';
import { artifactKey, certificateKey, sriResponseKey } from '../../../src/storage/object-keys.js';
import { sha256Hex } from '../../../src/storage/stored-file.js';
import { insertDocument, newScenario, type Scenario } from '../../support/billing-data.js';
import { startDb, type DbHandle } from '../../support/db-handle.js';
import { InMemoryObjectStore } from '../../support/in-memory-object-store.js';

// Traslado al bucket de los archivos que se guardaron en la base antes de que existiera.
let handle: DbHandle;
beforeAll(async () => {
  handle = await startDb();
}, 300_000);
afterAll(async () => {
  await handle?.stop();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const EVERYTHING = 1_000_000;
let registry: Registry;
let objects: InMemoryObjectStore;
let relocation: FileRelocation;
let s: Scenario;
let document: string;
beforeEach(async () => {
  registry = new Registry();
  objects = new InMemoryObjectStore();
  relocation = new FileRelocation(handle.db, registry, objects);
  // Lo que dejaron pruebas anteriores ya no cuenta.
  await relocation.relocateNext(EVERYTHING);
  objects.objects.clear();
  s = await newScenario(handle.pgc);
  document = await insertDocument(handle.pgc, s, 1, { state: 'AUTHORIZED' });
});

const pending = async () =>
  (await registry.getSingleMetric('einvoice_files_pending_relocation')!.get()).values[0]!.value;

interface Legacy {
  artifact: { id: string; content: Buffer };
  certificate: { id: string; blob: Buffer };
  attempt: { id: string; response: Buffer };
}

/** Un artefacto, un certificado y un intento del SRI como quedaron antes del bucket: con el archivo en la base. */
async function legacyRows(): Promise<Legacy> {
  const content = Buffer.from(`<factura id="${randomUUID()}"/>`);
  const artifact = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content)
       VALUES ($1, $2, 'XML_SIGNED', $3, $4) RETURNING id`,
      [s.tenant, document, sha256Hex(content), content],
    )
  ).rows[0]!.id;
  const certificate = randomUUID();
  const blob = Buffer.from(`p12-cifrado-${certificate}`);
  await handle.pgc.query(
    `INSERT INTO certificates (id, tenant_id, taxpayer_id, subject, issuer, serial_number, fingerprint_sha256,
      valid_from, valid_to, status, encrypted_p12, encrypted_password, created_by)
     VALUES ($1, $2, $3, 'CN=Antiguo', 'CN=Antiguo', '1', $4, now(), now() + interval '1 year', 'ACTIVE', $5, $6, $7)`,
    [certificate, s.tenant, s.taxpayer, 'b'.repeat(64), blob, Buffer.from('contraseña-cifrada'), s.user],
  );
  const response = Buffer.from(`<respuesta id="${randomUUID()}"/>`);
  const attempt = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO sri_attempts (tenant_id, document_id, operation, environment, outcome, response, completed_at)
       VALUES ($1, $2, 'RECEPTION', '1', 'RECEIVED', $3, now()) RETURNING id`,
      [s.tenant, document, response],
    )
  ).rows[0]!.id;
  return {
    artifact: { id: artifact, content },
    certificate: { id: certificate, blob },
    attempt: { id: attempt, response },
  };
}

const row = async (sql: string, id: string) => (await handle.pgc.query(sql, [id])).rows[0] as Record<string, unknown>;
const moved = async (artifact: string) =>
  (await handle.pgc.query('SELECT 1 FROM document_artifact_moves WHERE artifact_id = $1', [artifact])).rows.length ===
  1;

it('una pasada sube cada archivo a su clave, lo anota y vacía la columna; la siguiente no hace nada', async () => {
  const legacy = await legacyRows();

  expect(await relocation.relocateNext(EVERYTHING)).toEqual({ moved: 3, remaining: 0 });

  const contentSha = sha256Hex(legacy.artifact.content);
  expect(objects.objects.get(artifactKey(s.tenant, document, 'XML_SIGNED', contentSha))?.body).toEqual(
    legacy.artifact.content,
  );
  expect(await moved(legacy.artifact.id)).toBe(true);
  const blobSha = sha256Hex(legacy.certificate.blob);
  expect(objects.objects.get(certificateKey(s.tenant, s.taxpayer, legacy.certificate.id, blobSha))?.body).toEqual(
    legacy.certificate.blob,
  );
  expect(
    await row('SELECT encrypted_p12, encrypted_p12_sha256 FROM certificates WHERE id = $1', legacy.certificate.id),
  ).toEqual({
    encrypted_p12: null,
    encrypted_p12_sha256: blobSha,
  });
  const responseSha = sha256Hex(legacy.attempt.response);
  expect(objects.objects.get(sriResponseKey(s.tenant, document, legacy.attempt.id, responseSha))?.body).toEqual(
    legacy.attempt.response,
  );
  expect(await row('SELECT response, response_sha256 FROM sri_attempts WHERE id = $1', legacy.attempt.id)).toEqual({
    response: null,
    response_sha256: responseSha,
  });
  expect(await pending()).toBe(0);

  const before = objects.objects.size;
  expect(await relocation.relocateNext(EVERYTHING)).toEqual({ moved: 0, remaining: 0 });
  expect(objects.objects.size).toBe(before);
});

it('las pasadas avanzan por lotes y dejan medido cuánto falta', async () => {
  await legacyRows();

  expect(await relocation.relocateNext(1)).toEqual({ moved: 1, remaining: 2 });
  expect(await pending()).toBe(2);
  expect(await relocation.relocateNext(2)).toEqual({ moved: 2, remaining: 0 });
  expect(await pending()).toBe(0);
});

it('vencido el plazo, la pasada para entre archivos y conserva lo trasladado', async () => {
  await legacyRows();

  expect(await relocation.relocateNext(EVERYTHING, Date.now() - 1)).toEqual({ moved: 1, remaining: 2 });

  expect(await pending()).toBe(2);
  expect(await relocation.relocateNext(EVERYTHING)).toEqual({ moved: 2, remaining: 0 });
});

it('si el objeto releído no coincide, nada se anota ni se vacía, y el aviso no copia el archivo', async () => {
  const legacy = await legacyRows();
  vi.spyOn(objects, 'get').mockResolvedValue(Buffer.from('otra cosa'));
  const logged: string[] = [];
  vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
    logged.push(String(message));
  });

  expect(await relocation.relocateNext(EVERYTHING)).toEqual({ moved: 0, remaining: 3 });

  expect(await moved(legacy.artifact.id)).toBe(false);
  expect(
    (await row('SELECT encrypted_p12 FROM certificates WHERE id = $1', legacy.certificate.id)).encrypted_p12,
  ).toEqual(legacy.certificate.blob);
  expect((await row('SELECT response FROM sri_attempts WHERE id = $1', legacy.attempt.id)).response).toEqual(
    legacy.attempt.response,
  );
  const all = logged.join('\n');
  expect(all).toContain(legacy.artifact.id);
  expect(all).not.toContain('<factura');
  expect(all).not.toContain('p12-cifrado');
});

it('un artefacto que ya no corresponde a su huella no se sube: queda pendiente', async () => {
  const content = Buffer.from('<alterado/>');
  const artifact = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content)
       VALUES ($1, $2, 'RIDE_PDF', $3, $4) RETURNING id`,
      [s.tenant, document, '0'.repeat(64), content],
    )
  ).rows[0]!.id;

  expect(await relocation.relocateNext(EVERYTHING)).toEqual({ moved: 0, remaining: 1 });
  expect(objects.objects.size).toBe(0);
  expect(await moved(artifact)).toBe(false);
});

it('con el bucket caído la pasada falla sin anotar nada, y scheduled no lanza', async () => {
  const legacy = await legacyRows();
  objects.failNext();
  await expect(relocation.relocateNext(EVERYTHING)).rejects.toThrow('Bucket no disponible');
  expect(await moved(legacy.artifact.id)).toBe(false);
  objects.failNext();
  await expect(relocation.scheduled(EVERYTHING)).resolves.toBeUndefined();
});

it('un archivo que no se puede trasladar no impide trasladar los que vienen después', async () => {
  // Un artefacto antiguo dañado, el primero por cualquier orden, y otro sano: lotes de uno.
  const damaged = Buffer.from('<dañado/>');
  const stuck = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content, created_at)
       VALUES ($1, $2, 'RIDE_PDF', $3, $4, '2000-01-01') RETURNING id`,
      [s.tenant, document, '0'.repeat(64), damaged],
    )
  ).rows[0]!.id;
  const content = Buffer.from('<sano/>');
  const healthy = (
    await handle.pgc.query<{ id: string }>(
      `INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content)
       VALUES ($1, $2, 'XML_SIGNED', $3, $4) RETURNING id`,
      [s.tenant, document, sha256Hex(content), content],
    )
  ).rows[0]!.id;

  for (let pass = 0; pass < 10 && !(await moved(healthy)); pass++) await relocation.relocateNext(1);

  expect(await moved(healthy)).toBe(true);
  // El dañado sigue pendiente y se vuelve a intentar en otra vuelta, por si alguien lo repara.
  expect(await moved(stuck)).toBe(false);
  expect((await relocation.relocateNext(EVERYTHING)).remaining).toBeGreaterThanOrEqual(1);
});
