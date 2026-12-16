import { envBoolean, envDuration, envInteger } from '../config/env-values.js';

/*
 * Configuración de los avisos a los sistemas de cada empresa, como webhook/WebhookProperties.java. Apagados mientras
 * no se habiliten expresamente: llamar a direcciones que eligen los clientes es una decisión de quien opera.
 */

export interface WebhookConfig {
  enabled: boolean;
  /** Solo para desarrollo y pruebas: admite http sin cifrar. */
  allowInsecureHttp: boolean;
  /** Solo para desarrollo y pruebas: admite direcciones locales o privadas. */
  allowPrivateAddresses: boolean;
  maxSubscriptions: number;
  retryBackoffMs: number;
  retryMaxBackoffMs: number;
  retryMaxAttempts: number;
  /** Plazo tras el cual un envío sin resultado se considera abandonado. */
  sendLeaseMs: number;
  connectTimeoutMs: number;
  /** Tope de un intento completo, de la conexión a la línea de estado. */
  totalTimeoutMs: number;
  /** Intentos fallidos seguidos a partir de los que una suscripción puede apagarse sola. */
  disableAfterFailures: number;
  /** Tiempo que debe llevar fallando, además, para apagarse: una caída corta con muchos comprobantes no basta. */
  disableAfterFailingForMs: number;
  /** Cuánto sigue firmando el secreto anterior después de rotarlo. */
  secretOverlapMs: number;
  /** Cuánto se guarda un aviso ya entregado o fallido antes de purgarlo. */
  historyRetentionMs: number;
  /** Cada cuánto purga el worker (`einvoice.webhooks.purge-interval-ms`, que Java lee en el `@Scheduled`). */
  purgeIntervalMs: number;
  /** Envíos en curso a la vez, como mucho, de una misma empresa. */
  maxConcurrentPerTenant: number;
  /** Cuándo se vuelve a intentar un aviso que no se envió porque su empresa estaba en el tope. */
  busyDelayMs: number;
}

function requirePositive(name: string, value: number): void {
  if (!(value > 0)) throw new Error(`einvoice.webhooks.${name} debe ser mayor que cero`);
}

function requireAtLeastOne(name: string, value: number): void {
  if (!(value >= 1)) throw new Error(`einvoice.webhooks.${name} debe ser al menos 1`);
}

/** Las comprobaciones del constructor de WebhookProperties, en su orden. */
export function createWebhookConfig(input: WebhookConfig): WebhookConfig {
  requirePositive('history-retention', input.historyRetentionMs);
  requirePositive('busy-delay', input.busyDelayMs);
  requireAtLeastOne('max-concurrent-per-tenant', input.maxConcurrentPerTenant);
  requirePositive('retry-backoff', input.retryBackoffMs);
  requirePositive('retry-max-backoff', input.retryMaxBackoffMs);
  requirePositive('send-lease', input.sendLeaseMs);
  requirePositive('connect-timeout', input.connectTimeoutMs);
  requirePositive('total-timeout', input.totalTimeoutMs);
  requirePositive('secret-overlap', input.secretOverlapMs);
  requirePositive('disable-after-failing-for', input.disableAfterFailingForMs);
  requireAtLeastOne('max-subscriptions', input.maxSubscriptions);
  requireAtLeastOne('retry-max-attempts', input.retryMaxAttempts);
  requireAtLeastOne('disable-after-failures', input.disableAfterFailures);
  if (input.sendLeaseMs <= input.totalTimeoutMs) {
    // Si no, un envío todavía en curso se daría por abandonado y saldría dos veces.
    throw new Error('einvoice.webhooks.send-lease debe ser mayor que total-timeout');
  }
  return { ...input };
}

/**
 * Lee la configuración del entorno: los interruptores con los nombres de application.yml (`EINVOICE_WEBHOOKS_*`) y
 * el resto con los nombres relajados de Spring, con los valores por defecto de application.yml.
 */
export function loadWebhookConfig(env: NodeJS.ProcessEnv): WebhookConfig {
  return createWebhookConfig({
    enabled: envBoolean(env, 'EINVOICE_WEBHOOKS_ENABLED'),
    allowInsecureHttp: envBoolean(env, 'EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP'),
    allowPrivateAddresses: envBoolean(env, 'EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES'),
    maxSubscriptions: envInteger(env, 'EINVOICE_WEBHOOKS_MAX_SUBSCRIPTIONS', 10),
    retryBackoffMs: envDuration(env, 'EINVOICE_WEBHOOKS_RETRY_BACKOFF', '30s'),
    retryMaxBackoffMs: envDuration(env, 'EINVOICE_WEBHOOKS_RETRY_MAX_BACKOFF', '6h'),
    retryMaxAttempts: envInteger(env, 'EINVOICE_WEBHOOKS_RETRY_MAX_ATTEMPTS', 14),
    sendLeaseMs: envDuration(env, 'EINVOICE_WEBHOOKS_SEND_LEASE', '2m'),
    connectTimeoutMs: envDuration(env, 'EINVOICE_WEBHOOKS_CONNECT_TIMEOUT', '5s'),
    totalTimeoutMs: envDuration(env, 'EINVOICE_WEBHOOKS_TOTAL_TIMEOUT', '10s'),
    disableAfterFailures: envInteger(env, 'EINVOICE_WEBHOOKS_DISABLE_AFTER_FAILURES', 100),
    disableAfterFailingForMs: envDuration(env, 'EINVOICE_WEBHOOKS_DISABLE_AFTER_FAILING_FOR', '3d'),
    secretOverlapMs: envDuration(env, 'EINVOICE_WEBHOOKS_SECRET_OVERLAP', '24h'),
    historyRetentionMs: envDuration(env, 'EINVOICE_WEBHOOKS_HISTORY_RETENTION', '90d'),
    purgeIntervalMs: envInteger(env, 'EINVOICE_WEBHOOKS_PURGE_INTERVAL_MS', 3_600_000),
    maxConcurrentPerTenant: envInteger(env, 'EINVOICE_WEBHOOKS_MAX_CONCURRENT_PER_TENANT', 2),
    busyDelayMs: envDuration(env, 'EINVOICE_WEBHOOKS_BUSY_DELAY', '5s'),
  });
}
