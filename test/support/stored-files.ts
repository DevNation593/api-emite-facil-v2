import type { INestApplication } from '@nestjs/common';
import type pg from 'pg';
import type { ArtifactKind } from '../../src/storage/artifact-kind.js';
import { artifactKey } from '../../src/storage/object-keys.js';
import { OBJECT_STORE, type ObjectStore } from '../../src/storage/object-store.js';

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
