import { type Kysely, sql } from 'kysely';
import type { DB } from '../database/schema.js';

/**
 * Reclamo atómico de tareas periódicas: varias instancias pueden recibir el tick a la vez y solo una
 * ejecuta cada tarea por intervalo. Un reclamo vencido (la instancia murió) lo puede retomar otra.
 */
export class ScheduledTaskRuns {
  constructor(private readonly db: Kysely<DB>) {}

  /** Devuelve el cursor pendiente (o null) si reclamó la tarea; null si no le toca o ya está reclamada. */
  async claim(name: string, intervalMs: number, leaseMs: number): Promise<{ cursor: string | null } | null> {
    await sql`INSERT INTO scheduled_task_runs (name) VALUES (${name}) ON CONFLICT DO NOTHING`.execute(this.db);
    const result = await sql<{ cursor: string | null }>`
      UPDATE scheduled_task_runs
         SET claimed_until = now() + ${leaseMs} * interval '1 millisecond'
       WHERE name = ${name}
         AND (claimed_until IS NULL OR claimed_until <= now())
         AND (cursor IS NOT NULL
              OR last_completed_at IS NULL
              OR last_completed_at <= now() - ${intervalMs} * interval '1 millisecond')
   RETURNING cursor`.execute(this.db);
    const row = result.rows[0];
    return row ? { cursor: row.cursor } : null;
  }

  /** Con null cierra la pasada; con un valor guarda el cursor para la siguiente. Libera el reclamo. */
  async finish(name: string, cursor: string | null): Promise<void> {
    if (cursor === null) {
      await sql`UPDATE scheduled_task_runs
                   SET last_completed_at = now(), cursor = NULL, claimed_until = NULL
                 WHERE name = ${name}`.execute(this.db);
    } else {
      await sql`UPDATE scheduled_task_runs SET cursor = ${cursor}, claimed_until = NULL
                 WHERE name = ${name}`.execute(this.db);
    }
  }
}
