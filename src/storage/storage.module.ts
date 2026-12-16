import { Module } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { Registry } from 'prom-client';
import { BillingModule } from '../billing/billing.module.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { METRICS_REGISTRY } from '../observability/metrics.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { ArtifactController } from './artifact.controller.js';
import { ArtifactIntegrityVerifier } from './artifact-integrity-verifier.js';
import { ArtifactStore } from './artifact-store.js';

/** Artefactos inmutables de los comprobantes, su descarga y la verificación de su huella. */
@Module({
  imports: [DatabaseModule, BillingModule, TenancyModule],
  controllers: [ArtifactController],
  providers: [
    { provide: ArtifactStore, useFactory: () => new ArtifactStore() },
    {
      provide: ArtifactIntegrityVerifier,
      useFactory: (db: Kysely<DB>, registry: Registry) => new ArtifactIntegrityVerifier(db, registry),
      inject: [DATABASE, METRICS_REGISTRY],
    },
  ],
  exports: [ArtifactStore, ArtifactIntegrityVerifier],
})
export class StorageModule {}
