import { Logger } from '@nestjs/common';
import type { DueDeliveryScheduler } from '../../../src/delivery/due-delivery-scheduler.js';
import type { DueDocumentScheduler } from '../../../src/orchestration/due-document-scheduler.js';
import type { OutboxRelay } from '../../../src/orchestration/outbox-relay.js';
import { WorkerSchedule } from '../../../src/orchestration/worker-schedule.js';
import type { DueWebhookScheduler } from '../../../src/webhook/due-webhook-scheduler.js';

// De orchestration/WorkerScheduleTest.java.
function parts() {
  const calls: string[] = [];
  const due = { enqueueDue: async () => calls.push('comprobantes') } as unknown as DueDocumentScheduler;
  const dueDeliveries = { enqueueDue: async () => calls.push('entregas') } as unknown as DueDeliveryScheduler;
  const dueWebhooks = { enqueueDue: async () => calls.push('avisos') } as unknown as DueWebhookScheduler;
  let published = 0;
  const relay = {
    publishPending: async () => {
      calls.push('outbox');
      return published++ === 0 ? 3 : 0;
    },
  } as unknown as OutboxRelay;
  return { calls, due, dueDeliveries, dueWebhooks, relay };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('encola los comprobantes, las entregas y los avisos vencidos y publica mientras haya eventos', async () => {
  const { calls, due, dueDeliveries, dueWebhooks, relay } = parts();

  await new WorkerSchedule(due, dueDeliveries, dueWebhooks, relay).tick();

  expect(calls).toEqual(['comprobantes', 'entregas', 'avisos', 'outbox', 'outbox']);
});

it('un fallo se registra y espera al siguiente latido', async () => {
  const { calls, due, dueWebhooks, relay } = parts();
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const broken = {
    enqueueDue: () => Promise.reject(new Error('la base no responde')),
  } as unknown as DueDeliveryScheduler;

  await expect(new WorkerSchedule(due, broken, dueWebhooks, relay).tick()).resolves.toBeUndefined();

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('El latido del worker falló'));
  expect(calls).toEqual(['comprobantes']);
});

it('aFailingWebhookSchedulerDoesNotStopTheRest', async () => {
  const { calls, due, dueDeliveries, relay } = parts();
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const broken = {
    enqueueDue: () => Promise.reject(new Error('la tabla de avisos no responde')),
  } as unknown as DueWebhookScheduler;

  await new WorkerSchedule(due, dueDeliveries, broken, relay).tick();

  // Los avisos son un añadido: si fallan, el comprobante sigue su camino ante el SRI.
  expect(calls).toEqual(['comprobantes', 'entregas', 'outbox', 'outbox']);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('No se pudieron encolar los avisos vencidos'));
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('El latido del worker falló'));
});
