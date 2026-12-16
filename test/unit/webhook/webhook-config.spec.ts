import { createWebhookConfig, type WebhookConfig } from '../../../src/webhook/webhook-config.js';

// Las comprobaciones de webhook/WebhookProperties.java.
const SECOND = 1_000;

function config(overrides: Partial<WebhookConfig> = {}): WebhookConfig {
  return createWebhookConfig({
    enabled: true,
    allowInsecureHttp: false,
    allowPrivateAddresses: false,
    maxSubscriptions: 10,
    retryBackoffMs: 30 * SECOND,
    retryMaxBackoffMs: 6 * 3_600 * SECOND,
    retryMaxAttempts: 14,
    sendLeaseMs: 120 * SECOND,
    connectTimeoutMs: 5 * SECOND,
    totalTimeoutMs: 10 * SECOND,
    disableAfterFailures: 100,
    disableAfterFailingForMs: 3 * 86_400 * SECOND,
    secretOverlapMs: 86_400 * SECOND,
    historyRetentionMs: 90 * 86_400 * SECOND,
    purgeIntervalMs: 3_600_000,
    maxConcurrentPerTenant: 2,
    busyDelayMs: 5 * SECOND,
    ...overrides,
  });
}

it('acepta los valores por defecto', () => {
  expect(config().maxSubscriptions).toBe(10);
});

it.each([
  ['historyRetentionMs', 'history-retention'],
  ['busyDelayMs', 'busy-delay'],
  ['retryBackoffMs', 'retry-backoff'],
  ['retryMaxBackoffMs', 'retry-max-backoff'],
  ['sendLeaseMs', 'send-lease'],
  ['connectTimeoutMs', 'connect-timeout'],
  ['totalTimeoutMs', 'total-timeout'],
  ['secretOverlapMs', 'secret-overlap'],
  ['disableAfterFailingForMs', 'disable-after-failing-for'],
] as const)('%s en cero se rechaza', (field, name) => {
  expect(() => config({ [field]: 0 })).toThrow(`einvoice.webhooks.${name} debe ser mayor que cero`);
});

it.each([
  ['maxConcurrentPerTenant', 'max-concurrent-per-tenant'],
  ['maxSubscriptions', 'max-subscriptions'],
  ['retryMaxAttempts', 'retry-max-attempts'],
  ['disableAfterFailures', 'disable-after-failures'],
] as const)('%s en cero se rechaza', (field, name) => {
  expect(() => config({ [field]: 0 })).toThrow(`einvoice.webhooks.${name} debe ser al menos 1`);
});

it('el plazo de envío debe superar el plazo total de un intento', () => {
  expect(() => config({ sendLeaseMs: 10 * SECOND })).toThrow(
    'einvoice.webhooks.send-lease debe ser mayor que total-timeout',
  );
  expect(() => config({ sendLeaseMs: 10 * SECOND + 1 })).not.toThrow();
});
