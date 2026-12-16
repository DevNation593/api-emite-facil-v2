import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { Registry } from 'prom-client';
import { BillingModule } from '../billing/billing.module.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { DATABASE, DatabaseModule } from '../database/database.module.js';
import type { DB } from '../database/schema.js';
import { METRICS_REGISTRY } from '../observability/metrics.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { ArtifactController } from './artifact.controller.js';
import { ArtifactIntegrityVerifier } from './artifact-integrity-verifier.js';
import { ArtifactStore } from './artifact-store.js';
import { OBJECT_STORE, type ObjectStore } from './object-store.js';
import { S3ObjectStore } from './s3-object-store.js';

/** El bucket de los archivos, los artefactos inmutables de los comprobantes, su descarga y la verificación de su huella. */
@Module({
  imports: [DatabaseModule, BillingModule, TenancyModule],
  controllers: [ArtifactController],
  providers: [
    {
      provide: OBJECT_STORE,
      useFactory: (config: AppConfig) => new S3ObjectStore(config.storage),
      inject: [APP_CONFIG],
    },
    {
      provide: ArtifactStore,
      useFactory: (objects: ObjectStore) => new ArtifactStore(objects),
      inject: [OBJECT_STORE],
    },
    {
      provide: ArtifactIntegrityVerifier,
      useFactory: (db: Kysely<DB>, registry: Registry) => new ArtifactIntegrityVerifier(db, registry),
      inject: [DATABASE, METRICS_REGISTRY],
    },
  ],
  exports: [OBJECT_STORE, ArtifactStore, ArtifactIntegrityVerifier],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(@Inject(OBJECT_STORE) private readonly objects: ObjectStore) {}

  onApplicationShutdown(): void {
    if (this.objects instanceof S3ObjectStore) this.objects.destroy();
  }
}
