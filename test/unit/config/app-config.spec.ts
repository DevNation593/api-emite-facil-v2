import { authLink, loadConfig, tickMode } from '../../../src/config/app-config.js';

const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
const JWT_SECRET = 'x'.repeat(32);

const base = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: 'postgresql://app:secreta@localhost:5432/einvoice',
  RABBITMQ_URL: 'amqp://einvoice:secreta@localhost:5672',
  EINVOICE_MASTER_KEY: MASTER_KEY,
  EINVOICE_JWT_SECRET: JWT_SECRET,
  EINVOICE_WEB_URL: 'http://localhost:3000',
  S3_BUCKET: 'einvoice',
  S3_ACCESS_KEY_ID: 'clave',
  S3_SECRET_ACCESS_KEY: 'muy-secreta',
});

function without(name: string): NodeJS.ProcessEnv {
  const env = base();
  delete env[name];
  return env;
}

function messageOf(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('se esperaba un error');
}

describe('entrega', () => {
  it('por defecto está apagada, con sus plazos por defecto', () => {
    expect(loadConfig(base()).delivery).toEqual({
      email: { enabled: false, from: null },
      retryBackoffMs: 60_000,
      retryMaxBackoffMs: 6 * 3_600_000,
      retryMaxAttempts: 12,
      sendLeaseMs: 600_000,
      maxPerDocument: 10,
    });
  });

  it.each(['true', 'TRUE', 'on', 'yes', '1'])('DELIVERY_EMAIL_ENABLED=%s la habilita', (value) => {
    const env = { ...base(), DELIVERY_EMAIL_ENABLED: value, DELIVERY_EMAIL_FROM: 'facturas@plataforma.test' };
    expect(loadConfig(env).delivery.email).toEqual({ enabled: true, from: 'facturas@plataforma.test' });
  });

  it.each(['false', 'off', 'no', '0', ''])('DELIVERY_EMAIL_ENABLED=%s la deja apagada', (value) => {
    expect(loadConfig({ ...base(), DELIVERY_EMAIL_ENABLED: value }).delivery.email.enabled).toBe(false);
  });

  it('un valor que no es booleano no arranca', () => {
    expect(messageOf({ ...base(), DELIVERY_EMAIL_ENABLED: 'quizá' })).toBe('DELIVERY_EMAIL_ENABLED debe ser true o false');
  });

  it.each([undefined, '', 'no-es-un-correo', 'Nombre <a@b.test>'])('habilitada con el remitente %s no arranca', (from) => {
    const env: NodeJS.ProcessEnv = { ...base(), DELIVERY_EMAIL_ENABLED: 'true' };
    if (from !== undefined) env.DELIVERY_EMAIL_FROM = from;
    expect(messageOf(env)).toContain('einvoice.delivery.email.from');
  });

  it('lee los plazos y los topes', () => {
    const config = loadConfig({
      ...base(),
      EINVOICE_DELIVERY_RETRY_BACKOFF: '1s',
      EINVOICE_DELIVERY_RETRY_MAX_BACKOFF: '2m',
      EINVOICE_DELIVERY_RETRY_MAX_ATTEMPTS: '3',
      EINVOICE_DELIVERY_SEND_LEASE: '30s',
      EINVOICE_DELIVERY_MAX_PER_DOCUMENT: '4',
    });
    expect(config.delivery).toMatchObject({
      retryBackoffMs: 1_000,
      retryMaxBackoffMs: 120_000,
      retryMaxAttempts: 3,
      sendLeaseMs: 30_000,
      maxPerDocument: 4,
    });
    expect(messageOf({ ...base(), EINVOICE_DELIVERY_SEND_LEASE: 'x' })).toContain('EINVOICE_DELIVERY_SEND_LEASE');
    expect(messageOf({ ...base(), EINVOICE_DELIVERY_MAX_PER_DOCUMENT: '0' })).toContain('max-per-document');
  });
});

