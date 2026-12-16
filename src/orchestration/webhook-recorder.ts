import type { Transaction } from 'kysely';
import type { DB } from '../database/schema.js';

/**
 * Aviso de que un comprobante llegó a un estado que los webhooks anuncian (RECEIVED, RETURNED, AUTHORIZED y
 * NOT_AUTHORIZED). Se llama dentro de la transacción del cambio, como en Java. La implementación es
 * SqlWebhookRecorder (src/webhook), que WebhookModule provee como WEBHOOK_RECORDER.
 */
export interface WebhookRecorder {
  stateReached(trx: Transaction<DB>, tenantId: string, documentId: string, state: string): Promise<void>;

  /** Aviso de que salió un correo de entrega del comprobante, en la transacción que lo anota. */
  delivered(trx: Transaction<DB>, tenantId: string, documentId: string): Promise<void>;
}

export const WEBHOOK_RECORDER = Symbol('WEBHOOK_RECORDER');
