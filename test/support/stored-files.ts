import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type { ArtifactKind } from '../../src/storage/artifact-kind.js';
import { artifactKey, certificateKey } from '../../src/storage/object-keys.js';
import { OBJECT_STORE, type ObjectStore } from '../../src/storage/object-store.js';
import { sha256Hex } from '../../src/storage/stored-file.js';

/** El bucket de la aplicación. */
export function objectsOf(app: INestApplication): ObjectStore {
  return app.get<ObjectStore>(OBJECT_STORE);
}

/** La clave del artefacto en el bucket, según su fila. */
export async function artifactObjectKey(db: pg.Client, documentId: string, kind: ArtifactKind): Promise<string> {
  const row = (
    await db.query<{ tenant_id: string; sha256: string }>(
      'SELECT tenant_id, sha256 FROM document_artifacts WHERE document_id = $1 AND kind = $2',
      [documentId, kind],
    )
  ).rows[0];
  if (row === undefined) throw new Error(`El comprobante ${documentId} no tiene ${kind}`);
  return artifactKey(row.tenant_id, documentId, kind, row.sha256);
}

/** Reemplaza en el bucket el contenido del artefacto, como lo haría alguien con acceso al bucket. */
export async function tamperArtifact(
  app: INestApplication,
  db: pg.Client,
  documentId: string,
  kind: ArtifactKind,
  content: Buffer,
): Promise<void> {
  await objectsOf(app).put(await artifactObjectKey(db, documentId, kind), content);
}

/** La clave en el bucket del .p12 cifrado del certificado activo del emisor, y su huella. */
export async function activeCertificateObject(
  db: pg.Client,
  taxpayerId: string,
): Promise<{ id: string; key: string; sha256: string }> {
  const row = (
    await db.query<{ id: string; tenant_id: string; encrypted_p12_sha256: string }>(
      "SELECT id, tenant_id, encrypted_p12_sha256 FROM certificates WHERE taxpayer_id = $1 AND status = 'ACTIVE'",
      [taxpayerId],
    )
  ).rows[0];
  if (row === undefined) throw new Error(`El emisor ${taxpayerId} no tiene certificado activo`);
  return {
    id: row.id,
    key: certificateKey(row.tenant_id, taxpayerId, row.id, row.encrypted_p12_sha256),
    sha256: row.encrypted_p12_sha256,
  };
}

/**
 * Cambia el .p12 cifrado del certificado activo por `blob`, en el bucket y en su huella, como lo haría alguien con
 * acceso a ambos: la huella cuadra, pero el contenido ya no se descifra.
 */
export async function replaceActiveCertificateBlob(
  app: INestApplication,
  db: pg.Client,
  taxpayerId: string,
  blob: Buffer,
): Promise<void> {
  const current = await activeCertificateObject(db, taxpayerId);
  const tenant = (await db.query<{ tenant_id: string }>('SELECT tenant_id FROM certificates WHERE id = $1', [current.id]))
    .rows[0]!.tenant_id;
  const sha256 = sha256Hex(blob);
  await objectsOf(app).put(certificateKey(tenant, taxpayerId, current.id, sha256), blob);
  await db.query('UPDATE certificates SET encrypted_p12_sha256 = $1 WHERE id = $2', [sha256, current.id]);
}
