import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import type { DB } from '../database/schema.js';
import { describeError } from '../orchestration/fixed-delay-scheduler.js';

/**
 * Cada cuánto corre la purga. Es un valor fijo: ningún despliegue necesita cambiarlo.
 */
export const AUTH_PURGE_INTERVAL_MS = 3_600_000;

/** Filas por sentencia: cada lote se confirma solo y no retiene bloqueos mucho rato. */
const BATCH = 1000;

/**
 * Borra, en el worker (o en el tick) y cada hora, las sesiones y los enlaces de correo que vencieron hace más de
 * una semana: ya no sirven y solo quedan para mirar qué pasó en los últimos días.
 */
export class AuthPurge {
  private readonly logger = new Logger(AuthPurge.name);

  constructor(private readonly db: Kysely<DB>) {}

  /** Borra por lotes hasta que no quede nada vencido, o hasta pasar `deadline` (epoch ms). */
  async purge(deadline = Infinity): Promise<void> {
    try {
      // Los tokens de renovación caen con su sesión (ON DELETE CASCADE).
      const deletedSessions = await this.purgeTable('auth_sessions', deadline);
      const deletedLinks = await this.purgeTable('user_tokens', deadline);
      if (deletedSessions + deletedLinks > 0) {
        this.logger.log(
          `Autenticación: ${deletedSessions} sesiones y ${deletedLinks} enlaces vencidos borrados`,
        );
      }
    } catch (error) {
      // Base no disponible: la siguiente pasada lo vuelve a intentar.
      this.logger.warn(`La purga de sesiones vencidas falló: ${describeError(error)}`);
    }
  }

  private async purgeTable(table: 'auth_sessions' | 'user_tokens', deadline: number): Promise<number> {
    let total = 0;
    let deleted: number;
    do {
      const result = await sql`
        DELETE FROM ${sql.table(table)} WHERE id IN (
         SELECT id FROM ${sql.table(table)} WHERE expires_at < now() - interval '7 days' LIMIT ${BATCH})`.execute(this.db);
      deleted = Number(result.numAffectedRows ?? 0);
      total += deleted;
    } while (deleted === BATCH && Date.now() < deadline);
    return total;
  }
}