describe('loadConfig', () => {
  it('aplica los valores por defecto con un entorno mínimo válido', () => {
    const config = loadConfig(base());
    expect(config.port).toBe(8080);
    expect(config.database).toMatchObject({
      host: 'localhost',
      poolSize: 5,
      poolMinIdle: 1,
    });
    expect(config.rabbit).toMatchObject({
      host: 'localhost',
      port: 5672,
      vhost: '/',
      tls: false,
    });
    expect(config.redis).toEqual({ url: 'redis://localhost:6379', timeoutMs: 500 });
    expect(config.workerEnabled).toBe(true);
    expect(config.logFormat).toBe('text');
    expect(config.masterKey.equals(Buffer.alloc(32, 7))).toBe(true);
    expect(config.auth.jwtSecret).toBe(JWT_SECRET);
    expect(config.auth.webUrl.href).toBe('http://localhost:3000/');
    expect(config.metricsToken).toBeNull();
    expect(config.rateLimit).toEqual({ requestsPerMinute: 1200, writesPerMinute: 300 });
    expect(config.sri.enabledEnvironments).toEqual([]);
    expect(config.providerRuc).toBeNull();
  });

  it('lee las variables opcionales', () => {
    const config = loadConfig({
      ...base(),
      DB_POOL_SIZE: '9',
      DB_POOL_MIN_IDLE: '2',
      REDIS_URL: 'rediss://:clave@cache:6380',
      REDIS_TIMEOUT: '2s',
      LOGGING_STRUCTURED_FORMAT_CONSOLE: 'logstash',
      EINVOICE_METRICS_TOKEN: ` ${'a'.repeat(24)} `,
      EINVOICE_RATE_LIMIT_REQUESTS: '10',
      EINVOICE_RATE_LIMIT_WRITES: '5',
      SRI_ENABLED_ENVIRONMENTS: '1',
    });
    expect(config.database).toMatchObject({ poolSize: 9, poolMinIdle: 2 });
    expect(config.redis).toEqual({ url: 'rediss://:clave@cache:6380', timeoutMs: 2000 });
    expect(config.logFormat).toBe('json');
    expect(config.metricsToken).toBe('a'.repeat(24));
    expect(config.rateLimit).toEqual({ requestsPerMinute: 10, writesPerMinute: 5 });
    expect(config.sri.enabledEnvironments).toEqual(['1']);
  });

  it('SERVER_PORT gana a PORT', () => {
    expect(loadConfig({ ...base(), PORT: '9000' }).port).toBe(9000);
    expect(loadConfig({ ...base(), PORT: '9000', SERVER_PORT: '9100' }).port).toBe(9100);
  });

  it('el worker sondea cada 2 s con 1 a 4 consumidores por defecto, y lee sus variables', () => {
    expect(loadConfig(base()).worker).toEqual({ pollIntervalMs: 2000, consumers: 1, maxConsumers: 4 });
    expect(
      loadConfig({
        ...base(),
        EINVOICE_WORKER_POLL_INTERVAL_MS: '500',
        EINVOICE_WORKER_CONSUMERS: '2',
        EINVOICE_WORKER_MAX_CONSUMERS: '2',
      }).worker,
    ).toEqual({ pollIntervalMs: 500, consumers: 2, maxConsumers: 2 });
  });

  it('los valores del worker son enteros positivos, con el máximo de consumidores no menor que el mínimo', () => {
    expect(() => loadConfig({ ...base(), EINVOICE_WORKER_POLL_INTERVAL_MS: '0' })).toThrow(
      'EINVOICE_WORKER_POLL_INTERVAL_MS',
    );
    expect(() => loadConfig({ ...base(), EINVOICE_WORKER_CONSUMERS: 'dos' })).toThrow('EINVOICE_WORKER_CONSUMERS');
    expect(() => loadConfig({ ...base(), EINVOICE_WORKER_CONSUMERS: '5' })).toThrow(
      'EINVOICE_WORKER_MAX_CONSUMERS no puede ser menor que EINVOICE_WORKER_CONSUMERS',
    );
  });

  it('la verificación de integridad revisa 2000 artefactos cada 15 min, la primera al minuto, y lee sus variables', () => {
    expect(loadConfig(base()).integrity).toEqual({ batchSize: 2000, intervalMs: 900_000, initialDelayMs: 60_000 });
    expect(
      loadConfig({
        ...base(),
        EINVOICE_INTEGRITY_BATCH_SIZE: '10',
        EINVOICE_INTEGRITY_INTERVAL_MS: '5000',
        EINVOICE_INTEGRITY_INITIAL_DELAY_MS: '0',
      }).integrity,
    ).toEqual({ batchSize: 10, intervalMs: 5000, initialDelayMs: 0 });
    expect(() => loadConfig({ ...base(), EINVOICE_INTEGRITY_BATCH_SIZE: '0' })).toThrow(
      'EINVOICE_INTEGRITY_BATCH_SIZE',
    );
    expect(() => loadConfig({ ...base(), EINVOICE_INTEGRITY_INTERVAL_MS: 'x' })).toThrow(
      'EINVOICE_INTEGRITY_INTERVAL_MS',
    );
  });

  it('el traslado al bucket mueve 500 archivos por minuto, el primero a los 30 s, y lee sus variables', () => {
    expect(loadConfig(base()).relocation).toEqual({ batchSize: 500, intervalMs: 60_000, initialDelayMs: 30_000 });
    expect(
      loadConfig({
        ...base(),
        EINVOICE_RELOCATION_BATCH_SIZE: '10',
        EINVOICE_RELOCATION_INTERVAL_MS: '5000',
        EINVOICE_RELOCATION_INITIAL_DELAY_MS: '0',
      }).relocation,
    ).toEqual({ batchSize: 10, intervalMs: 5000, initialDelayMs: 0 });
    expect(() => loadConfig({ ...base(), EINVOICE_RELOCATION_BATCH_SIZE: '0' })).toThrow(
      'EINVOICE_RELOCATION_BATCH_SIZE',
    );
  });

  it('la limpieza de huérfanos borra lo de más de 7 días una vez al día, nunca con menos de una hora', () => {
    expect(loadConfig(base()).orphans).toEqual({
      minAgeMs: 604_800_000,
      intervalMs: 86_400_000,
      initialDelayMs: 300_000,
    });
    expect(
      loadConfig({
        ...base(),
        EINVOICE_ORPHANS_MIN_AGE_MS: '3600000',
        EINVOICE_ORPHANS_INTERVAL_MS: '5000',
        EINVOICE_ORPHANS_INITIAL_DELAY_MS: '0',
      }).orphans,
    ).toEqual({ minAgeMs: 3_600_000, intervalMs: 5000, initialDelayMs: 0 });
    // Con un plazo corto podría borrar el objeto de una transacción que aún no se confirma.
    expect(() => loadConfig({ ...base(), EINVOICE_ORPHANS_MIN_AGE_MS: '60000' })).toThrow(
      'EINVOICE_ORPHANS_MIN_AGE_MS',
    );
  });

  it('EINVOICE_WORKER_ENABLED=false desactiva el worker', () => {
    expect(loadConfig({ ...base(), EINVOICE_WORKER_ENABLED: 'false' }).workerEnabled).toBe(false);
    expect(loadConfig({ ...base(), EINVOICE_WORKER_ENABLED: 'true' }).workerEnabled).toBe(true);
  });

  it('EINVOICE_MASTER_KEY ausente, no Base64 o de 16 bytes es un error que nombra la variable', () => {
    for (const env of [
      without('EINVOICE_MASTER_KEY'),
      { ...base(), EINVOICE_MASTER_KEY: 'no es base64!!' },
      { ...base(), EINVOICE_MASTER_KEY: Buffer.alloc(16, 1).toString('base64') },
    ]) {
      expect(messageOf(env)).toContain('EINVOICE_MASTER_KEY');
    }
  });

  it('EINVOICE_JWT_SECRET de 31 bytes es un error; de 32 vale', () => {
    expect(messageOf({ ...base(), EINVOICE_JWT_SECRET: 'x'.repeat(31) })).toContain(
      'EINVOICE_JWT_SECRET',
    );
    expect(() => loadConfig({ ...base(), EINVOICE_JWT_SECRET: 'x'.repeat(32) })).not.toThrow();
    // Cuenta bytes UTF-8, no caracteres: 16 caracteres de 2 bytes.
    expect(() => loadConfig({ ...base(), EINVOICE_JWT_SECRET: 'ñ'.repeat(16) })).not.toThrow();
  });

  it('EINVOICE_WEB_URL debe ser http(s) absoluta sin parámetros ni fragmento', () => {
    for (const env of [
      without('EINVOICE_WEB_URL'),
      { ...base(), EINVOICE_WEB_URL: 'ftp://web' },
      { ...base(), EINVOICE_WEB_URL: 'localhost:3000' },
      { ...base(), EINVOICE_WEB_URL: 'http://web/?a=1' },
      { ...base(), EINVOICE_WEB_URL: 'http://web/#x' },
    ]) {
      expect(messageOf(env)).toContain('EINVOICE_WEB_URL');
    }
  });

  it('EINVOICE_METRICS_TOKEN corto es un error', () => {
    expect(messageOf({ ...base(), EINVOICE_METRICS_TOKEN: 'corto' })).toContain(
      'EINVOICE_METRICS_TOKEN',
    );
  });

  it('SRI_ENABLED_ENVIRONMENTS=1,2 sin EINVOICE_PROVIDER_RUC es un error', () => {
    const env = { ...base(), SRI_ENABLED_ENVIRONMENTS: '1,2' };
    expect(messageOf(env)).toContain('EINVOICE_PROVIDER_RUC');
    const config = loadConfig({ ...env, EINVOICE_PROVIDER_RUC: '1790012345001' });
    expect(config.sri.enabledEnvironments).toEqual(['1', '2']);
    expect(config.providerRuc).toBe('1790012345001');
  });

  it('EINVOICE_PROVIDER_RUC debe tener 13 dígitos aunque no haya ambientes SRI', () => {
    expect(messageOf({ ...base(), EINVOICE_PROVIDER_RUC: 'abc' })).toContain(
      'EINVOICE_PROVIDER_RUC',
    );
    expect(
      messageOf({
        ...base(),
        SRI_ENABLED_ENVIRONMENTS: '1,2',
        EINVOICE_PROVIDER_RUC: '123456789012',
      }),
    ).toContain('13 dígitos');
    expect(
      loadConfig({ ...base(), EINVOICE_PROVIDER_RUC: '1790012345001' }).providerRuc,
    ).toBe('1790012345001');
    expect(loadConfig({ ...base(), EINVOICE_PROVIDER_RUC: '   ' }).providerRuc).toBeNull();
  });

  it('SRI_ENABLED_ENVIRONMENTS rechaza ambientes desconocidos', () => {
    expect(messageOf({ ...base(), SRI_ENABLED_ENVIRONMENTS: '3' })).toContain(
      'SRI_ENABLED_ENVIRONMENTS',
    );
  });

  it('DATABASE_URL y RABBITMQ_URL son obligatorias y sus errores no filtran la contraseña', () => {
    expect(messageOf(without('DATABASE_URL'))).toContain('DATABASE_URL');
    const message = messageOf({ ...base(), RABBITMQ_URL: 'http://u:secreta@mq' });
    expect(message).toContain('RABBITMQ_URL');
    expect(message).not.toContain('secreta');
  });

  it('los enteros inválidos nombran la variable', () => {
    expect(messageOf({ ...base(), DB_POOL_SIZE: '0' })).toContain('DB_POOL_SIZE');
    expect(messageOf({ ...base(), SERVER_PORT: 'abc' })).toContain('SERVER_PORT');
  });
});

