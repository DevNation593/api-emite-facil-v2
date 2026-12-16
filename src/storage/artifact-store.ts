import { type Kysely, sql, type Transaction } from 'kysely';
import type { DB } from '../database/schema.js';
import type { ArtifactKind } from './artifact-kind.js';
import { artifactKey } from './object-keys.js';
import { lockObjectKey } from './object-lock.js';
import type { ObjectStore } from './object-store.js';
import { readVerified, sha256Hex } from './stored-file.js';

export { sha256Hex };

/*
 * Artefactos inmutables de un comprobante. El contenido va al bucket y la base guarda la fila con su SHA-256, que se
 * inserta una vez y no se actualiza (la base lo impone con disparadores). Primero se sube el objeto y después se
 * inserta la fila en la transacción del cambio que lo produce: si el bucket falla, la transacción se deshace; si la
 * transacción falla, queda un objeto sin fila que OrphanObjects acaba borrando. Al leer se comprueba la huella. Las
 * filas anteriores al bucket guardan aún el contenido en la base y se sirven de ahí hasta que FileRelocation las
 * traslade. Los servicios solo dependen de esta clase.
 */

type Db = Kysely<DB> | Transaction<DB>;

export interface StoredArtifact {
  content: Buffer;
  sha256: string;
}

/** Artefacto con el número del comprobante al que pertenece, para nombrar la descarga. */
export interface ArtifactDownload extends StoredArtifact {
  documentType: string;
  number: string;
}

export class ArtifactStore {
  constructor(private readonly objects: ObjectStore) {}

  /** Guarda el artefacto y devuelve su SHA-256. Falla si el documento ya tiene uno de ese tipo. */
  async save(
    trx: Transaction<DB>,
    tenantId: string,
    documentId: string,
    kind: ArtifactKind,
    content: Buffer,
  ): Promise<string> {
    // Exige la transacción abierta: el artefacto se guarda con el cambio de estado que lo produce.
    if (!trx.isTransaction) throw new Error('El artefacto se guarda dentro de una transacción abierta');
    const sha256 = sha256Hex(content);
    const key = artifactKey(tenantId, documentId, kind, sha256);
    // Hasta confirmar la fila, la limpieza de huérfanos no puede borrar esta clave (ver object-lock.ts).
    await lockObjectKey(trx, key);
    await this.objects.put(key, content);
    await sql`
      INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256)
      VALUES (${tenantId}, ${documentId}, ${kind}, ${sha256})`.execute(trx);
    return sha256;
  }

  async find(db: Db, tenantId: string, documentId: string, kind: ArtifactKind): Promise<StoredArtifact | null> {
    const result = await sql<{ id: string; content: Buffer | null; sha256: string }>`
      SELECT id, content, sha256 FROM document_artifacts
      WHERE tenant_id = ${tenantId} AND document_id = ${documentId} AND kind = ${kind}`.execute(db);
    const row = result.rows[0];
    if (row === undefined) return null;
    return { content: await this.content(tenantId, documentId, kind, row), sha256: row.sha256 };
  }

  async findForDownload(
    db: Db,
    tenantId: string,
    documentId: string,
    kind: ArtifactKind,
  ): Promise<ArtifactDownload | null> {
    const result = await sql<{
      id: string;
      content: Buffer | null;
      sha256: string;
      document_type: string;
      number: string;
    }>`
      SELECT a.id, a.content, a.sha256, d.document_type,
             d.establishment_code || '-' || d.emission_point_code || '-' || lpad(d.sequence::text, 9, '0') AS number
        FROM document_artifacts a JOIN fiscal_documents d ON d.tenant_id = a.tenant_id AND d.id = a.document_id
       WHERE a.tenant_id = ${tenantId} AND a.document_id = ${documentId} AND a.kind = ${kind}`.execute(db);
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      content: await this.content(tenantId, documentId, kind, row),
      sha256: row.sha256,
      documentType: row.document_type,
      number: row.number,
    };
  }

  async exists(db: Db, tenantId: string, documentId: string, kind: ArtifactKind): Promise<boolean> {
    const result = await sql<{ count: string }>`
      SELECT count(*) AS count FROM document_artifacts
      WHERE tenant_id = ${tenantId} AND document_id = ${documentId} AND kind = ${kind}`.execute(db);
    return Number(result.rows[0]!.count) > 0;
  }

  /** El contenido de la fila: el de la base si aún lo tiene, si no el del bucket, comprobado contra su huella. */
  private async content(
    tenantId: string,
    documentId: string,
    kind: ArtifactKind,
    row: { id: string; content: Buffer | null; sha256: string },
  ): Promise<Buffer> {
    if (row.content !== null) return row.content;
    return readVerified(
      this.objects,
      artifactKey(tenantId, documentId, kind, row.sha256),
      row.sha256,
      `artefacto=${row.id} documento=${documentId} tipo=${kind}`,
    );
  }
}
