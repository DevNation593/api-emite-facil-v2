import { Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { AuditLog } from './audit-log.js';
import { ComplianceModule } from './compliance.module.js';
import { ProductionActivationController } from './production-activation.controller.js';
import { ProductionActivation } from './production-activation.js';

/** Aparte de ComplianceModule, que importan casi todos los módulos: este depende de la configuración del SRI. */
@Module({
  imports: [DatabaseModule, ComplianceModule, TenancyModule],
  controllers: [ProductionActivationController],
  providers: [
    {
      provide: ProductionActivation,
      useFactory: (db: Kysely<DB>, config: AppConfig, audit: AuditLog) =>
        new ProductionActivation(db, config.sri, audit),
      inject: [DATABASE, APP_CONFIG, AuditLog],
    },
  ],
})
export class ProductionActivationModule {}
