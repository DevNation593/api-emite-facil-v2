import path from 'node:path';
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
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from 'testcontainers';
import type { StorageConfig } from '../../src/storage/object-store.js';

// Mismas versiones que infra/docker-compose.yml.
const POSTGRES_IMAGE = 'postgres:16';
const FLYWAY_IMAGE = 'flyway/flyway:12.4.0';
const RABBIT_IMAGE = 'rabbitmq:4-management';
const REDIS_IMAGE = 'redis:7-alpine';
const S3_IMAGE =
  'adobe/s3mock@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92';
export const S3_BUCKET = 'einvoice';
const ALIAS = 'postgres';
const USER = 'test';
const PASSWORD = 'test';
const DATABASE_NAME = 'einvoice';

// Rutas absolutas del host: en Windows Docker Desktop no acepta relativas para los montajes.
const root = path.resolve(import.meta.dirname, '..', '..');
export const migrationsDir = path.join(root, 'db', 'migration');
const migrateScript = path.join(root, 'scripts', 'migrate.sh');
const connectionUrlScript = path.join(root, 'infra', 'connection-url.sh');

export interface PostgresHandle {
  container: StartedPostgreSqlContainer;
  network: StartedNetwork;
  /** URL para conectarse desde el host. */
  databaseUrl: string;
  /** URL para otro contenedor de la misma red (alias de red en vez de localhost). */
  internalUrl: string;
  /** Detiene la base y luego la red (en ese orden: la red no se borra con endpoints activos). */
  stop(): Promise<void>;
}

export async function startPostgres(): Promise<PostgresHandle> {
  const network = await new Network().start();
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase(DATABASE_NAME)
    .withUsername(USER)
    .withPassword(PASSWORD)
    .withNetwork(network)
    .withNetworkAliases(ALIAS)
    .start();
  return {
    container,
    network,
    databaseUrl: container.getConnectionUri(),
    internalUrl: `postgresql://${USER}:${PASSWORD}@${ALIAS}:5432/${DATABASE_NAME}`,
    stop: async () => {
      await container.stop();
      await network.stop();
    },
  };
}

/**
 * Corre scripts/migrate.sh dentro de la imagen de Flyway. El código de salida se lee del propio
 * contenedor (se imprime al final) porque Testcontainers no lo expone tras una ejecución única.
 */
export async function runFlyway(
  internalUrl: string,
  network: StartedNetwork,
  command: 'migrate' | 'validate' | 'info' = 'migrate',
  extraEnv: Record<string, string> = {},
): Promise<{ exitCode: number; output: string }> {
  const container = await new GenericContainer(FLYWAY_IMAGE)
    .withNetwork(network)
    .withEnvironment({ DATABASE_URL: internalUrl, ...extraEnv })
    .withBindMounts([
      { source: migrationsDir, target: '/flyway/sql', mode: 'ro' },
      { source: migrateScript, target: '/scripts/migrate.sh', mode: 'ro' },
      {
        source: connectionUrlScript,
        target: '/scripts/connection-url.sh',
        mode: 'ro',
      },
    ])
    .withEntrypoint([
      'sh',
      '-c',
      'sh /scripts/migrate.sh "$0"; echo "FLYWAY_EXIT_CODE=$?"',
      command,
    ])
    .withWaitStrategy(Wait.forLogMessage(/FLYWAY_EXIT_CODE=\d+/))
    .withStartupTimeout(120_000)
    .start();
  try {
    const chunks: string[] = [];
    const stream = await container.logs();
    for await (const chunk of stream) chunks.push(String(chunk));
    const output = chunks.join('');
    const match = /FLYWAY_EXIT_CODE=(\d+)/.exec(output);
    return { exitCode: match ? Number(match[1]) : -1, output };
  } finally {
    await container.stop();
  }
}

export async function migratedDatabase(): Promise<{
  databaseUrl: string;
  stop(): Promise<void>;
}> {
  const pg = await startPostgres();
  const stop = () => pg.stop();
  try {
    const result = await runFlyway(pg.internalUrl, pg.network, 'migrate');
    if (result.exitCode !== 0)
      throw new Error(`Flyway falló:\n${result.output}`);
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
  /** La base vista desde otro contenedor de su red (para Flyway), y esa red. */
  postgresInternalUrl: string;
  postgresNetwork: StartedNetwork;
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
    const result = await runFlyway(pg.internalUrl, pg.network, 'migrate');
    if (result.exitCode !== 0)
      throw new Error(`Flyway falló:\n${result.output}`);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    databaseUrl: pg.databaseUrl,
    postgresInternalUrl: pg.internalUrl,
    postgresNetwork: pg.network,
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
