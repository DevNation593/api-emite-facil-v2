import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { OutboxWriter } from '../billing/outbox-writer.js';
import type { Kysely } from 'kysely';
import { CertificateModule } from '../certificate/certificate.module.js';
import { SECRET_CIPHER, type AesGcmSecretCipher } from '../certificate/secret-cipher.js';
import { AuditLog } from '../compliance/audit-log.js';
import { ComplianceModule } from '../compliance/compliance.module.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { WEBHOOK_RECORDER } from '../orchestration/webhook-recorder.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { DueWebhookScheduler } from './due-webhook-scheduler.js';
import { SqlWebhookRecorder } from './sql-webhook-recorder.js';
import { WebhookHistoryPurge } from './webhook-history-purge.js';
import { WebhookDeliveryService } from './webhook-delivery.service.js';
import { WebhookRepository } from './webhook.repository.js';
import { WebhookSender } from './webhook-sender.js';
import { WebhookSubscriptionService } from './webhook-subscription.service.js';
import { WebhookUrlPolicy } from './webhook-url-policy.js';
import { WebhookController } from './webhook.controller.js';

/**
 * Avisos a los sistemas de cada empresa: suscripciones, su historial, el registro que los anota con cada cambio de
 * estado (WEBHOOK_RECORDER, para el pipeline y las entregas) y el envío. Existe también sin worker; lo que pone en
 * marcha el envío (el consumidor y la recogida de atrasados) está en WorkerModule.
 */
@Module({
  imports: [DatabaseModule, BillingModule, CertificateModule, ComplianceModule, TenancyModule],
  controllers: [WebhookController],
  providers: [
    {
      provide: WebhookUrlPolicy,
      useFactory: (config: AppConfig) =>
        new WebhookUrlPolicy(config.webhooks.allowInsecureHttp, config.webhooks.allowPrivateAddresses),
      inject: [APP_CONFIG],
    },
    {
      provide: WebhookSubscriptionService,
      useFactory: (
        db: Kysely<DB>,
        audit: AuditLog,
        cipher: AesGcmSecretCipher,
        urls: WebhookUrlPolicy,
        config: AppConfig,
      ) => new WebhookSubscriptionService(db, audit, cipher, urls, config.webhooks),
      inject: [DATABASE, AuditLog, SECRET_CIPHER, WebhookUrlPolicy, APP_CONFIG],
    },
    {
      provide: WEBHOOK_RECORDER,
      useFactory: (config: AppConfig) => new SqlWebhookRecorder(config.webhooks.enabled),
      inject: [APP_CONFIG],
    },
    { provide: WebhookRepository, useFactory: () => new WebhookRepository() },
    {
      provide: WebhookSender,
      useFactory: (config: AppConfig) =>
        new WebhookSender(config.webhooks.connectTimeoutMs, config.webhooks.totalTimeoutMs),
      inject: [APP_CONFIG],
    },
    {
      provide: WebhookDeliveryService,
      useFactory: (
        db: Kysely<DB>,
        repository: WebhookRepository,
        sender: WebhookSender,
        urls: WebhookUrlPolicy,
        cipher: AesGcmSecretCipher,
        config: AppConfig,
      ) => new WebhookDeliveryService(db, repository, sender, urls, cipher, config.webhooks),
      inject: [DATABASE, WebhookRepository, WebhookSender, WebhookUrlPolicy, SECRET_CIPHER, APP_CONFIG],
    },
    {
      provide: DueWebhookScheduler,
      useFactory: (db: Kysely<DB>, outbox: OutboxWriter, config: AppConfig) =>
        new DueWebhookScheduler(db, outbox, config.webhooks.enabled),
      inject: [DATABASE, OutboxWriter, APP_CONFIG],
    },
    {
      provide: WebhookHistoryPurge,
      useFactory: (db: Kysely<DB>, config: AppConfig) => new WebhookHistoryPurge(db, config.webhooks.historyRetentionMs),
      inject: [DATABASE, APP_CONFIG],
    },
  ],
  exports: [
    WEBHOOK_RECORDER,
    WebhookUrlPolicy,
    WebhookSubscriptionService,
    WebhookRepository,
    WebhookDeliveryService,
    DueWebhookScheduler,
    WebhookHistoryPurge,
  ],
})
export class WebhookModule {}
