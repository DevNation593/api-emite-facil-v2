import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';

/*
 * Borra del historial los avisos ya entregados o fallidos más antiguos que la retención.
 * Los pendientes y en curso no se tocan, por antiguos que sean: siguen
 * reintentándose. Borrar no deja auditoría: el historial de avisos es operativo, no fiscal.
 */

const BATCH = 1000;

export const WEBHOOK_PURGE = 'webhook-purge';

export class WebhookHistoryPurge {
  private readonly logger = new Logger(WebhookHistoryPurge.name);

  constructor(
    private readonly db: Kysely<DB>,
    private readonly retentionMs: number,
  ) {}

  /** Borra por lotes hasta que no quede nada vencido, o hasta pasar `deadline` (epoch ms), y devuelve cuántos borró. */
  async purge(deadline = Infinity): Promise<number> {
    let total = 0;
    let deleted: number;
    do {
      // Lotes cortos, cada uno en su propia sentencia: no retiene bloqueos sobre la tabla mucho rato.
      // Un aviso bloqueado (un reintento manual lo está pasando a PENDING) se salta, y el estado se vuelve a
      // comprobar en el DELETE: lo que deja de estar terminado no se borra aunque la subconsulta lo eligiera.
      const result = await sql`
        DELETE FROM webhook_deliveries WHERE status IN ('SENT', 'FAILED') AND id IN (
         SELECT id FROM webhook_deliveries
          WHERE status IN ('SENT', 'FAILED')
            AND occurred_at < now() - make_interval(secs => CAST(${Math.floor(this.retentionMs / 1000)} AS double precision))
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)`.execute(this.db);
      deleted = Number(result.numAffectedRows ?? 0);
      total += deleted;
    } while (deleted === BATCH && Date.now() < deadline);
    return total;
  }

  /** La pasada programada del worker: un fallo se registra y espera a la siguiente. */
  async scheduled(): Promise<void> {
    try {
      const deleted = await this.purge();
      if (deleted > 0)
        this.logger.log(
          `Historial de avisos: ${deleted} avisos antiguos borrados`,
        );
    } catch (error) {
      // Base no disponible: la siguiente pasada lo vuelve a intentar.
      this.logger.warn(
        `La purga del historial de avisos falló: ${describeError(error)}`,
      );
    }
  }
}
