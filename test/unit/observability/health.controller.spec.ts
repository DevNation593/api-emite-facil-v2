import type { Response } from 'express';
import type { Redis } from 'ioredis';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { loadConfig } from '../../../src/config/app-config.js';
import type { DB } from '../../../src/database/schema.js';
import type { RabbitConnection } from '../../../src/infrastructure/rabbit.module.js';
import { HealthController } from '../../../src/observability/health.controller.js';
import { testEnv } from '../../support/test-env.js';

// Con el broker caído, la salud solo depende de él si esta instancia (u otra, sin modo tick) lo usa.
const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});
const redis = { status: 'ready', ping: async () => 'PONG' } as unknown as Redis;
const TICK = { EINVOICE_TICK_SECRET: 's'.repeat(32), SRI_CONNECT_TIMEOUT: '5s', SRI_READ_TIMEOUT: '20s' };

async function healthWith(env: NodeJS.ProcessEnv): Promise<{ status: number; rabbitProbes: number }> {
  const ensureOpen = vi.fn(async () => {
    throw new Error('broker caído');
  });
  const controller = new HealthController(
    db,
    redis,
    { ensureOpen } as unknown as RabbitConnection,
    loadConfig({ ...testEnv, ...env }),
  );
  let status = 0;
  const res = {
    status: (code: number) => void (status = code),
    setHeader: () => undefined,
    end: () => undefined,
  } as unknown as Response;
  await controller.health(res);
  return { status, rabbitProbes: ensureOpen.mock.calls.length };
}

it('modo tick con el worker apagado: RABBITMQ_URL olvidada no abre conexión ni da 503', async () => {
  expect(await healthWith({ ...TICK, EINVOICE_WORKER_ENABLED: 'false' })).toEqual({ status: 200, rabbitProbes: 0 });
});

it.each([
  ['sin modo tick y sin worker', { EINVOICE_WORKER_ENABLED: 'false' }],
  ['sin modo tick y con worker', {}],
  ['con los dos', TICK],
])('%s: el broker cuenta como siempre', async (_name, env) => {
  expect(await healthWith(env)).toEqual({ status: 503, rabbitProbes: 1 });
});
