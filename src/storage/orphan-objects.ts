import { Logger } from '@nestjs/common';
import { type Kysely, sql, type Transaction } from 'kysely';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';
import { lockObjectKey } from './object-lock.js';
import { TENANTS_PREFIX } from './object-keys.js';
import type { ObjectStore } from './object-store.js';

/*
 * Borra del bucket los objetos que ninguna fila referencia. Un archivo se sube antes de confirmar la transacción que
 * escribe su fila: si esa transacción se deshace, el objeto queda huérfano. Solo se borra lo que lleva en el bucket
 * más que el plazo (7 días por defecto), mucho más que cualquier transacción, y solo bajo `tenants/` y con una clave
 * que la aplicación reconoce: lo demás no es suyo.
 */

export const ORPHAN_OBJECTS = 'orphan-objects';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const HASH = '[0-9a-f]{64}';
const ATTEMPT = new RegExp(
  `^tenants/(${UUID})/documents/(${UUID})/sri-attempts/(${UUID})/(${HASH})$`,
);
const ARTIFACT = new RegExp(
  `^tenants/(${UUID})/documents/(${UUID})/([A-Z_]+)/(${HASH})$`,
);
const CERTIFICATE = new RegExp(
  `^tenants/(${UUID})/taxpayers/(${UUID})/certificates/(${UUID})/(${HASH})$`,
);

type Parsed = {
  key: string;
  table: 'artifact' | 'certificate' | 'attempt';
  parts: [string, string, string, string];
};

function parse(key: string): Parsed | null {
  // El intento va primero: su clave también encaja en la forma general de documento.
  for (const [table, pattern] of [
    ['attempt', ATTEMPT],
    ['artifact', ARTIFACT],
    ['certificate', CERTIFICATE],
  ] as const) {
    const match = pattern.exec(key);
    if (match !== null)
      return {
        key,
        table,
        parts: [match[1]!, match[2]!, match[3]!, match[4]!],
      };
  }
  return null;
}

export class OrphanObjects {
  private readonly logger = new Logger(OrphanObjects.name);

  constructor(
    private readonly db: Kysely<DB>,
    private readonly objects: ObjectStore,
    private readonly minAgeMs: number,
    private readonly pageSize = 1000,
  ) {}

  /** Recorre el bucket por páginas y borra los huérfanos más viejos que el plazo. Devuelve cuántos borró. */
  async sweep(now: Date): Promise<number> {
    return (await this.sweepUntil(now, Infinity, null)).deleted;
  }

  /**
   * Como `sweep`, pero desde la clave `after` y parando entre páginas al pasar `deadline` (epoch ms). `next` es la
   * clave desde la que seguir, o null si el recorrido terminó.
   */
  async sweepUntil(
    now: Date,
    deadline: number,
    after: string | null,
  ): Promise<{ deleted: number; next: string | null }> {
    const cutoff = now.getTime() - this.minAgeMs;
    let deleted = 0;
    let cursor = after ?? undefined;
    do {
      const page = await this.objects.list(
        TENANTS_PREFIX,
        cursor,
        this.pageSize,
      );
      const candidates = page.keys
        .filter((object) => object.lastModified.getTime() < cutoff)
        .map((object) => parse(object.key))
        .filter((parsed): parsed is Parsed => parsed !== null);
      // Primero un filtro por página; después, clave a clave y con la clave bloqueada, la comprobación que cuenta: una
      // escritura en curso que vuelve a subir la misma clave hace esperar al borrado hasta confirmarse (object-lock.ts).
      const referenced = await this.referenced(this.db, candidates);
      for (const candidate of candidates) {
        if (referenced.has(candidate.key)) continue;
        if (await this.deleteIfOrphan(candidate)) deleted++;
      }
      cursor = page.next ?? undefined;
      if (cursor !== undefined && Date.now() >= deadline)
        return { deleted, next: cursor };
    } while (cursor !== undefined);
    return { deleted, next: null };
  }

