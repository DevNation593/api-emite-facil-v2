import { type Kysely, sql } from 'kysely';
import type { OutboxWriter } from '../billing/outbox-writer.js';
import { REDELIVERY_LEASE_MS } from '../config/app-config.js';
import type { DB } from '../database/schema.js';

/*
 * Devuelve a la cola de avisos los comprobantes con un aviso cuyo siguiente intento ya venció:
 * los recién anotados, los reintentos y los envíos que se quedaron sin resultado.
 */

export const WEBHOOK_DUE = 'WEBHOOK_DUE';

/** Un aviso de prueba vencido: el agregado es la suscripción, porque no hay comprobante. */
export const WEBHOOK_TEST = 'WEBHOOK_TEST';

const BATCH = 100;

/** Acota el encolado a una empresa y un agregado: el comprobante, o la suscripción de un aviso de prueba. */
export interface DueScope {
  tenantId: string;
  aggregateId: string;
}

export class DueWebhookScheduler {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly outbox: OutboxWriter,
    private readonly enabled: boolean,
    private readonly redeliveryLeaseMs: number = REDELIVERY_LEASE_MS,
  ) {}

  /** Un evento por comprobante con avisos vencidos, y uno por suscripción con un aviso de prueba vencido. */
  async enqueueDue(scope?: DueScope): Promise<number> {
    if (!this.enabled) return 0;
    // Con ámbito (trabajo en segundo plano tras una petición) solo se tocan los avisos de esa empresa y ese agregado.
    const only =
      scope === undefined
        ? sql``
        : sql`AND tenant_id = ${scope.tenantId}
              AND (document_id = ${scope.aggregateId}
                   OR (document_id IS NULL AND subscription_id = ${scope.aggregateId}))`;
    return this.db.transaction().execute(async (trx) => {
      // El plazo nuevo es una red de seguridad: si el mensaje se pierde, el aviso vuelve a salir.
      const due = (
        await sql<{ tenant_id: string; document_id: string | null; subscription_id: string }>`
          UPDATE webhook_deliveries
          SET next_attempt_at = now() + make_interval(secs => CAST(${this.redeliveryLeaseMs / 1000} AS double precision))
          WHERE id IN (SELECT id FROM webhook_deliveries WHERE next_attempt_at <= now() ${only}
           ORDER BY next_attempt_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING tenant_id, document_id, subscription_id`.execute(trx)
      ).rows;
      // Por agregado y tipo, en el orden en que salieron.
      const events = new Map<string, { tenantId: string; aggregateId: string; eventType: string }>();
      for (const row of due) {
        const event =
          row.document_id !== null
            ? { tenantId: row.tenant_id, aggregateId: row.document_id, eventType: WEBHOOK_DUE }
            : { tenantId: row.tenant_id, aggregateId: row.subscription_id, eventType: WEBHOOK_TEST };
        events.set(`${event.tenantId}|${event.aggregateId}|${event.eventType}`, event);
      }
      for (const { tenantId, aggregateId, eventType } of events.values()) {
        const identifiers: Record<string, string> = {
          [eventType === WEBHOOK_DUE ? 'documentId' : 'subscriptionId']: aggregateId,
        };
        await this.outbox.write(trx, tenantId, aggregateId, eventType, identifiers);
      }
      return events.size;
    });
  }
}
