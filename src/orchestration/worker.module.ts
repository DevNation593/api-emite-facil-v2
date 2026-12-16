import { type DynamicModule, Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { DeliveryModule } from '../delivery/delivery.module.js';
import { DeliveryService } from '../delivery/delivery.service.js';
import { DeliveryWorker } from '../delivery/delivery-worker.js';
import { DueDeliveryScheduler } from '../delivery/due-delivery-scheduler.js';
import { AUTH_PURGE_INTERVAL_MS, AuthPurge } from '../identity/auth-purge.js';
import { RabbitConnection, RabbitModule } from '../infrastructure/rabbit.module.js';
import { ARTIFACT_INTEGRITY, ArtifactIntegrityVerifier } from '../storage/artifact-integrity-verifier.js';
import { StorageModule } from '../storage/storage.module.js';
import { DueWebhookScheduler } from '../webhook/due-webhook-scheduler.js';
import { WebhookDeliveryService } from '../webhook/webhook-delivery.service.js';
import { WEBHOOK_PURGE, WebhookHistoryPurge } from '../webhook/webhook-history-purge.js';
import { WebhookModule } from '../webhook/webhook.module.js';
import { WebhookWorker } from '../webhook/webhook-worker.js';
import { DocumentPipeline } from './document-pipeline.js';
import { DocumentWorker } from './document-worker.js';
import { DueDocumentScheduler } from './due-document-scheduler.js';
import { FixedDelayScheduler } from './fixed-delay-scheduler.js';
import { OrchestrationModule } from './orchestration.module.js';
import { OutboxRelay } from './outbox-relay.js';
import { WORKER_TICK, WorkerSchedule } from './worker-schedule.js';

/**
 * El trabajo en segundo plano de la instancia (EINVOICE_WORKER_ENABLED, por defecto true). Con
 * false la instancia solo atiende la API y sus tareas no existen, como los
 * `@ConditionalOnProperty(einvoice.worker.enabled)` de Java: los consumidores de comprobantes, de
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
            config: AppConfig,
          ) =>
            new FixedDelayScheduler([
              {
                name: 'auth-purge',
                intervalMs: AUTH_PURGE_INTERVAL_MS,
                run: () => authPurge.purge(),
              },
              {
                // Encola los vencidos y publica el outbox; un fallo se registra y espera al siguiente latido.
                name: WORKER_TICK,
                intervalMs: config.worker.pollIntervalMs,
                run: () => schedule.tick(),
              },
              {
                // El historial de avisos, cada hora (WebhookPurgeSchedule de Java): la primera pasada tras un intervalo.
                name: WEBHOOK_PURGE,
                initialDelayMs: config.webhooks.purgeIntervalMs,
                intervalMs: config.webhooks.purgeIntervalMs,
                run: () => webhookPurge.scheduled(),
              },
              {
                // La huella de los artefactos, por lotes (IntegritySchedule de Java). Una pasada larga solo retrasa
                // su propia siguiente: cada tarea lleva su propio temporizador.
                name: ARTIFACT_INTEGRITY,
                initialDelayMs: config.integrity.initialDelayMs,
                intervalMs: config.integrity.intervalMs,
                run: () => integrity.scheduled(config.integrity.batchSize),
              },
            ]),
          inject: [AuthPurge, WorkerSchedule, WebhookHistoryPurge, ArtifactIntegrityVerifier, APP_CONFIG],
        },
      ],
    };
  }
}
