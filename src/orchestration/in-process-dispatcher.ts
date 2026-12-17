import { Logger } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';
import { runWithContext } from '../common/request-context.js';
import type { DB } from '../database/schema.js';
import { describeError } from './fixed-delay-scheduler.js';
import { routingKey, WEBHOOK_EVENT_PREFIX } from './messaging.js';

/*
 * Despachador del outbox en proceso: reclama los eventos pendientes y llama directamente a los manejadores que en
 * modo worker consumen RabbitMQ, sin broker de por medio. Es lo que usa la API desplegada sin worker continuo.
 *
 * Un evento reclamado queda marcado como despachado. Si su manejador falla, no se reintenta aquí: los
 * planificadores de vencidos vuelven a encolar lo que siga pendiente. Un evento que no llegó a empezar por falta de
 * tiempo se devuelve al outbox para que lo reclame el siguiente tick.
 *
 * En modo worker los avisos tienen su propia cola para que un receptor lento no frene lo demás. Aquí todo va en serie:
 * los avisos solo se reclaman cuando no queda ningún otro evento.
 */

const BATCH = 50;

export interface ClaimedEvent {
  id: string;
  tenantId: string;
  aggregateId: string;
  eventType: string;
}

/** Manejador por routing key (`ISSUE_ROUTING_KEY`, `DELIVER_ROUTING_KEY`, `WEBHOOK_ROUTING_KEY`). */
export type EventHandlers = Record<
  string,
  /** `deadline` (epoch ms): el manejador que hace varias llamadas externas no debe empezar una que no quepa. */
  (event: ClaimedEvent, deadline: number) => Promise<void>
>;

/** Acota el reclamo a una empresa y un agregado suyo. */
export interface DispatchScope {
  tenantId: string;
  aggregateId: string;
}

interface ClaimedRow {
  id: string;
  tenant_id: string;
  aggregate_id: string;
  event_type: string;
}

interface RunResult {
  done: number;
  notStarted: ClaimedEvent[];
}

export class InProcessDispatcher {
  private readonly logger = new Logger(InProcessDispatcher.name);

  constructor(
    private readonly db: Kysely<DB>,
    private readonly handlers: EventHandlers,
    /** Margen mínimo para empezar un manejador: `sri.connectTimeoutMs + sri.readTimeoutMs`. */
    private readonly minStartMs: number,
  ) {}

  /**
   * Reclama (marca dispatched_at) hasta `limit` eventos pendientes, solo de esa empresa y ese agregado si se indica.
   * Un lote nunca mezcla: trae avisos solo si no hay nada más pendiente.
   */
  async claim(limit: number, scope?: DispatchScope): Promise<ClaimedEvent[]> {
    const others = await this.claimBatch(limit, false, scope);
    return others.length > 0 ? others : this.claimBatch(limit, true, scope);
  }

  private async claimBatch(
    limit: number,
    webhooks: boolean,
    scope?: DispatchScope,
  ): Promise<ClaimedEvent[]> {
    // Una sola sentencia; SKIP LOCKED: reclamos concurrentes obtienen conjuntos disjuntos.
    const only =
      scope === undefined
        ? sql``
        : sql`AND tenant_id = ${scope.tenantId} AND aggregate_id = ${scope.aggregateId}`;
    const { rows } = await sql<ClaimedRow>`
      UPDATE outbox_events SET dispatched_at = now()
      WHERE id IN (
        SELECT id FROM outbox_events
        WHERE dispatched_at IS NULL
          AND starts_with(event_type, ${WEBHOOK_EVENT_PREFIX}) = ${webhooks} ${only}
        ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id, tenant_id, aggregate_id, event_type`.execute(this.db);
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
    }));
  }

  /** Ejecuta los reclamados, uno por (routing key, agregado), sin empezar ninguno con menos de minStartMs. */
  async run(events: ClaimedEvent[], deadline: number): Promise<number> {
    return (await this.execute(events, deadline)).done;
  }

  /** claim + run por lotes de 50 hasta no quedar eventos o tiempo. Devuelve cuántos manejadores ejecutó. */
  async dispatchPending(
    deadline: number,
    scope?: DispatchScope,
  ): Promise<number> {
    let total = 0;
    while (deadline - Date.now() >= this.minStartMs) {
      const events = await this.claim(BATCH, scope);
      if (events.length === 0) break;
      const { done, notStarted } = await this.execute(events, deadline);
      total += done;
      if (notStarted.length > 0) {
        await this.release(notStarted);
        break;
      }
    }
    return total;
  }

  private async execute(
    events: ClaimedEvent[],
    deadline: number,
  ): Promise<RunResult> {
    // Un manejador por (routing key, agregado): el pipeline decide qué hacer según el estado del documento.
    const groups = new Map<string, ClaimedEvent[]>();
    for (const event of events) {
      const key = `${routingKey(event.eventType)}|${event.aggregateId}`;
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [event]);
      else group.push(event);
    }
    let done = 0;
    const notStarted: ClaimedEvent[] = [];
    for (const group of groups.values()) {
      if (deadline - Date.now() < this.minStartMs) {
        notStarted.push(...group);
        continue;
      }
      if (await this.handle(group[0]!, deadline)) done++;
    }
    return { done, notStarted };
  }

  /** Corre el manejador del evento; devuelve si terminó bien. Un fallo se registra sin el cuerpo del evento. */
  private async handle(
    event: ClaimedEvent,
    deadline: number,
  ): Promise<boolean> {
    const handler = this.handlers[routingKey(event.eventType)];
    if (handler === undefined) {
      this.logger.error(
        `El evento ${event.id} (${event.eventType}) no tiene manejador`,
      );
      return false;
    }
    try {
      await runWithContext(
        { correlationId: event.id, documentId: event.aggregateId },
        () => handler(event, deadline),
      );
      return true;
    } catch (error) {
      this.logger.warn(
        `El evento ${event.id} (${event.eventType}) del agregado ${event.aggregateId} falló: ${describeError(error)}`,
      );
      return false;
    }
  }

  /** Devuelve al outbox los eventos reclamados que no llegaron a empezar. */
  private async release(events: ClaimedEvent[]): Promise<void> {
    await sql`UPDATE outbox_events SET dispatched_at = NULL WHERE id = ANY(${events.map((e) => e.id)}::uuid[])`.execute(
      this.db,
    );
  }
}
