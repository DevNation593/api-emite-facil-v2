import {
  parseDatabaseUrl,
  parseRabbitUrl,
  type DatabaseConnection,
  type RabbitConnection,
} from './connection-urls.js';
import { type DeliveryConfig, loadDeliveryConfig } from '../delivery/delivery-config.js';
import { loadSriConfig, type SriConfig } from '../sri/sri-config.js';
import { parseDuration } from './durations.js';
import type { StorageConfig } from '../storage/object-store.js';
import { loadWebhookConfig, type WebhookConfig } from '../webhook/webhook-config.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  port: number;
  database: DatabaseConnection & {
    poolSize: number;
    poolMinIdle: number;
    /** El search_path lo fija el rol de la base (EINVOICE_DB_SEARCH_PATH_FROM_ROLE): no se envía SET por conexión. */
    searchPathFromRole: boolean;
  };
  /** Nulo sin worker y sin RABBITMQ_URL: la API publica por el outbox y el tick lo despacha. */
  rabbit: RabbitConnection | null;
  redis: { url: string; timeoutMs: number };
  workerEnabled: boolean;
  /**
   * Procesamiento sin worker continuo (EINVOICE_TICK_*): con secreto válido hay modo tick.
   * budgetMs es lo que dura un tick; inlineBudgetMs, el intento en segundo plano tras una petición.
   */
  tick: { secret: string | null; budgetMs: number; inlineBudgetMs: number };
  /** Latido del worker y consumidores de la cola de comprobantes (EINVOICE_WORKER_*). */
  worker: { pollIntervalMs: number; consumers: number; maxConsumers: number };
  logFormat: 'text' | 'json';
  masterKey: Buffer;
  auth: {
    jwtSecret: string;
    webUrl: URL;
    accessTokenTtlMs: number;
    sessionTtlMs: number;
    verificationTtlMs: number;
    resetTtlMs: number;
    maxLoginFailures: number;
    lockoutMs: number;
    publicRequestsPerMinute: number;
    trustedProxyHops: number;
  };
  mail: {
    host: string | null;
    port: number;
    user: string | null;
    password: string | null;
    startTls: boolean;
    from: string | null;
  };
  delivery: DeliveryConfig;
  webhooks: WebhookConfig;
  /** Verificación periódica de la huella de los artefactos (EINVOICE_INTEGRITY_*), solo en el worker. */
  integrity: { batchSize: number; intervalMs: number; initialDelayMs: number };
  /** Traslado al bucket de los archivos que aún se guardan en la base. */
  relocation: { batchSize: number; intervalMs: number; initialDelayMs: number };
  /** Limpieza de los objetos del bucket que ninguna fila referencia, más viejos que minAgeMs. */
  orphans: { minAgeMs: number; intervalMs: number; initialDelayMs: number };
  /** Bucket donde se guardan los archivos (S3_*). */
  storage: StorageConfig;
  metricsToken: string | null;
  rateLimit: { requestsPerMinute: number; writesPerMinute: number };
  sri: SriConfig;
  providerRuc: string | null;
  /** Monto máximo de un comprobante a consumidor final, como decimal en texto (EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT). */
  finalConsumerLimit: string;
}

const MASTER_KEY_BYTES = 32;
const MIN_JWT_SECRET_BYTES = 32;
const MIN_METRICS_TOKEN_LENGTH = 24;
const MIN_TICK_SECRET_LENGTH = 32;

/** Emisor y audiencia de los tokens de acceso: los emite y los valida esta misma API. */
export const TOKEN_ISSUER = 'einvoice-api';
export const TOKEN_AUDIENCE = 'einvoice-api';

// Plazos fijos de la autenticación; no se leen del entorno.
const ACCESS_TOKEN_TTL_MS = parseDuration('15m');
const SESSION_TTL_MS = parseDuration('12h');
const VERIFICATION_TTL_MS = parseDuration('24h');
const RESET_TTL_MS = parseDuration('1h');
const MAX_LOGIN_FAILURES = 5;
const LOCKOUT_MS = parseDuration('15m');
const PUBLIC_REQUESTS_PER_MINUTE = 20;

/** Monto máximo por defecto de un comprobante a consumidor final (einvoice.invoice.final-consumer-limit). */
export const DEFAULT_FINAL_CONSUMER_LIMIT = '50.00';

/**
 * Plazo tras el cual un comprobante reservado que nadie procesó vuelve a la cola
 * (einvoice.worker.redelivery-lease); como los de einvoice.auth.*, no se lee del entorno.
 */
export const REDELIVERY_LEASE_MS = parseDuration('5m');

