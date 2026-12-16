import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { DB } from '../database/schema.js';
import type { WebhookRecorder } from '../orchestration/webhook-recorder.js';

/**
 * Anota los avisos que hay que dar cuando a un comprobante le pasa algo, en la misma transacción que lo cambia, como
 * webhook/WebhookRecorder.java: si el cambio se guarda, el aviso queda pendiente; si no, no. Un aviso por cada
 * suscripción activa de la empresa que pidió ese tipo de evento, todos con el mismo identificador.
 */
export class SqlWebhookRecorder implements WebhookRecorder {
  constructor(private readonly enabled: boolean) {}

  /** El comprobante llegó a ese estado. Los estados que no se anuncian se ignoran. */
  async stateReached(trx: Transaction<DB>, tenantId: string, documentId: string, state: string): Promise<void> {
    const eventType = EVENT_BY_STATE.get(state);
    if (eventType !== undefined) await this.record(trx, tenantId, documentId, eventType, state);
  }

  /** Salió un correo de entrega del comprobante (que para entonces está autorizado). */
  async delivered(trx: Transaction<DB>, tenantId: string, documentId: string): Promise<void> {
    await this.record(trx, tenantId, documentId, 'document.delivered', 'AUTHORIZED');
  }

  private async record(
    trx: Transaction<DB>,
    tenantId: string,
    documentId: string,
    eventType: string,
    state: string,
  ): Promise<void> {
    // Propagation.MANDATORY de Java: el aviso solo existe si se guarda el cambio que anuncia.
    if (!trx.isTransaction) throw new Error('El aviso se anota dentro de la transacción del cambio');
    if (!this.enabled) return;
    await sql`
      INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, document_id,
       document_state, next_attempt_at)
      SELECT s.tenant_id, s.id, ${randomUUID()}, ${eventType}, ${documentId}, ${state}, now()
        FROM webhook_subscriptions s
       WHERE s.tenant_id = ${tenantId} AND s.status = 'ACTIVE' AND CAST(${eventType} AS text) = ANY (s.event_types)`.execute(
      trx,
    );
  }
}

const EVENT_BY_STATE: ReadonlyMap<string, string> = new Map([
  ['RECEIVED', 'document.received'],
  ['AUTHORIZED', 'document.authorized'],
  ['RETURNED', 'document.rejected'],
  ['NOT_AUTHORIZED', 'document.rejected'],
]);
