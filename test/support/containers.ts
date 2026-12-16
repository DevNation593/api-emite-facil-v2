import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  RabbitMQContainer,
  type StartedRabbitMQContainer,
} from '@testcontainers/rabbitmq';
import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';
import {
  GenericContainer,
  type StartedTestContainer,
  Wait,
} from 'testcontainers';
import { main as migrateCli } from '../../src/database/migrate-cli.js';
import type { MigrationCommand } from '../../src/database/migrator.js';
import type { StorageConfig } from '../../src/storage/object-store.js';

// Mismas versiones que infra/docker-compose.yml.
const POSTGRES_IMAGE = 'postgres:16';
const RABBIT_IMAGE = 'rabbitmq:4-management';
const REDIS_IMAGE = 'redis:7-alpine';
const S3_IMAGE =
  'adobe/s3mock@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92';
export const S3_BUCKET = 'einvoice';
const USER = 'test';
const PASSWORD = 'test';
const DATABASE_NAME = 'einvoice';


export interface PostgresHandle {
  container: StartedPostgreSqlContainer;
  /** URL para conectarse desde el host. */
  databaseUrl: string;
  stop(): Promise<void>;
}

export async function startPostgres(): Promise<PostgresHandle> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase(DATABASE_NAME)
    .withUsername(USER)
    .withPassword(PASSWORD)
    .start();
  return {
    container,
    databaseUrl: container.getConnectionUri(),
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Corre el migrador como npm run migrate (src/database/migrate-cli.ts), en este proceso: con esa DATABASE_URL (la
 * del host) y, si se dan, MIGRATE_DB_USER y MIGRATE_DB_PASSWORD. Devuelve el código de salida y lo que imprimió.
 */
export async function runMigrationCli(
  databaseUrl: string,
  command: MigrationCommand = 'migrate',
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number; output: string }> {
  const lines: string[] = [];
  const exitCode = await migrateCli([command], { DATABASE_URL: databaseUrl, ...extraEnv }, (line) => lines.push(line));
  return { exitCode, output: lines.join('\n') };
}

export async function migratedDatabase(): Promise<{
  databaseUrl: string;
  stop(): Promise<void>;
}> {
  const pg = await startPostgres();
  const stop = () => pg.stop();
  try {
    const result = await runMigrationCli(pg.databaseUrl);
    if (result.exitCode !== 0) throw new Error(`La migración falló:\n${result.output}`);
  } catch (error) {
    await stop();
    throw error;
  }
  return { databaseUrl: pg.databaseUrl, stop };
}

export interface RabbitHandle {
  container: StartedRabbitMQContainer;
  /** amqp://usuario:contraseña@host:puerto, para conectarse desde el host. */
  rabbitUrl: string;
  stop(): Promise<void>;
}

export async function startRabbit(): Promise<RabbitHandle> {
  const container = await new RabbitMQContainer(RABBIT_IMAGE).start();
  return {
    container,
    rabbitUrl: container.getAmqpUrl(),
    stop: () => container.stop().then(() => undefined),
  };
}

export interface RedisHandle {
  container: StartedRedisContainer;
  redisUrl: string;
  stop(): Promise<void>;
}

export async function startRedis(): Promise<RedisHandle> {
  const container = await new RedisContainer(REDIS_IMAGE).start();
  return {
    container,
    redisUrl: container.getConnectionUrl(),
    stop: () => container.stop().then(() => undefined),
  };
}

export interface S3Handle {
  container: StartedTestContainer;
  /** http://host:puerto del servidor S3 local, que acepta cualquier credencial. */
  s3Url: string;
  stop(): Promise<void>;
}

/** Servidor S3 local con el bucket de la aplicación ya creado. */
export async function startS3(): Promise<S3Handle> {
  const container = await new GenericContainer(S3_IMAGE)
    .withEnvironment({ COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS: S3_BUCKET })
    .withExposedPorts(9090)
    .withWaitStrategy(Wait.forLogMessage(/Started S3MockApplication/))
    .withStartupTimeout(120_000)
    .start();
  return {
    container,
    s3Url: `http://${container.getHost()}:${container.getMappedPort(9090)}`,
    stop: () => container.stop().then(() => undefined),
  };
}

/** Las variables S3_* que apuntan al servidor local. */
export function s3Env(s3Url: string): Record<string, string> {
  return {
    S3_BUCKET,
    S3_ENDPOINT: s3Url,
    S3_ACCESS_KEY_ID: 'prueba',
    S3_SECRET_ACCESS_KEY: 'prueba',
    S3_FORCE_PATH_STYLE: 'true',
  };
}

/** Configuración del almacén contra el servidor local. */
export function storageConfig(s3: Pick<S3Handle, 's3Url'>): StorageConfig {
  return {
    bucket: S3_BUCKET,
    endpoint: s3.s3Url,
    region: 'auto',
    accessKeyId: 'prueba',
    secretAccessKey: 'prueba',
    forcePathStyle: true,
  };
}

export interface StackHandle {
  databaseUrl: string;
  rabbitUrl: string;
  redisUrl: string;
  /** Servidor S3 local (bucket `einvoice`). */
  s3Url: string;
  containers: {
    postgres: StartedPostgreSqlContainer;
    rabbit: StartedRabbitMQContainer;
    redis: StartedRedisContainer;
    s3: StartedTestContainer;
  };
  /** Detiene lo que siga en marcha; es seguro llamarla tras parar un contenedor a mano. */
  stop(): Promise<void>;
}

/** PostgreSQL migrado + RabbitMQ + Redis + S3, como infra/docker-compose.yml. */
export async function startStack(): Promise<StackHandle> {
  const [pg, rabbit, redis, s3] = await Promise.all([
    startPostgres(),
    startRabbit(),
    startRedis(),
    startS3(),
  ]);
  const stop = async () => {
    await Promise.allSettled([pg.stop(), rabbit.stop(), redis.stop(), s3.stop()]);
  };
  try {
    const result = await runMigrationCli(pg.databaseUrl);
    if (result.exitCode !== 0) throw new Error(`La migración falló:\n${result.output}`);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    databaseUrl: pg.databaseUrl,
    rabbitUrl: rabbit.rabbitUrl,
    redisUrl: redis.redisUrl,
    s3Url: s3.s3Url,
    containers: {
      postgres: pg.container,
      rabbit: rabbit.container,
      redis: redis.container,
      s3: s3.container,
    },
    stop,
  };
}
