import { Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { CertificateModule } from '../certificate/certificate.module.js';
import { SECRET_CIPHER, type AesGcmSecretCipher } from '../certificate/secret-cipher.js';
import { AuditLog } from '../compliance/audit-log.js';
import { ComplianceModule } from '../compliance/compliance.module.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { WebhookSubscriptionService } from './webhook-subscription.service.js';
import { WebhookUrlPolicy } from './webhook-url-policy.js';
import { WebhookController } from './webhook.controller.js';

/**
 * Avisos a los sistemas de cada empresa: suscripciones y su historial. Existe también sin worker; lo que envía los
 * avisos (el consumidor y la recogida de atrasados) lo pone en marcha WorkerModule.
 */
@Module({
  imports: [DatabaseModule, CertificateModule, ComplianceModule, TenancyModule],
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
  ],
  exports: [WebhookUrlPolicy, WebhookSubscriptionService],
})
export class WebhookModule {}
