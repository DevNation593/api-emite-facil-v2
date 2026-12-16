import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { Gauge, type Registry } from 'prom-client';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';

/*
 * Recalcula la huella de los artefactos guardados y la compara con la que se anotó al guardarlos, como
 * storage/ArtifactIntegrityVerifier.java. Los artefactos son de solo inserción, pero quien sea dueño de la tabla puede
 * retirar esa defensa: este recorrido es lo que lo delataría. Cada pasada toma primero lo nunca verificado y después
 * lo que lleva más tiempo sin verificarse, y deja medido cuánto sigue esperando su primera verificación: si las
 * pasadas no dan abasto, se ve.
 */

export const ARTIFACT_INTEGRITY = 'artifact-integrity';

export interface IntegrityResult {
  checked: number;
  corrupt: number;
}

export class ArtifactIntegrityVerifier {
  private readonly logger = new Logger(ArtifactIntegrityVerifier.name);
  private backlog = { total: 0, oldest: 0 };

  constructor(
    private readonly db: Kysely<DB>,
    registry: Registry,
  ) {
    // Se registran en toda instancia: muestran la última pasada, que solo hace el worker.
    const backlog = () => this.backlog;
    new Gauge({
      name: 'einvoice_artifacts_unverified',
      help: 'Artefactos que aún no se han verificado nunca, según la última pasada',
      registers: [registry],
      collect() {
        this.set(backlog().total);
      },
    });
    new Gauge({
      name: 'einvoice_artifacts_unverified_oldest_seconds',
      help: 'Antigüedad del artefacto más antiguo que aún no se ha verificado nunca',
      registers: [registry],
      collect() {
        this.set(backlog().oldest);
      },
    });
  }

  /**
   * Verifica hasta `limit` artefactos. Primero se eligen (sin leer su contenido) y solo de los elegidos se calcula la
   * huella, en la base: el contenido no viaja a la aplicación.
   */
  verifyNext(limit: number): Promise<IntegrityResult> {
    return this.db.transaction().execute(async (trx) => {
      const verdicts = (
        await sql<{ artifact_id: string; ok: boolean }>`
          WITH pending AS (
           SELECT a.id, 0 AS turn, a.created_at AS since
             FROM document_artifacts a
            WHERE NOT EXISTS (SELECT 1 FROM artifact_integrity i WHERE i.artifact_id = a.id)
            ORDER BY a.created_at, a.id LIMIT ${limit}),
          stale AS (
           SELECT i.artifact_id AS id, 1 AS turn, i.verified_at AS since
             FROM artifact_integrity i
            ORDER BY i.verified_at, i.artifact_id LIMIT ${limit}),
          batch AS (
           SELECT id FROM (SELECT * FROM pending UNION ALL SELECT * FROM stale) candidates
            ORDER BY turn, since, id LIMIT ${limit}),
          checked AS (
           SELECT a.id, encode(sha256(a.content), 'hex') = a.sha256 AS ok
             FROM document_artifacts a JOIN batch b ON b.id = a.id)
          INSERT INTO artifact_integrity (artifact_id, verified_at, ok)
          SELECT id, clock_timestamp(), ok FROM checked
          ON CONFLICT (artifact_id) DO UPDATE SET verified_at = excluded.verified_at, ok = excluded.ok
          RETURNING artifact_id, ok`.execute(trx)
      ).rows;
      const corrupt = verdicts.filter((verdict) => !verdict.ok).map((verdict) => verdict.artifact_id);
      if (corrupt.length > 0) {
        const artifacts = await sql<{ id: string; document_id: string; kind: string }>`
          SELECT id, document_id, kind FROM document_artifacts WHERE id = ANY (CAST(${corrupt} AS uuid[]))`.execute(
          trx,
        );
        for (const artifact of artifacts.rows) {
          // Solo identificadores: el contenido de un comprobante no va al registro.
          this.logger.error(
            `Artefacto alterado: su contenido ya no corresponde a su huella. artefacto=${artifact.id} ` +
              `documento=${artifact.document_id} tipo=${artifact.kind}`,
          );
        }
      }
      const backlog = (
        await sql<{ total: string; oldest: string | number }>`
          SELECT count(*) AS total, coalesce(extract(epoch FROM now() - min(a.created_at)), 0) AS oldest
            FROM document_artifacts a
           WHERE NOT EXISTS (SELECT 1 FROM artifact_integrity i WHERE i.artifact_id = a.id)`.execute(trx)
      ).rows[0]!;
      this.backlog = { total: Number(backlog.total), oldest: Number(backlog.oldest) };
      return { checked: verdicts.length, corrupt: corrupt.length };
    });
  }

  /** La pasada programada del worker (IntegritySchedule de Java): un fallo se registra y espera a la siguiente. */
  async scheduled(batchSize: number): Promise<void> {
    try {
      const result = await this.verifyNext(batchSize);
      if (result.corrupt > 0) {
        this.logger.error(
          `Verificación de integridad: ${result.corrupt} artefactos alterados de ${result.checked} revisados`,
        );
      }
    } catch (error) {
      // Base no disponible: la siguiente pasada lo vuelve a intentar.
      this.logger.warn(`La verificación de integridad falló: ${describeError(error)}`);
    }
  }
}