/** Enlace de la web con un código de un solo uso: el código va en el fragmento, que no viaja al servidor. */
export function authLink(webUrl: URL, path: string, token: string): string {
  return `${webUrl.href.replace(/\/+$/, '')}${path}#token=${token}`;
}

function requirePositive(name: string, value: number): void {
  if (!(value > 0)) throw new Error(`einvoice.auth.${name} debe ser positivo`);
}

/** Valor de una variable; una variable vacía cuenta como ausente. */
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} debe ser un entero entre ${min} y ${max}`);
  }
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string, hint: string): string {
  const value = read(env, name);
  if (value === undefined) throw new Error(`Falta ${name}: ${hint}`);
  return value;
}

function loadStorage(env: NodeJS.ProcessEnv): StorageConfig {
  const endpoint = read(env, 'S3_ENDPOINT') ?? null;
  if (endpoint !== null && !URL.canParse(endpoint)) {
    throw new Error('S3_ENDPOINT debe ser una dirección como https://storage.googleapis.com');
  }
  const pathStyle = read(env, 'S3_FORCE_PATH_STYLE') ?? 'false';
  if (pathStyle !== 'true' && pathStyle !== 'false') {
    throw new Error('S3_FORCE_PATH_STYLE debe ser true o false');
  }
  return {
    bucket: required(env, 'S3_BUCKET', 'es el bucket donde se guardan los archivos'),
    endpoint,
    region: read(env, 'S3_REGION') ?? 'auto',
    accessKeyId: required(env, 'S3_ACCESS_KEY_ID', 'es la clave de acceso al bucket'),
    secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY', 'es el secreto de la clave de acceso al bucket'),
    forcePathStyle: pathStyle === 'true',
  };
}

function loadMasterKey(env: NodeJS.ProcessEnv): Buffer {
  const raw = required(
    env,
    'EINVOICE_MASTER_KEY',
    'es la clave maestra (32 bytes en Base64: openssl rand -base64 32)',
  );
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw new Error('EINVOICE_MASTER_KEY no es Base64 válido');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== MASTER_KEY_BYTES) {
    throw new Error('EINVOICE_MASTER_KEY debe decodificar a 32 bytes');
  }
  return key;
}

function loadTrustedProxyHops(env: NodeJS.ProcessEnv): number {
  const raw = read(env, 'EINVOICE_TRUSTED_PROXY_HOPS');
  const hops = raw === undefined ? 1 : /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(hops) || hops < 1) {
    throw new Error(
      'EINVOICE_TRUSTED_PROXY_HOPS debe ser al menos 1: cuántos proxies de confianza añaden su entrada a X-Forwarded-For (2 en Cloud Run, contando la web)',
    );
  }
  return hops;
}

function loadFinalConsumerLimit(env: NodeJS.ProcessEnv): string {
  const raw = read(env, 'EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT');
  if (raw === undefined) return DEFAULT_FINAL_CONSUMER_LIMIT;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    throw new Error(
      'EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT debe ser un monto decimal no negativo con hasta 2 decimales (por ejemplo 50.00)',
    );
  }
  return raw;
}

function loadMail(env: NodeJS.ProcessEnv): AppConfig['mail'] {
  const password = env.MAIL_PASSWORD;
  return {
    host: read(env, 'MAIL_HOST') ?? null,
    port: integer(env, 'MAIL_PORT', 25, 1, 65_535),
    user: read(env, 'MAIL_USERNAME') ?? null,
    password: password === undefined || password === '' ? null : password,
    startTls: read(env, 'SMTP_STARTTLS') !== 'false',
    from: read(env, 'DELIVERY_EMAIL_FROM') ?? null,
  };
}

function loadAuth(env: NodeJS.ProcessEnv): AppConfig['auth'] {
  const jwtSecret = env.EINVOICE_JWT_SECRET ?? '';
  if (Buffer.byteLength(jwtSecret, 'utf8') < MIN_JWT_SECRET_BYTES) {
    throw new Error(
      `Falta EINVOICE_JWT_SECRET o tiene menos de ${MIN_JWT_SECRET_BYTES} bytes: es la clave con la que la API firma sus tokens (openssl rand -base64 48)`,
    );
  }
  const raw = read(env, 'EINVOICE_WEB_URL') ?? '';
  let webUrl: URL | undefined;
  try {
    webUrl = new URL(raw.replace(/\/+$/, ''));
  } catch {
    webUrl = undefined;
  }
  if (
    !webUrl ||
    webUrl.hostname === '' ||
    (webUrl.protocol !== 'http:' && webUrl.protocol !== 'https:')
  ) {
    throw new Error(
      'Falta EINVOICE_WEB_URL o no es una dirección http(s) absoluta: es la dirección de la aplicación web, a la que llevan los enlaces de los correos',
    );
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error('EINVOICE_WEB_URL no debe llevar parámetros ni fragmento');
  }
  const auth: AppConfig['auth'] = {
    jwtSecret,
    webUrl,
    accessTokenTtlMs: ACCESS_TOKEN_TTL_MS,
    sessionTtlMs: SESSION_TTL_MS,
    verificationTtlMs: VERIFICATION_TTL_MS,
    resetTtlMs: RESET_TTL_MS,
    maxLoginFailures: MAX_LOGIN_FAILURES,
    lockoutMs: LOCKOUT_MS,
    publicRequestsPerMinute: PUBLIC_REQUESTS_PER_MINUTE,
    trustedProxyHops: loadTrustedProxyHops(env),
  };
  requirePositive('access-token-ttl', auth.accessTokenTtlMs);
  requirePositive('session-ttl', auth.sessionTtlMs);
  requirePositive('verification-ttl', auth.verificationTtlMs);
  requirePositive('reset-ttl', auth.resetTtlMs);
  requirePositive('lockout', auth.lockoutMs);
  return auth;
}

function loadMetricsToken(env: NodeJS.ProcessEnv): string | null {
  const token = read(env, 'EINVOICE_METRICS_TOKEN');
  if (token === undefined) return null;
  if (token.length < MIN_METRICS_TOKEN_LENGTH) {
    throw new Error(
      `EINVOICE_METRICS_TOKEN debe tener al menos ${MIN_METRICS_TOKEN_LENGTH} caracteres aleatorios`,
    );
  }
  return token;
}

function loadSriEnvironments(env: NodeJS.ProcessEnv): Array<'1' | '2'> {
  const codes = (read(env, 'SRI_ENABLED_ENVIRONMENTS') ?? '')
    .split(',')
    .map((code) => code.trim())
    .filter((code) => code !== '');
  const enabled = new Set<'1' | '2'>();
  for (const code of codes) {
    if (code !== '1' && code !== '2') {
      throw new Error(
        'SRI_ENABLED_ENVIRONMENTS solo admite los ambientes 1 (pruebas) y 2 (producción)',
      );
    }
    enabled.add(code);
  }
  return (['1', '2'] as const).filter((code) => enabled.has(code));
}

function loadRedisTimeout(env: NodeJS.ProcessEnv): number {
  try {
    return parseDuration(read(env, 'REDIS_TIMEOUT') ?? '500ms');
  } catch {
    throw new Error('REDIS_TIMEOUT no es una duración válida (por ejemplo 500ms)');
  }
}

function loadWorker(env: NodeJS.ProcessEnv): AppConfig['worker'] {
  const worker = {
    pollIntervalMs: integer(env, 'EINVOICE_WORKER_POLL_INTERVAL_MS', 2000, 1),
    consumers: integer(env, 'EINVOICE_WORKER_CONSUMERS', 1, 1),
    maxConsumers: integer(env, 'EINVOICE_WORKER_MAX_CONSUMERS', 4, 1),
  };
  if (worker.maxConsumers < worker.consumers) {
    throw new Error('EINVOICE_WORKER_MAX_CONSUMERS no puede ser menor que EINVOICE_WORKER_CONSUMERS');
  }
  return worker;
}

/** Modo tick: hay un secreto válido para EINVOICE_TICK_SECRET. Puede convivir con el worker. */
export function tickMode(config: AppConfig): boolean {
  return config.tick.secret !== null;
}

function loadTick(env: NodeJS.ProcessEnv, sri: SriConfig): AppConfig['tick'] {
  const raw = read(env, 'EINVOICE_TICK_SECRET');
  // Un secreto corto no lanza: lo avisa el módulo del tick y el modo queda apagado.
  const secret = raw !== undefined && raw.length >= MIN_TICK_SECRET_LENGTH ? raw : null;
  const tick = {
    secret,
    budgetMs: integer(env, 'EINVOICE_TICK_BUDGET_MS', 45_000, 1),
    inlineBudgetMs: integer(env, 'EINVOICE_INLINE_BUDGET_MS', 50_000, 1),
  };
  if (secret !== null && sri.connectTimeoutMs + sri.readTimeoutMs >= tick.budgetMs) {
    throw new Error(
      `SRI_CONNECT_TIMEOUT + SRI_READ_TIMEOUT (${sri.connectTimeoutMs + sri.readTimeoutMs} ms) debe ser menor que EINVOICE_TICK_BUDGET_MS (${tick.budgetMs} ms): una llamada al SRI debe caber en un tick`,
    );
  }
  return tick;
}

/**
 * Valida el entorno y lo convierte en configuración tipada. No abre ninguna conexión:
 * la aplicación debe poder arrancar sin infraestructura (pg, Redis y RabbitMQ conectan
 * bajo demanda).
 */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const database = parseDatabaseUrl(
    required(env, 'DATABASE_URL', 'postgresql://usuario:contraseña@host:puerto/base'),
  );
  const workerEnabled = read(env, 'EINVOICE_WORKER_ENABLED') !== 'false';
  const rabbitUrl = workerEnabled
    ? required(env, 'RABBITMQ_URL', 'amqp://usuario:contraseña@host:puerto (obligatoria con EINVOICE_WORKER_ENABLED=true)')
    : read(env, 'RABBITMQ_URL');
  const rabbit = rabbitUrl === undefined ? null : parseRabbitUrl(rabbitUrl);

  const enabledEnvironments = loadSriEnvironments(env);
  const providerRuc = read(env, 'EINVOICE_PROVIDER_RUC') ?? null;
  if (providerRuc !== null && !/^[0-9]{13}$/.test(providerRuc)) {
    throw new Error('EINVOICE_PROVIDER_RUC debe ser un RUC de 13 dígitos');
  }
  if (enabledEnvironments.includes('2') && providerRuc === null) {
    throw new Error(
      'EINVOICE_PROVIDER_RUC es obligatorio cuando SRI_ENABLED_ENVIRONMENTS incluye 2 (Resolución NAC-DGERCGC26-00000027)',
    );
  }

  const sri = loadSriConfig(env, enabledEnvironments);
  const defaultPort = integer(env, 'PORT', 8080, 1, 65_535);
  return {
    port: integer(env, 'SERVER_PORT', defaultPort, 1, 65_535),
    database: {
      ...database,
      poolSize: integer(env, 'DB_POOL_SIZE', read(env, 'VERCEL') === '1' ? 1 : 5, 1),
      poolMinIdle: integer(env, 'DB_POOL_MIN_IDLE', 1, 0),
      searchPathFromRole: read(env, 'EINVOICE_DB_SEARCH_PATH_FROM_ROLE') === 'true',
    },
    rabbit,
    redis: {
      url: read(env, 'REDIS_URL') ?? 'redis://localhost:6379',
      timeoutMs: loadRedisTimeout(env),
    },
    workerEnabled,
    tick: loadTick(env, sri),
    worker: loadWorker(env),
    logFormat: read(env, 'LOGGING_STRUCTURED_FORMAT_CONSOLE') ? 'json' : 'text',
    masterKey: loadMasterKey(env),
    auth: loadAuth(env),
    mail: loadMail(env),
    delivery: loadDeliveryConfig(env),
    webhooks: loadWebhookConfig(env),
    integrity: {
      batchSize: integer(env, 'EINVOICE_INTEGRITY_BATCH_SIZE', 2000, 1),
      intervalMs: integer(env, 'EINVOICE_INTEGRITY_INTERVAL_MS', 900_000, 1),
      initialDelayMs: integer(env, 'EINVOICE_INTEGRITY_INITIAL_DELAY_MS', 60_000, 0),
    },
    relocation: {
      batchSize: integer(env, 'EINVOICE_RELOCATION_BATCH_SIZE', 500, 1),
      intervalMs: integer(env, 'EINVOICE_RELOCATION_INTERVAL_MS', 60_000, 1),
      initialDelayMs: integer(env, 'EINVOICE_RELOCATION_INITIAL_DELAY_MS', 30_000, 0),
    },
    orphans: {
      // Nunca menos de una hora: un plazo corto podría borrar el objeto de una transacción aún sin confirmar.
      minAgeMs: integer(env, 'EINVOICE_ORPHANS_MIN_AGE_MS', 604_800_000, 3_600_000),
      intervalMs: integer(env, 'EINVOICE_ORPHANS_INTERVAL_MS', 86_400_000, 1),
      initialDelayMs: integer(env, 'EINVOICE_ORPHANS_INITIAL_DELAY_MS', 300_000, 0),
    },
    storage: loadStorage(env),
    metricsToken: loadMetricsToken(env),
    rateLimit: {
      requestsPerMinute: integer(env, 'EINVOICE_RATE_LIMIT_REQUESTS', 1200, 1),
      writesPerMinute: integer(env, 'EINVOICE_RATE_LIMIT_WRITES', 300, 1),
    },
    sri,
    providerRuc,
    finalConsumerLimit: loadFinalConsumerLimit(env),
  };
}
