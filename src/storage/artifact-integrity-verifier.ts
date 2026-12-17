import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { Gauge, type Registry } from 'prom-client';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';
import type { ArtifactKind } from './artifact-kind.js';
import { artifactKey } from './object-keys.js';
import type { ObjectStore } from './object-store.js';
import { sha256Hex } from './stored-file.js';

/*
 * Recalcula la huella de los artefactos guardados y la compara con la que se anotó al guardarlos.
 * Los artefactos son de solo inserción, pero quien tenga acceso al bucket (o sea dueño de la tabla) puede cambiarlos o
 * borrarlos: este recorrido es lo que lo delataría. Cada pasada toma primero lo nunca verificado y después
 * lo que lleva más tiempo sin verificarse, y deja medido cuánto sigue esperando su primera verificación: si las
 * pasadas no dan abasto, se ve.
 */

export const ARTIFACT_INTEGRITY = 'artifact-integrity';

/** Lecturas del bucket en paralelo dentro de una pasada. */
const PARALLEL_READS = 8;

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
    private readonly objects: ObjectStore,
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
   * Verifica hasta `limit` artefactos. Se eligen en la base sin leer su contenido; de los que están en el bucket se
   * lee el objeto y se calcula su huella aquí; de los de antes del bucket, que aún guardan el contenido en la base, la
   * huella se calcula en la base. Un objeto que falta cuenta como alterado; un bucket caído hace fallar la pasada
   * entera sin anotar veredictos. Al pasar `deadline` (epoch ms) para entre tandas de lecturas y guarda lo ya
   * verificado; siempre hace al menos una tanda. Lo que quede va primero en la siguiente pasada.
   */
  async verifyNext(limit: number, deadline = Infinity): Promise<IntegrityResult> {
    const batch = (
      await sql<{
        id: string;
        tenant_id: string;
        document_id: string;
        kind: ArtifactKind;
        sha256: string;
        stored_sha256: string | null;
      }>`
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
         SELECT id, turn, since FROM (SELECT * FROM pending UNION ALL SELECT * FROM stale) candidates
          ORDER BY turn, since, id LIMIT ${limit})
        SELECT a.id, a.tenant_id, a.document_id, a.kind, a.sha256,
               CASE WHEN a.content IS NOT NULL THEN encode(sha256(a.content), 'hex') END AS stored_sha256
          FROM document_artifacts a JOIN batch b ON b.id = a.id
         ORDER BY b.turn, b.since, b.id`.execute(this.db)
    ).rows;
    const verdicts: { artifact: (typeof batch)[number]; ok: boolean; missing: boolean }[] = [];
    for (let start = 0; start < batch.length; start += PARALLEL_READS) {
      if (start > 0 && Date.now() >= deadline) break;
      const chunk = batch.slice(start, start + PARALLEL_READS);
      verdicts.push(
        ...(await Promise.all(
          chunk.map(async (artifact) => {
            if (artifact.stored_sha256 !== null) {
              return { artifact, ok: artifact.stored_sha256 === artifact.sha256, missing: false };
            }
            const content = await this.objects.get(
              artifactKey(artifact.tenant_id, artifact.document_id, artifact.kind, artifact.sha256),
            );
            return {
              artifact,
              ok: content !== null && sha256Hex(content) === artifact.sha256,
              missing: content === null,
            };
          }),
        )),
      );
    }
    return this.db.transaction().execute(async (trx) => {
      if (verdicts.length > 0) {
        await sql`
          INSERT INTO artifact_integrity (artifact_id, verified_at, ok)
          SELECT id, clock_timestamp(), ok
            FROM unnest(CAST(${verdicts.map((v) => v.artifact.id)} AS uuid[]), CAST(${verdicts.map((v) => v.ok)} AS boolean[]))
                 AS v(id, ok)
          ON CONFLICT (artifact_id) DO UPDATE SET verified_at = excluded.verified_at, ok = excluded.ok`.execute(trx);
      }
      const corrupt = verdicts.filter((verdict) => !verdict.ok);
      for (const { artifact, missing } of corrupt) {
        // Solo identificadores: el contenido de un comprobante no va al registro.
        this.logger.error(
          (missing
            ? 'Artefacto ausente: su objeto ya no está en el bucket. '
            : 'Artefacto alterado: su contenido ya no corresponde a su huella. ') +
            `artefacto=${artifact.id} documento=${artifact.document_id} tipo=${artifact.kind}`,
        );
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

  /** La pasada programada (worker o tick): un fallo se registra y espera a la siguiente. */
  async scheduled(batchSize: number, deadline = Infinity): Promise<void> {
    try {
      const result = await this.verifyNext(batchSize, deadline);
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
