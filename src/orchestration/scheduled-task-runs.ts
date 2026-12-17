import { type Kysely, sql } from 'kysely';
import type { DB } from '../database/schema.js';

/** Una tarea reclamada. */
export interface TaskClaim {
  /** Punto desde el que seguir, o null si la pasada empieza de cero. */
  cursor: string | null;
  /**
   * El plazo concedido, tal como lo escribe la base (con microsegundos, que un Date perdería). Identifica este reclamo:
   * otro solo puede tomar la tarea cuando ese plazo ya pasó, así que el suyo siempre es posterior.
   */
  claimedUntil: string;
}

/**
 * Reclamo atómico de tareas periódicas: varias instancias pueden recibir el tick a la vez y solo una
 * ejecuta cada tarea por intervalo. Un reclamo vencido (la instancia murió) lo puede retomar otra.
 */
export class ScheduledTaskRuns {
  constructor(private readonly db: Kysely<DB>) {}

  /** Devuelve el reclamo si la tarea le toca y nadie la tiene; null si no. */
  async claim(name: string, intervalMs: number, leaseMs: number): Promise<TaskClaim | null> {
    await sql`INSERT INTO scheduled_task_runs (name) VALUES (${name}) ON CONFLICT DO NOTHING`.execute(this.db);
    const result = await sql<{ cursor: string | null; claimed_until: string }>`
      UPDATE scheduled_task_runs
         SET claimed_until = now() + ${leaseMs} * interval '1 millisecond'
       WHERE name = ${name}
         AND (claimed_until IS NULL OR claimed_until <= now())
         AND (cursor IS NOT NULL
              OR last_completed_at IS NULL
              OR last_completed_at <= now() - ${intervalMs} * interval '1 millisecond')
   RETURNING cursor, claimed_until::text AS claimed_until`.execute(this.db);
    const row = result.rows[0];
    return row ? { cursor: row.cursor, claimedUntil: row.claimed_until } : null;
  }

  /**
   * Con null cierra la pasada; con un valor guarda el cursor para la siguiente. Libera el reclamo. Si el reclamo venció
   * y otra instancia tomó la tarea, no escribe nada y devuelve false: la tarea ya es de la otra.
   */
  async finish(name: string, claimedUntil: string, cursor: string | null): Promise<boolean> {
    const completed = cursor === null ? sql`last_completed_at = now(),` : sql``;
    const result = await sql`
      UPDATE scheduled_task_runs SET ${completed} cursor = ${cursor}, claimed_until = NULL
       WHERE name = ${name} AND claimed_until = CAST(${claimedUntil} AS timestamptz)`.execute(this.db);
    return Number(result.numAffectedRows ?? 0) === 1;
  }
}
