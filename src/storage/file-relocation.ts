import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { Gauge, type Registry } from 'prom-client';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';
import type { ArtifactKind } from './artifact-kind.js';
import { artifactKey, certificateKey, sriResponseKey } from './object-keys.js';
import { lockObjectKey } from './object-lock.js';
import type { ObjectStore } from './object-store.js';
import { sha256Hex } from './stored-file.js';

/*
 * Traslada al bucket los archivos que se guardaron en la base antes de que existiera: artefactos de comprobantes,
 * .p12 cifrados y respuestas del SRI. Cada archivo se sube, se relee y se compara con su huella antes de darlo por
 * trasladado. Los artefactos son de solo inserción: su contenido se queda en la base y el traslado se anota en
 * document_artifact_moves. En certificados e intentos se guarda la huella y la columna se vacía en la misma sentencia.
 * Cuando no queda nada (einvoice_files_pending_relocation en 0 en cada entorno) una migración posterior borra las
 * columnas.
 */

export const FILE_RELOCATION = 'file-relocation';

export interface RelocationResult {
  moved: number;
  remaining: number;
}

type Kind = 'artifact' | 'certificate' | 'attempt';
const KINDS: readonly Kind[] = ['artifact', 'certificate', 'attempt'];

export class FileRelocation {
  private readonly logger = new Logger(FileRelocation.name);
  private remaining = 0;
  /**
   * Hasta dónde llegó la vuelta de cada tipo (por id). Avanza también sobre lo que no se pudo trasladar: un archivo
   * dañado queda pendiente y se reintenta en la vuelta siguiente, pero no ocupa cada lote ni frena a los que vienen
   * después. Es de esta instancia: al reiniciar, la vuelta empieza de nuevo.
   */
  private readonly cursors: Record<Kind, string | null> = { artifact: null, certificate: null, attempt: null };

  constructor(
    private readonly db: Kysely<DB>,
    registry: Registry,
    private readonly objects: ObjectStore,
  ) {
    // Se registra en toda instancia: muestra la última pasada, que solo hace el worker.
    const remaining = () => this.remaining;
    new Gauge({
      name: 'einvoice_files_pending_relocation',
      help: 'Archivos que aún se guardan en la base y no se han trasladado al bucket, según la última pasada',
      registers: [registry],
      collect() {
        this.set(remaining());
      },
    });
  }

  /**
   * Traslada hasta `limit` archivos. Se eligen sin leer su contenido y se leen de uno en uno. Un archivo que no se
   * puede comprobar se registra (con identificadores) y queda pendiente; un fallo del bucket hace fallar la pasada.
   * Al pasar `deadline` (epoch ms) no empieza otro archivo; siempre intenta al menos uno.
   */
  async relocateNext(limit: number, deadline = Infinity): Promise<RelocationResult> {
    let moved = 0;
    let budget = limit;
    const expired = () => budget < limit && Date.now() >= deadline;
    for (const kind of KINDS) {
      if (budget === 0 || expired()) break;
      const ids = await this.pending(kind, budget);
      if (ids.length === 0) {
        // Terminó la vuelta de este tipo: la siguiente pasada empieza otra, con lo que haya quedado pendiente.
        this.cursors[kind] = null;
        continue;
      }
      for (const id of ids) {
        if (expired()) break;
        const done =
          kind === 'artifact'
            ? await this.artifact(id)
            : kind === 'certificate'
              ? await this.certificate(id)
              : await this.attempt(id);
        this.cursors[kind] = id;
        budget--;
        if (done) moved++;
      }
    }
    this.remaining = await this.count();
    return { moved, remaining: this.remaining };
  }

  /** La pasada programada (worker o tick): un fallo se registra y espera a la siguiente. */
  async scheduled(batchSize: number, deadline = Infinity): Promise<void> {
    try {
      const result = await this.relocateNext(batchSize, deadline);
      if (result.moved > 0) {
        this.logger.log(`Traslado al bucket: ${result.moved} archivos trasladados, ${result.remaining} pendientes`);
      }
    } catch (error) {
      this.logger.warn(`El traslado al bucket falló: ${describeError(error)}`);
    }
  }

  /** Los siguientes `limit` pendientes de ese tipo después de su cursor, por id. */
  private async pending(kind: Kind, limit: number): Promise<string[]> {
    const cursor = this.cursors[kind];
    const after = (column: string) => (cursor === null ? sql`` : sql`AND ${sql.ref(column)} > ${cursor}`);
    const query =
      kind === 'artifact'
        ? sql<{ id: string }>`
            SELECT a.id FROM document_artifacts a
             WHERE a.content IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM document_artifact_moves m WHERE m.artifact_id = a.id)
               ${after('a.id')}
             ORDER BY a.id LIMIT ${limit}`
        : kind === 'certificate'
          ? sql<{ id: string }>`
              SELECT id FROM certificates WHERE encrypted_p12 IS NOT NULL ${after('id')} ORDER BY id LIMIT ${limit}`
          : sql<{ id: string }>`
              SELECT id FROM sri_attempts WHERE response IS NOT NULL ${after('id')} ORDER BY id LIMIT ${limit}`;
    return (await query.execute(this.db)).rows.map((row) => row.id);
  }

