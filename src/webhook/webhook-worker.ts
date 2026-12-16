import type { RabbitConnection } from '../infrastructure/rabbit.module.js';
import type { DocumentEvent } from '../orchestration/document-event.js';
import { WEBHOOK_QUEUE } from '../orchestration/messaging.js';
import { QueueConsumer } from '../orchestration/queue-consumer.js';
import { WEBHOOK_TEST } from './due-webhook-scheduler.js';
import type { WebhookDeliveryService } from './webhook-delivery.service.js';

/**
 * Consume la cola de avisos y envía los pendientes del comprobante, como webhook/WebhookWorker.java. Recibir dos veces
 * el mismo evento es inocuo: cada aviso se reserva antes de enviarse. Solo existe en modo worker.
 */
export class WebhookWorker extends QueueConsumer {
  constructor(
    rabbit: RabbitConnection,
    private readonly webhooks: WebhookDeliveryService,
    prefetch: number,
    retryDelaysMs?: readonly number[],
  ) {
    super(WebhookWorker.name, rabbit, WEBHOOK_QUEUE, prefetch, retryDelaysMs);
  }

  protected async process(event: DocumentEvent): Promise<string> {
    if (event.eventType === WEBHOOK_TEST) {
      // En un aviso de prueba, el agregado del evento es la suscripción.
      const sent = await this.webhooks.processTests(event.tenantId, event.documentId);
      return `Suscripción ${event.documentId}: ${sent} aviso(s) de prueba entregado(s)`;
    }
    const sent = await this.webhooks.process(event.tenantId, event.documentId);
    return `Documento ${event.documentId}: ${sent} aviso(s) entregado(s) tras el evento ${event.eventType}`;
  }
}
