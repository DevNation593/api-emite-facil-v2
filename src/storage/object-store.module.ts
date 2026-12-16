import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { OBJECT_STORE, type ObjectStore } from './object-store.js';
import { S3ObjectStore } from './s3-object-store.js';

/** El bucket de los archivos, aparte para que lo usen certificados y SRI sin depender de StorageModule. */
@Module({
  providers: [
    {
      provide: OBJECT_STORE,
      useFactory: (config: AppConfig) => new S3ObjectStore(config.storage),
      inject: [APP_CONFIG],
    },
  ],
  exports: [OBJECT_STORE],
})
export class ObjectStoreModule implements OnApplicationShutdown {
  constructor(@Inject(OBJECT_STORE) private readonly objects: ObjectStore) {}

  onApplicationShutdown(): void {
    if (this.objects instanceof S3ObjectStore) this.objects.destroy();
  }
}