describe('configuración de autenticación y correo', () => {
  it('los plazos y límites por defecto', () => {
    const { auth } = loadConfig(base());
    expect(auth).toMatchObject({
      accessTokenTtlMs: 15 * 60_000,
      sessionTtlMs: 12 * 3_600_000,
      verificationTtlMs: 24 * 3_600_000,
      resetTtlMs: 3_600_000,
      maxLoginFailures: 5,
      lockoutMs: 15 * 60_000,
      publicRequestsPerMinute: 20,
      trustedProxyHops: 1,
    });
  });

  it('EINVOICE_TRUSTED_PROXY_HOPS se lee y debe ser al menos 1', () => {
    expect(loadConfig({ ...base(), EINVOICE_TRUSTED_PROXY_HOPS: '2' }).auth.trustedProxyHops).toBe(
      2,
    );
    for (const bad of ['0', '-1', 'dos']) {
      expect(messageOf({ ...base(), EINVOICE_TRUSTED_PROXY_HOPS: bad })).toContain(
        'EINVOICE_TRUSTED_PROXY_HOPS debe ser al menos 1',
      );
    }
  });

  it('la clave de firma cuenta bytes, no caracteres', () => {
    expect(() => loadConfig({ ...base(), EINVOICE_JWT_SECRET: 'ñ'.repeat(16) })).not.toThrow();
    expect(messageOf({ ...base(), EINVOICE_JWT_SECRET: 'ñ'.repeat(15) })).toContain(
      'EINVOICE_JWT_SECRET',
    );
  });

  it('la dirección de la web debe ser http(s) absoluta y sin parámetros', () => {
    for (const url of [
      '/relativa',
      'ftp://app.example.com',
      'https://app.example.com/?a=1',
      'https://app.example.com/#x',
    ]) {
      expect(messageOf({ ...base(), EINVOICE_WEB_URL: url })).toContain('EINVOICE_WEB_URL');
    }
  });

  it('authLink pone el código en el fragmento y quita la barra final', () => {
    const auth = loadConfig({
      ...base(),
      EINVOICE_WEB_URL: 'https://app.example.com/facturas/',
    }).auth;
    expect(authLink(auth.webUrl, '/verify-email', 'abc')).toBe(
      'https://app.example.com/facturas/verify-email#token=abc',
    );
    expect(authLink(new URL('http://localhost:3000'), '/reset', 't')).toBe(
      'http://localhost:3000/reset#token=t',
    );
  });

  it('el correo sin configurar da nulos, puerto 25 y STARTTLS activo', () => {
    expect(loadConfig(base()).mail).toEqual({
      host: null,
      port: 25,
      user: null,
      password: null,
      startTls: true,
      from: null,
    });
  });

  it('el correo lee las variables MAIL_*', () => {
    const mail = loadConfig({
      ...base(),
      MAIL_HOST: 'smtp.example.com',
      MAIL_PORT: '587',
      MAIL_USERNAME: 'apikey',
      MAIL_PASSWORD: 'secreta',
      SMTP_STARTTLS: 'false',
      DELIVERY_EMAIL_FROM: 'no-responder@example.com',
    }).mail;
    expect(mail).toEqual({
      host: 'smtp.example.com',
      port: 587,
      user: 'apikey',
      password: 'secreta',
      startTls: false,
      from: 'no-responder@example.com',
    });
  });
});

