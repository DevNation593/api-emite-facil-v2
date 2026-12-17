import { type Kysely, sql } from 'kysely';
import { loadConfig } from '../../../src/config/app-config.js';
import { createDatabase } from '../../../src/database/database.module.js';
import type { DB } from '../../../src/database/schema.js';
import { InProcessDispatcher } from '../../../src/orchestration/in-process-dispatcher.js';
import { migratedDatabase } from '../../support/containers.js';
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

it('claim con un agregado solo devuelve los de ese agregado', async () => {
  const claimed = await dispatcher.claim(10, A);

  expect(claimed).toHaveLength(2);
  expect(
    claimed.every((e) => e.aggregateId === A && e.tenantId === tenant),
  ).toBe(true);
  expect(await dispatcher.claim(10, A)).toEqual([]);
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
