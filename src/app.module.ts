import { Module } from '@nestjs/common';
import { ApiKeyModule } from './apikey/apikey.module.js';
import { BillingModule } from './billing/billing.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { CertificateModule } from './certificate/certificate.module.js';
import { CommonModule } from './common/common.module.js';
import { ConfigModule } from './config/config.module.js';
import { RateLimiterModule } from './common/rate-limiter.js';
import { ComplianceModule } from './compliance/compliance.module.js';
import { ProductionActivationModule } from './compliance/production-activation.module.js';
import { DatabaseModule } from './database/database.module.js';
import { DeliveryModule } from './delivery/delivery.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { NotesModule } from './notes/notes.module.js';
import { OrchestrationModule } from './orchestration/orchestration.module.js';
import { SequenceModule } from './sequence/sequence.module.js';
import { StorageModule } from './storage/storage.module.js';
import { SubscriptionModule } from './subscription/subscription.module.js';
import { TaxpayerModule } from './taxpayer/taxpayer.module.js';
import { TenancyModule } from './tenancy/tenancy.module.js';
import { HealthModule } from './observability/health.controller.js';
import { WebhookModule } from './webhook/webhook.module.js';

// Raíz de la aplicación. Los módulos de dominio se irán importando aquí.
@Module({ imports: [
    ApiKeyModule,
    BillingModule,
    CatalogModule,
    CertificateModule,
    CommonModule,
    ComplianceModule,
    ConfigModule,
    DatabaseModule,
    DeliveryModule,
    HealthModule,
    IdentityModule,
    NotesModule,
    OrchestrationModule,
    RateLimiterModule,
    SequenceModule,
    StorageModule,
    SubscriptionModule,
    TaxpayerModule,
    TenancyModule,
    WebhookModule,
    ProductionActivationModule,
  ] })
export class AppModule {}