  private async count(): Promise<number> {
    const row = (
      await sql<{ n: string }>`
        SELECT (SELECT count(*) FROM document_artifacts a
                 WHERE a.content IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM document_artifact_moves m WHERE m.artifact_id = a.id))
             + (SELECT count(*) FROM certificates WHERE encrypted_p12 IS NOT NULL)
             + (SELECT count(*) FROM sri_attempts WHERE response IS NOT NULL) AS n`.execute(this.db)
    ).rows[0]!;
    return Number(row.n);
  }

  private async artifact(id: string): Promise<boolean> {
    const row = (
      await sql<{ tenant_id: string; document_id: string; kind: ArtifactKind; sha256: string; content: Buffer | null }>`
        SELECT tenant_id, document_id, kind, sha256, content FROM document_artifacts WHERE id = ${id}`.execute(this.db)
    ).rows[0];
    if (row?.content == null) return false;
    const description = `artefacto=${id} documento=${row.document_id} tipo=${row.kind}`;
    if (sha256Hex(row.content) !== row.sha256) {
      // Ya estaba alterado en la base: no se sube con una huella que no le corresponde. Queda pendiente.
      this.logger.error(`No se traslada: su contenido ya no corresponde a su huella. ${description}`);
      return false;
    }
    if (
      !(await this.upload(artifactKey(row.tenant_id, row.document_id, row.kind, row.sha256), row.content, description))
    ) {
      return false;
    }
    await sql`INSERT INTO document_artifact_moves (artifact_id, moved_at) VALUES (${id}, clock_timestamp())
              ON CONFLICT (artifact_id) DO NOTHING`.execute(this.db);
    return true;
  }

  private async certificate(id: string): Promise<boolean> {
    const row = (
      await sql<{ tenant_id: string; taxpayer_id: string; encrypted_p12: Buffer | null }>`
        SELECT tenant_id, taxpayer_id, encrypted_p12 FROM certificates WHERE id = ${id}`.execute(this.db)
    ).rows[0];
    if (row?.encrypted_p12 == null) return false;
    const sha256 = sha256Hex(row.encrypted_p12);
    const key = certificateKey(row.tenant_id, row.taxpayer_id, id, sha256);
    const content = row.encrypted_p12;
    // Subida y huella en una transacción con la clave bloqueada: la limpieza de huérfanos no la borra a medias.
    return this.db.transaction().execute(async (trx) => {
      await lockObjectKey(trx, key);
      if (!(await this.upload(key, content, `certificado=${id} emisor=${row.taxpayer_id}`))) return false;
      // Solo si la columna sigue teniendo lo que se subió.
      const updated = await sql`
        UPDATE certificates SET encrypted_p12_sha256 = ${sha256}, encrypted_p12 = NULL
         WHERE id = ${id} AND encrypted_p12 IS NOT NULL AND encode(sha256(encrypted_p12), 'hex') = ${sha256}`.execute(
        trx,
      );
      return Number(updated.numAffectedRows ?? 0) === 1;
    });
  }

  private async attempt(id: string): Promise<boolean> {
    const row = (
      await sql<{ tenant_id: string; document_id: string; response: Buffer | null }>`
        SELECT tenant_id, document_id, response FROM sri_attempts WHERE id = ${id}`.execute(this.db)
    ).rows[0];
    if (row?.response == null) return false;
    const sha256 = sha256Hex(row.response);
    const key = sriResponseKey(row.tenant_id, row.document_id, id, sha256);
    const content = row.response;
    return this.db.transaction().execute(async (trx) => {
      await lockObjectKey(trx, key);
      if (!(await this.upload(key, content, `intento=${id} documento=${row.document_id}`))) return false;
      const updated = await sql`
        UPDATE sri_attempts SET response_sha256 = ${sha256}, response = NULL
         WHERE id = ${id} AND response IS NOT NULL AND encode(sha256(response), 'hex') = ${sha256}`.execute(trx);
      return Number(updated.numAffectedRows ?? 0) === 1;
    });
  }

  /** Sube el archivo y lo relee: true solo si lo que quedó en el bucket es exactamente lo que se subió. */
  private async upload(key: string, content: Buffer, description: string): Promise<boolean> {
    await this.objects.put(key, content);
    const stored = await this.objects.get(key);
    if (stored === null || !stored.equals(content)) {
      this.logger.error(`No se traslada: el objeto releído del bucket no coincide. ${description}`);
      return false;
    }
    return true;
  }
}
