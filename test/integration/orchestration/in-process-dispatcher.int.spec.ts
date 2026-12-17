import { randomUUID } from 'node:crypto';
import { type Kysely, sql } from 'kysely';
import { loadConfig } from '../../../src/config/app-config.js';
import { createDatabase } from '../../../src/database/database.module.js';
import type { DB } from '../../../src/database/schema.js';
import { type ClaimedEvent, InProcessDispatcher } from '../../../src/orchestration/in-process-dispatcher.js';
import { migratedDatabase } from '../../support/containers.js';
import { EVENT_RESERVED } from '../../../src/billing/document-issuer.js';
import { DELIVERY_REQUESTED } from '../../../src/delivery/delivery.controller.js';
import { DELIVERY_DUE } from '../../../src/delivery/due-delivery-scheduler.js';
import { DOCUMENT_AUTHORIZED } from '../../../src/orchestration/document-pipeline.js';
import { RETRY_REQUESTED } from '../../../src/orchestration/document-retry.controller.js';
import { DOCUMENT_DUE } from '../../../src/orchestration/due-document-scheduler.js';
import { WEBHOOK_DUE, WEBHOOK_TEST } from '../../../src/webhook/due-webhook-scheduler.js';
import { testEnv } from '../../support/test-env.js';

// Reclamo del outbox en proceso: concurrente sin repetir eventos y acotado a un agregado.
let database: Awaited<ReturnType<typeof migratedDatabase>>;
let db: Kysely<DB>;
let dispatcher: InProcessDispatcher;
let tenant: string;
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

beforeAll(async () => {
  database = await migratedDatabase();
  db = createDatabase(
    loadConfig({ ...testEnv, DATABASE_URL: database.databaseUrl }).database,
  );
  dispatcher = new InProcessDispatcher(db, {}, 1_000);
  tenant = (
    await sql<{
      id: string;
    }>`INSERT INTO tenants (name) VALUES ('Empresa') RETURNING id`.execute(db)
  ).rows[0]!.id;
}, 300_000);
afterAll(async () => {
  await db?.destroy();
  await database?.stop();
});

beforeEach(async () => {
  await sql`DELETE FROM outbox_events`.execute(db);
  for (const [aggregate, type] of [
    [A, 'DOCUMENT_RESERVED'],
    [A, 'DOCUMENT_DUE'],
    [B, 'DOCUMENT_RESERVED'],
  ] as const) {
    await sql`INSERT INTO outbox_events (tenant_id, aggregate_id, event_type, payload)
      VALUES (${tenant}, ${aggregate}, ${type}, '{}'::jsonb)`.execute(db);
  }
});

it('dos reclamos concurrentes devuelven conjuntos disjuntos cuya unión son los tres eventos', async () => {
  const [first, second] = await Promise.all([
    dispatcher.claim(10),
    dispatcher.claim(10),
  ]);

  const ids = [...first, ...second].map((e) => e.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toHaveLength(3);
  const { rows } = await sql<{
    n: string;
  }>`SELECT count(*) AS n FROM outbox_events WHERE dispatched_at IS NULL`.execute(
    db,
  );
  expect(rows[0]!.n).toBe('0');
});

it('claim con ámbito solo devuelve los de esa empresa y ese agregado', async () => {
  const foreign = '99999999-9999-4999-8999-999999999999';
  expect(await dispatcher.claim(10, { tenantId: foreign, aggregateId: A })).toEqual([]);

  const claimed = await dispatcher.claim(10, { tenantId: tenant, aggregateId: A });

  expect(claimed).toHaveLength(2);
  expect(
    claimed.every((e) => e.aggregateId === A && e.tenantId === tenant),
  ).toBe(true);
  expect(await dispatcher.claim(10, { tenantId: tenant, aggregateId: A })).toEqual([]);
  expect(await dispatcher.claim(10)).toHaveLength(1);
});

it('dispatchPending ejecuta un manejador por agregado y deja el outbox despachado', async () => {
  const seen: string[] = [];
  const real = new InProcessDispatcher(
    db,
    { 'document.issue': async (e) => void seen.push(e.aggregateId) },
    1_000,
  );

  const done = await real.dispatchPending(Date.now() + 30_000);

  expect(done).toBe(2);
  expect(seen.sort()).toEqual([A, B]);
  expect(await real.claim(10)).toEqual([]);
});

it('los eventos que no llegaron a empezar por falta de tiempo vuelven al outbox', async () => {
  // Margen justo para reclamar pero no para empezar el segundo manejador.
  let clock = 0;
  const handlers = {
    'document.issue': async () => {
      clock = 1;
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
  };
  const tight = new InProcessDispatcher(db, handlers, 300);
  const deadline = Date.now() + 450;

  const done = await tight.dispatchPending(deadline);

  expect(clock).toBe(1);
  expect(done).toBe(1);
  expect(await tight.claim(10)).toHaveLength(1);
});

describe('los avisos van al final', () => {
  const seen: string[] = [];
  const insert = (aggregate: string, type: string, secondsAgo: number) =>
    sql`INSERT INTO outbox_events (tenant_id, aggregate_id, event_type, payload, created_at)
      VALUES (${tenant}, ${aggregate}, ${type}, '{}'::jsonb, now() - make_interval(secs => ${secondsAgo}))`.execute(db);

  beforeEach(async () => {
    seen.length = 0;
    await sql`DELETE FROM outbox_events`.execute(db);
  });

  it('aunque sean los más antiguos, ningún aviso se ejecuta antes que el resto de eventos', async () => {
    const webhooks = [WEBHOOK_DUE, WEBHOOK_TEST];
    const others = [
      EVENT_RESERVED,
      DOCUMENT_DUE,
      RETRY_REQUESTED,
      DOCUMENT_AUTHORIZED,
      DELIVERY_DUE,
      DELIVERY_REQUESTED,
    ];
    for (const type of webhooks) await insert(randomUUID(), type, 3_600);
    for (const type of others) await insert(randomUUID(), type, 10);
    const record = async (event: ClaimedEvent) => void seen.push(event.eventType);
    const all = new InProcessDispatcher(
      db,
      { 'document.issue': record, 'document.deliver': record, 'webhook.deliver': record },
      1_000,
    );

    await all.dispatchPending(Date.now() + 30_000);

    expect(seen).toHaveLength(webhooks.length + others.length);
    expect(seen.slice(0, others.length).sort()).toEqual([...others].sort());
    expect(seen.slice(others.length).sort()).toEqual([...webhooks].sort());
  });

  it('lo que un comprobante encola al avanzar también sale antes que los avisos', async () => {
    await insert(B, WEBHOOK_DUE, 3_600);
    await insert(A, EVENT_RESERVED, 10);
    const chained = new InProcessDispatcher(
      db,
      {
        'document.issue': async (event) => {
          seen.push(event.eventType);
          await insert(A, DOCUMENT_AUTHORIZED, 0);
        },
        'document.deliver': async (event) => void seen.push(event.eventType),
        'webhook.deliver': async (event) => void seen.push(event.eventType),
      },
      1_000,
    );

    await chained.dispatchPending(Date.now() + 30_000);

    expect(seen).toEqual([EVENT_RESERVED, DOCUMENT_AUTHORIZED, WEBHOOK_DUE]);
  });
});
