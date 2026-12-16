import { Module } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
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
import { OBJECT_STORE, type ObjectStore } from './object-store.js';
import { FileRelocation } from './file-relocation.js';
import { ObjectStoreModule } from './object-store.module.js';
import { OrphanObjects } from './orphan-objects.js';

/** El bucket de los archivos, los artefactos inmutables de los comprobantes, su descarga y la verificación de su huella. */
@Module({
  imports: [DatabaseModule, BillingModule, TenancyModule, ObjectStoreModule],
  controllers: [ArtifactController],
  providers: [
    {
      provide: ArtifactStore,
      useFactory: (objects: ObjectStore) => new ArtifactStore(objects),
      inject: [OBJECT_STORE],
    },
    {
      provide: OrphanObjects,
      useFactory: (db: Kysely<DB>, objects: ObjectStore, config: AppConfig) =>
        new OrphanObjects(db, objects, config.orphans.minAgeMs),
      inject: [DATABASE, OBJECT_STORE, APP_CONFIG],
    },
    {
      provide: FileRelocation,
      useFactory: (db: Kysely<DB>, registry: Registry, objects: ObjectStore) =>
        new FileRelocation(db, registry, objects),
      inject: [DATABASE, METRICS_REGISTRY, OBJECT_STORE],
    },
    {
      provide: ArtifactIntegrityVerifier,
      useFactory: (db: Kysely<DB>, registry: Registry, objects: ObjectStore) =>
        new ArtifactIntegrityVerifier(db, registry, objects),
      inject: [DATABASE, METRICS_REGISTRY, OBJECT_STORE],
    },
  ],
  exports: [ObjectStoreModule, ArtifactStore, ArtifactIntegrityVerifier, FileRelocation, OrphanObjects],
})
export class StorageModule {}
