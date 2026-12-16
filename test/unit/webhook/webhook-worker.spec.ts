import type { RabbitConnection } from '../../../src/infrastructure/rabbit.module.js';
import type { DocumentEvent } from '../../../src/orchestration/document-event.js';
import { WEBHOOK_DUE, WEBHOOK_TEST } from '../../../src/webhook/due-webhook-scheduler.js';
import type { WebhookDeliveryService } from '../../../src/webhook/webhook-delivery.service.js';
import { WebhookWorker } from '../../../src/webhook/webhook-worker.js';

// webhook/WebhookWorker.java: el evento de un comprobante envía sus avisos; uno de prueba, los de la suscripción.
const TENANT = '0b8a4c6e-2f1d-4e3a-9b5c-7d6e5f4a3b2c';
const AGGREGATE = '1c9b5d7f-3a2e-4f4b-8c6d-8e7f6a5b4c3d';

function worker() {
  const calls: string[] = [];
  const service = {
    process: async (tenantId: string, documentId: string) => {
      calls.push(`process ${tenantId} ${documentId}`);
      return 2;
    },
    processTests: async (tenantId: string, subscriptionId: string) => {
      calls.push(`tests ${tenantId} ${subscriptionId}`);
      return 1;
    },
  } as unknown as WebhookDeliveryService;
  const consumer = new WebhookWorker({} as RabbitConnection, service, 1);
  const handle = (eventType: string) =>
    (consumer as unknown as { process(event: DocumentEvent): Promise<string> }).process({
      eventId: null,
      tenantId: TENANT,
      documentId: AGGREGATE,
      eventType,
    });
  return { calls, handle };
}

it('un evento de comprobante envía sus avisos pendientes', async () => {
  const { calls, handle } = worker();

  expect(await handle(WEBHOOK_DUE)).toBe(`Documento ${AGGREGATE}: 2 aviso(s) entregado(s) tras el evento WEBHOOK_DUE`);

  expect(calls).toEqual([`process ${TENANT} ${AGGREGATE}`]);
});

it('en un aviso de prueba el agregado es la suscripción', async () => {
  const { calls, handle } = worker();

  expect(await handle(WEBHOOK_TEST)).toBe(`Suscripción ${AGGREGATE}: 1 aviso(s) de prueba entregado(s)`);

  expect(calls).toEqual([`tests ${TENANT} ${AGGREGATE}`]);
});