describe('límite de consumidor final', () => {
  it('vale 50.00 por defecto', () => {
    expect(loadConfig(base()).finalConsumerLimit).toBe('50.00');
  });

  it('se puede cambiar con EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT', () => {
    expect(
      loadConfig({ ...base(), EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT: '200' }).finalConsumerLimit,
    ).toBe('200');
    expect(
      loadConfig({ ...base(), EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT: '0.5' }).finalConsumerLimit,
    ).toBe('0.5');
  });

  it.each(['-1', 'abc', '50.001', '1e3', '50,00', '.5'])('rechaza %s', (value) => {
    expect(messageOf({ ...base(), EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT: value })).toContain(
      'EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT debe ser un monto decimal',
    );
  });
});

describe('avisos', () => {
  it('por defecto están apagados, con sus valores por defecto', () => {
    expect(loadConfig(base()).webhooks).toEqual({
      enabled: false,
      allowInsecureHttp: false,
      allowPrivateAddresses: false,
      maxSubscriptions: 10,
      retryBackoffMs: 30_000,
      retryMaxBackoffMs: 6 * 3_600_000,
      retryMaxAttempts: 14,
      sendLeaseMs: 120_000,
      connectTimeoutMs: 5_000,
      totalTimeoutMs: 10_000,
      disableAfterFailures: 100,
      disableAfterFailingForMs: 3 * 86_400_000,
      secretOverlapMs: 86_400_000,
      historyRetentionMs: 90 * 86_400_000,
      purgeIntervalMs: 3_600_000,
      maxConcurrentPerTenant: 2,
      busyDelayMs: 5_000,
    });
  });

  it('lee los interruptores y los plazos del entorno', () => {
    const config = loadConfig({
      ...base(),
      EINVOICE_WEBHOOKS_ENABLED: 'on',
      EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP: 'true',
      EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES: 'yes',
      EINVOICE_WEBHOOKS_MAX_SUBSCRIPTIONS: '3',
      EINVOICE_WEBHOOKS_TOTAL_TIMEOUT: '2s',
      EINVOICE_WEBHOOKS_SEND_LEASE: '3s',
      EINVOICE_WEBHOOKS_PURGE_INTERVAL_MS: '1000',
      EINVOICE_WEBHOOKS_MAX_CONCURRENT_PER_TENANT: '5',
    });
    expect(config.webhooks).toMatchObject({
      enabled: true,
      allowInsecureHttp: true,
      allowPrivateAddresses: true,
      maxSubscriptions: 3,
      totalTimeoutMs: 2_000,
      sendLeaseMs: 3_000,
      purgeIntervalMs: 1_000,
      maxConcurrentPerTenant: 5,
    });
  });

  it('un valor que no se entiende detiene el arranque', () => {
    expect(
      messageOf({ ...base(), EINVOICE_WEBHOOKS_ENABLED: 'quizá' }),
    ).toContain('EINVOICE_WEBHOOKS_ENABLED');
    expect(
      messageOf({ ...base(), EINVOICE_WEBHOOKS_RETRY_BACKOFF: 'x' }),
    ).toContain('EINVOICE_WEBHOOKS_RETRY_BACKOFF');
    expect(
      messageOf({ ...base(), EINVOICE_WEBHOOKS_SEND_LEASE: '10s' }),
    ).toContain('send-lease debe ser mayor que total-timeout');
  });
});