  /** La pasada programada del worker: un fallo se registra y espera a la siguiente. */
  async scheduled(): Promise<void> {
    try {
      const deleted = await this.sweep(new Date());
      if (deleted > 0)
        this.logger.log(
          `Limpieza del bucket: ${deleted} objetos huérfanos borrados`,
        );
    } catch (error) {
      this.logger.warn(`La limpieza del bucket falló: ${describeError(error)}`);
    }
  }

  /** Borra el objeto si, con su clave bloqueada, ninguna fila lo referencia. */
  private deleteIfOrphan(candidate: Parsed): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await lockObjectKey(trx, candidate.key);
      if ((await this.referenced(trx, [candidate])).size > 0) return false;
      await this.objects.delete(candidate.key);
      return true;
    });
  }

  /** De esas claves, las que alguna fila referencia (por sus columnas y su huella, con el índice de cada tabla). */
  private async referenced(
    db: Kysely<DB> | Transaction<DB>,
    candidates: Parsed[],
  ): Promise<Set<string>> {
    const found = new Set<string>();
    const of = (table: Parsed['table']) =>
      candidates.filter((candidate) => candidate.table === table);
    const column = (rows: Parsed[], index: number) =>
      rows.map((row) => row.parts[index]!);
    const artifacts = of('artifact');
    if (artifacts.length > 0) {
      const rows = await sql<{ i: number }>`
        SELECT k.i FROM unnest(CAST(${column(artifacts, 0)} AS uuid[]), CAST(${column(artifacts, 1)} AS uuid[]),
                               CAST(${column(artifacts, 2)} AS text[]), CAST(${column(artifacts, 3)} AS text[]))
                        WITH ORDINALITY AS k(tenant_id, document_id, kind, sha256, i)
         WHERE EXISTS (SELECT 1 FROM document_artifacts a
                        WHERE a.document_id = k.document_id AND a.kind = k.kind
                          AND a.tenant_id = k.tenant_id AND a.sha256 = k.sha256)`.execute(
        db,
      );
      for (const row of rows.rows) found.add(artifacts[Number(row.i) - 1]!.key);
    }
    const certificates = of('certificate');
    if (certificates.length > 0) {
      const rows = await sql<{ i: number }>`
        SELECT k.i FROM unnest(CAST(${column(certificates, 0)} AS uuid[]), CAST(${column(certificates, 1)} AS uuid[]),
                               CAST(${column(certificates, 2)} AS uuid[]), CAST(${column(certificates, 3)} AS text[]))
                        WITH ORDINALITY AS k(tenant_id, taxpayer_id, id, sha256, i)
         WHERE EXISTS (SELECT 1 FROM certificates c
                        WHERE c.id = k.id AND c.tenant_id = k.tenant_id AND c.taxpayer_id = k.taxpayer_id
                          AND c.encrypted_p12_sha256 = k.sha256)`.execute(db);
      for (const row of rows.rows)
        found.add(certificates[Number(row.i) - 1]!.key);
    }
    const attempts = of('attempt');
    if (attempts.length > 0) {
      const rows = await sql<{ i: number }>`
        SELECT k.i FROM unnest(CAST(${column(attempts, 0)} AS uuid[]), CAST(${column(attempts, 1)} AS uuid[]),
                               CAST(${column(attempts, 2)} AS uuid[]), CAST(${column(attempts, 3)} AS text[]))
                        WITH ORDINALITY AS k(tenant_id, document_id, id, sha256, i)
         WHERE EXISTS (SELECT 1 FROM sri_attempts t
                        WHERE t.id = k.id AND t.tenant_id = k.tenant_id AND t.document_id = k.document_id
                          AND t.response_sha256 = k.sha256)`.execute(db);
      for (const row of rows.rows) found.add(attempts[Number(row.i) - 1]!.key);
    }
    return found;
  }
}
