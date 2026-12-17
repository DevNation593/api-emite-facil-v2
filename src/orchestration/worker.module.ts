import { type DynamicModule, Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { DeliveryModule } from '../delivery/delivery.module.js';
import { DeliveryService } from '../delivery/delivery.service.js';
import { DeliveryWorker } from '../delivery/delivery-worker.js';
import { DueDeliveryScheduler } from '../delivery/due-delivery-scheduler.js';
import { AuthPurge } from '../identity/auth-purge.js';
import { RabbitConnection, RabbitModule } from '../infrastructure/rabbit.module.js';
import { ArtifactIntegrityVerifier } from '../storage/artifact-integrity-verifier.js';
import { FileRelocation } from '../storage/file-relocation.js';
import { OrphanObjects } from '../storage/orphan-objects.js';
import { StorageModule } from '../storage/storage.module.js';
import { DueWebhookScheduler } from '../webhook/due-webhook-scheduler.js';
import { WebhookDeliveryService } from '../webhook/webhook-delivery.service.js';
import { WebhookHistoryPurge } from '../webhook/webhook-history-purge.js';
import { WebhookModule } from '../webhook/webhook.module.js';
import { WebhookWorker } from '../webhook/webhook-worker.js';
import { DocumentPipeline } from './document-pipeline.js';
import { DocumentWorker } from './document-worker.js';
import { DueDocumentScheduler } from './due-document-scheduler.js';
import { FixedDelayScheduler, type ScheduledTask } from './fixed-delay-scheduler.js';
import { OrchestrationModule } from './orchestration.module.js';
import { OutboxRelay } from './outbox-relay.js';
import { periodicTasks, type WorkerPeriodicTask } from './periodic-tasks.js';
import { WORKER_TICK, WorkerSchedule } from './worker-schedule.js';

/**
 * El trabajo en segundo plano de la instancia (EINVOICE_WORKER_ENABLED, por defecto true). Con
 * false la instancia solo atiende la API y sus tareas no existen: los consumidores de comprobantes, de
 * entregas y de avisos, el latido que encola los vencidos y publica el outbox, y las purgas de la cuenta y del
 * historial de avisos.
 */
@Module({})
export class WorkerModule {
  static register(workerEnabled: boolean): DynamicModule {
    if (!workerEnabled) return { module: WorkerModule };
    return {
      module: WorkerModule,
      imports: [DatabaseModule, RabbitModule, OrchestrationModule, DeliveryModule, WebhookModule, StorageModule],
      providers: [
        { provide: AuthPurge, useFactory: (db: Kysely<DB>) => new AuthPurge(db), inject: [DATABASE] },
        {
          provide: WorkerSchedule,
          useFactory: (
            due: DueDocumentScheduler,
            dueDeliveries: DueDeliveryScheduler,
            dueWebhooks: DueWebhookScheduler,
            relay: OutboxRelay,
          ) => new WorkerSchedule(due, dueDeliveries, dueWebhooks, relay),
          inject: [DueDocumentScheduler, DueDeliveryScheduler, DueWebhookScheduler, OutboxRelay],
        },
        {
          provide: DocumentWorker,
          useFactory: (rabbit: RabbitConnection, pipeline: DocumentPipeline, config: AppConfig) =>
            new DocumentWorker(rabbit, pipeline, config.worker.maxConsumers),
          inject: [RabbitConnection, DocumentPipeline, APP_CONFIG],
        },
        {
          provide: DeliveryWorker,
          useFactory: (rabbit: RabbitConnection, deliveries: DeliveryService, config: AppConfig) =>
            new DeliveryWorker(rabbit, deliveries, config.worker.maxConsumers),
          inject: [RabbitConnection, DeliveryService, APP_CONFIG],
        },
        {
          provide: WebhookWorker,
          useFactory: (rabbit: RabbitConnection, webhooks: WebhookDeliveryService, config: AppConfig) =>
            new WebhookWorker(rabbit, webhooks, config.worker.maxConsumers),
          inject: [RabbitConnection, WebhookDeliveryService, APP_CONFIG],
        },
        {
          provide: FixedDelayScheduler,
          useFactory: (
            authPurge: AuthPurge,
            schedule: WorkerSchedule,
            webhookPurge: WebhookHistoryPurge,
            integrity: ArtifactIntegrityVerifier,
            relocation: FileRelocation,
            orphans: OrphanObjects,
            config: AppConfig,
          ) => {
            const toScheduled = (task: WorkerPeriodicTask): ScheduledTask => ({
              name: task.name,
              intervalMs: task.intervalMs,
              ...(task.initialDelayMs === undefined ? {} : { initialDelayMs: task.initialDelayMs }),
              run: async () => {
                await task.run(Infinity, null);
              },
            });
            const [authPurgeTask, ...others] = periodicTasks(
              { authPurge, webhookPurge, integrity, relocation, orphans },
              config,
            ).map(toScheduled);
            // La purga de la cuenta, el latido (encola los vencidos y publica el outbox; un fallo se registra y
            // espera al siguiente latido) y el resto de tareas periódicas.
            return new FixedDelayScheduler([
              authPurgeTask!,
              { name: WORKER_TICK, intervalMs: config.worker.pollIntervalMs, run: () => schedule.tick() },
              ...others,
            ]);
          },
          inject: [
            AuthPurge,
            WorkerSchedule,
            WebhookHistoryPurge,
            ArtifactIntegrityVerifier,
            FileRelocation,
            OrphanObjects,
            APP_CONFIG,
          ],
        },
      ],
    };
  }
}