describe('almacenamiento de objetos', () => {
  it('lee el bucket y sus credenciales, con región auto, sin endpoint y sin path-style por defecto', () => {
    expect(loadConfig(base()).storage).toEqual({
      bucket: 'einvoice',
      endpoint: null,
      region: 'auto',
      accessKeyId: 'clave',
      secretAccessKey: 'muy-secreta',
      forcePathStyle: false,
    });
    expect(
      loadConfig({
        ...base(),
        S3_ENDPOINT: 'https://storage.googleapis.com',
        S3_REGION: 'us-east1',
        S3_FORCE_PATH_STYLE: 'true',
      }).storage,
    ).toMatchObject({ endpoint: 'https://storage.googleapis.com', region: 'us-east1', forcePathStyle: true });
  });

  it.each(['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])('sin %s no arranca', (name) => {
    expect(messageOf(without(name))).toContain(name);
  });

  it('un endpoint inválido no arranca y el error no lleva la clave secreta', () => {
    const message = messageOf({ ...base(), S3_ENDPOINT: 'no es una url' });
    expect(message).toContain('S3_ENDPOINT');
    expect(message).not.toContain('muy-secreta');
    expect(messageOf({ ...base(), S3_FORCE_PATH_STYLE: 'quizas' })).toContain('S3_FORCE_PATH_STYLE');
  });
});

