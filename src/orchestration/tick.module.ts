import { type DynamicModule, Logger, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { type Kysely, sql } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { DeliveryModule } from '../delivery/delivery.module.js';
import { DeliveryService } from '../delivery/delivery.service.js';
import { DueDeliveryScheduler } from '../delivery/due-delivery-scheduler.js';
import { REDIS, RedisModule } from '../infrastructure/redis.module.js';
import { AuthPurge } from '../identity/auth-purge.js';
import { ArtifactIntegrityVerifier } from '../storage/artifact-integrity-verifier.js';
import { FileRelocation } from '../storage/file-relocation.js';
import { OrphanObjects } from '../storage/orphan-objects.js';
import { StorageModule } from '../storage/storage.module.js';
import { DueWebhookScheduler, WEBHOOK_TEST } from '../webhook/due-webhook-scheduler.js';
import { WebhookDeliveryService } from '../webhook/webhook-delivery.service.js';
import { WebhookHistoryPurge } from '../webhook/webhook-history-purge.js';
import { WebhookModule } from '../webhook/webhook.module.js';
import { BackgroundWork } from './background-work.js';
import { DocumentPipeline } from './document-pipeline.js';
import { DueDocumentScheduler } from './due-document-scheduler.js';
import { InProcessDispatcher } from './in-process-dispatcher.js';
import { DELIVER_ROUTING_KEY, ISSUE_ROUTING_KEY, WEBHOOK_ROUTING_KEY } from './messaging.js';
import { OrchestrationModule } from './orchestration.module.js';
import { periodicTasks } from './periodic-tasks.js';
import { ScheduledTaskRuns } from './scheduled-task-runs.js';
import { TickController } from './tick.controller.js';
import { TickGuard } from './tick-guard.js';
import { TickService } from './tick.service.js';

/**
 * El procesamiento sin worker continuo. El módulo se registra siempre y es global porque ofrece BackgroundWork a los
 * controladores (facturas, notas, reintento, entregas y avisos), que viven en módulos que se cargan siempre. Lo que
 * contiene depende del modo:
 * - con modo tick (EINVOICE_TICK_SECRET válido): la ruta y el servicio del tick, el despachador del outbox en proceso y
 *   el BackgroundWork que avanza el agregado en segundo plano;
 * - sin él: solo un BackgroundWork inerte (`after` no hace nada).
 *
 * Va aparte de OrchestrationModule porque DeliveryModule lo importa y el despachador necesita DeliveryModule.
 */
@Module({})
export class TickModule {
  static register(config: AppConfig): DynamicModule {
    const secret = config.tick.secret;
    if (secret === null) {
      // Un secreto corto apaga el modo tick: se avisa sin el valor, solo con su longitud.
      const raw = process.env['EINVOICE_TICK_SECRET']?.trim() ?? '';
      if (raw !== '') {
        new Logger(TickModule.name).warn(
          `EINVOICE_TICK_SECRET tiene ${raw.length} caracteres y se necesitan al menos 32: el modo tick queda apagado`,
        );
      }
      return {
        module: TickModule,
        global: true,
        providers: [{ provide: BackgroundWork, useValue: new BackgroundWork(null) }],
        exports: [BackgroundWork],
      };
    }
    const sriCallMs = config.sri.connectTimeoutMs + config.sri.readTimeoutMs;
    if (config.tick.inlineBudgetMs <= sriCallMs) {
      // No impide arrancar: los comprobantes avanzan igual con el tick, solo que más tarde.
      new Logger(TickModule.name).warn(
        `EINVOICE_INLINE_BUDGET_MS (${config.tick.inlineBudgetMs} ms) no cubre una llamada al SRI ` +
          `(SRI_CONNECT_TIMEOUT + SRI_READ_TIMEOUT: ${sriCallMs} ms): el trabajo en segundo plano tras cada ` +
          'petición no hará nada y todo esperará al tick',
      );
    }
    return {
      module: TickModule,
      global: true,
      imports: [DatabaseModule, RedisModule, OrchestrationModule, DeliveryModule, WebhookModule, StorageModule],
      controllers: [TickController],
      providers: [
        { provide: TickGuard, useFactory: (redis: Redis) => new TickGuard(redis, secret), inject: [REDIS] },
        { provide: AuthPurge, useFactory: (db: Kysely<DB>) => new AuthPurge(db), inject: [DATABASE] },
        { provide: ScheduledTaskRuns, useFactory: (db: Kysely<DB>) => new ScheduledTaskRuns(db), inject: [DATABASE] },
        {
          provide: InProcessDispatcher,
          useFactory: (
            db: Kysely<DB>,
            pipeline: DocumentPipeline,
            deliveries: DeliveryService,
            webhooks: WebhookDeliveryService,
            appConfig: AppConfig,
          ) =>
            new InProcessDispatcher(
              db,
              {
                [ISSUE_ROUTING_KEY]: async (event) => {
                  await pipeline.advance(event.tenantId, event.aggregateId);
                },
                [DELIVER_ROUTING_KEY]: async (event) => {
                  await deliveries.process(event.tenantId, event.aggregateId);
                },
                [WEBHOOK_ROUTING_KEY]: async (event, deadline) => {
                  if (event.eventType === WEBHOOK_TEST) {
                    await webhooks.processTests(event.tenantId, event.aggregateId, deadline);
                  } else {
                    await webhooks.process(event.tenantId, event.aggregateId, deadline);
                  }
                },
              },
              appConfig.sri.connectTimeoutMs + appConfig.sri.readTimeoutMs,
            ),
          inject: [DATABASE, DocumentPipeline, DeliveryService, WebhookDeliveryService, APP_CONFIG],
        },
        {
          provide: BackgroundWork,
          useFactory: (
            db: Kysely<DB>,
            dispatcher: InProcessDispatcher,
            pipeline: DocumentPipeline,
            dueWebhooks: DueWebhookScheduler,
            appConfig: AppConfig,
          ) =>
            new BackgroundWork({
              dispatcher,
              probe: async (tenantId, aggregateId) => {
                const { rows } = await sql<{ state: string; next_attempt_at: Date | null }>`
                  SELECT state, next_attempt_at FROM fiscal_documents
                   WHERE id = ${aggregateId} AND tenant_id = ${tenantId}`.execute(db);
                const row = rows[0];
                return row === undefined
                  ? null
                  : { state: row.state, nextAttemptAt: row.next_attempt_at };
              },
              advance: (tenantId, documentId) => pipeline.advance(tenantId, documentId),
              enqueueWebhooks: (scope) => dueWebhooks.enqueueDue(scope),
              inlineBudgetMs: appConfig.tick.inlineBudgetMs,
              minStartMs: appConfig.sri.connectTimeoutMs + appConfig.sri.readTimeoutMs,
            }),
          inject: [DATABASE, InProcessDispatcher, DocumentPipeline, DueWebhookScheduler, APP_CONFIG],
        },
        {
          provide: TickService,
          useFactory: (
            due: DueDocumentScheduler,
            dueDeliveries: DueDeliveryScheduler,
            dueWebhooks: DueWebhookScheduler,
            dispatcher: InProcessDispatcher,
            runs: ScheduledTaskRuns,
            authPurge: AuthPurge,
            webhookPurge: WebhookHistoryPurge,
            integrity: ArtifactIntegrityVerifier,
            relocation: FileRelocation,
            orphans: OrphanObjects,
            appConfig: AppConfig,
          ) =>
            new TickService(
              due,
              dueDeliveries,
              dueWebhooks,
              dispatcher,
              runs,
              periodicTasks({ authPurge, webhookPurge, integrity, relocation, orphans }, appConfig),
            ),
          inject: [
            DueDocumentScheduler,
            DueDeliveryScheduler,
            DueWebhookScheduler,
            InProcessDispatcher,
            ScheduledTaskRuns,
            AuthPurge,
            WebhookHistoryPurge,
            ArtifactIntegrityVerifier,
            FileRelocation,
            OrphanObjects,
            APP_CONFIG,
          ],
        },
      ],
      exports: [InProcessDispatcher, TickService, BackgroundWork],
    };
  }
}
