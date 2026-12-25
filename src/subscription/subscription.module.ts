import { Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { AuditLog } from '../compliance/audit-log.js';
import { ComplianceModule } from '../compliance/compliance.module.js';
import { DATABASE } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { AdminPaymentController } from './payment.controller.js';
import { PaymentService } from './payment.service.js';
import { AdminPlanController, PlanController } from './plan.controller.js';
import { PlanService } from './plan.service.js';
import { PlatformAdminGuard } from './platform-admin.guard.js';
import { AdminSubscriptionController, TenantSubscriptionController } from './subscription.controller.js';
import { SubscriptionService } from './subscription.service.js';

/**
 * Planes, suscripciones y pagos de las empresas: el panel de administración de la plataforma y la suscripción de la
 * empresa activa. La emisión las comprueba con `requireEnabledModule`.
 */
@Module({
  imports: [TenancyModule, ComplianceModule],
  controllers: [
    PlanController,
    AdminPlanController,
    AdminSubscriptionController,
    AdminPaymentController,
    TenantSubscriptionController,
  ],
  providers: [
    PlatformAdminGuard,
    {
      provide: PlanService,
      useFactory: (db: Kysely<DB>, audit: AuditLog) => new PlanService(db, audit),
      inject: [DATABASE, AuditLog],
    },
    {
      provide: SubscriptionService,
      useFactory: (db: Kysely<DB>, audit: AuditLog) => new SubscriptionService(db, audit),
      inject: [DATABASE, AuditLog],
    },
    {
      provide: PaymentService,
      useFactory: (db: Kysely<DB>, audit: AuditLog) => new PaymentService(db, audit),
      inject: [DATABASE, AuditLog],
    },
  ],
})
export class SubscriptionModule {}