describe('modo tick, RabbitMQ opcional y conexiones', () => {
  it('sin RABBITMQ_URL y sin worker, rabbit es nulo', () => {
    const env = { ...without('RABBITMQ_URL'), EINVOICE_WORKER_ENABLED: 'false' };
    expect(loadConfig(env).rabbit).toBeNull();
  });

  it('sin RABBITMQ_URL y con worker activo no arranca', () => {
    expect(() => loadConfig(without('RABBITMQ_URL'))).toThrow(/RABBITMQ_URL/);
    expect(() => loadConfig({ ...without('RABBITMQ_URL'), EINVOICE_WORKER_ENABLED: 'true' })).toThrow(
      /RABBITMQ_URL/,
    );
  });

  it('el secreto del tick necesita 32 caracteres', () => {
    expect(loadConfig({ ...base(), EINVOICE_TICK_SECRET: 's'.repeat(31) }).tick.secret).toBeNull();
    const fast = { SRI_CONNECT_TIMEOUT: '5s', SRI_READ_TIMEOUT: '20s' };
    expect(loadConfig({ ...base(), ...fast, EINVOICE_TICK_SECRET: 's'.repeat(32) }).tick.secret).toBe('s'.repeat(32));
    expect(loadConfig(base()).tick.secret).toBeNull();
  });

  it('presupuestos por defecto del tick', () => {
    const { tick } = loadConfig(base());
    expect(tick.budgetMs).toBe(45_000);
    expect(tick.inlineBudgetMs).toBe(50_000);
  });

  it('tickMode depende solo del secreto', () => {
    expect(tickMode(loadConfig(base()))).toBe(false);
    expect(tickMode(loadConfig({ ...base(), EINVOICE_TICK_SECRET: 's'.repeat(32), SRI_CONNECT_TIMEOUT: '5s', SRI_READ_TIMEOUT: '20s' }))).toBe(true);
  });

  it('el tamaño del pool es 1 en Vercel salvo que se fije', () => {
    expect(loadConfig({ ...base(), VERCEL: '1' }).database.poolSize).toBe(1);
    expect(loadConfig({ ...base(), VERCEL: '1', DB_POOL_SIZE: '4' }).database.poolSize).toBe(4);
    expect(loadConfig(base()).database.poolSize).toBe(5);
  });

  it('en modo tick los plazos del SRI deben caber en el presupuesto', () => {
    const env = { ...base(), EINVOICE_TICK_SECRET: 's'.repeat(32) };
    expect(() => loadConfig({ ...env, SRI_CONNECT_TIMEOUT: '10s', SRI_READ_TIMEOUT: '60s' })).toThrow(
      /EINVOICE_TICK_BUDGET_MS/,
    );
    expect(() => loadConfig({ ...env, SRI_CONNECT_TIMEOUT: '5s', SRI_READ_TIMEOUT: '20s' })).not.toThrow();
  });

  it('EINVOICE_DB_SEARCH_PATH_FROM_ROLE se lee, falso por defecto', () => {
    expect(loadConfig(base()).database.searchPathFromRole).toBe(false);
    expect(loadConfig({ ...base(), EINVOICE_DB_SEARCH_PATH_FROM_ROLE: 'true' }).database.searchPathFromRole).toBe(true);
  });
});
