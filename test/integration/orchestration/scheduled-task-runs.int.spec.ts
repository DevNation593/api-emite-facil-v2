import type { Kysely } from 'kysely';
import pg from 'pg';
import { DATABASE } from '../../../src/database/database.module.js';
import type { DB } from '../../../src/database/schema.js';
import { ScheduledTaskRuns } from '../../../src/orchestration/scheduled-task-runs.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Las tareas periódicas se reclaman en una tabla: una sola instancia las ejecuta por intervalo.
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let runs: ScheduledTaskRuns;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, { EINVOICE_WORKER_ENABLED: 'false' });
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  runs = new ScheduledTaskRuns(testApp.app.get<Kysely<DB>>(DATABASE));
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

const sqlOn = (name: string, set: string) => db.query(`UPDATE scheduled_task_runs SET ${set} WHERE name = $1`, [name]);

it('elPrimerReclamoGanaYElSegundoInmediatoNo', async () => {
  expect(await runs.claim('t1', 60_000, 10_000)).toEqual({ cursor: null });
  expect(await runs.claim('t1', 60_000, 10_000)).toBeNull();
});

it('trasCompletarEsperaAlIntervalo', async () => {
  await runs.claim('t2', 60_000, 10_000);
  await runs.finish('t2', null);
  expect(await runs.claim('t2', 60_000, 10_000)).toBeNull();
  await sqlOn('t2', "last_completed_at = now() - interval '61 seconds'");
  expect(await runs.claim('t2', 60_000, 10_000)).toEqual({ cursor: null });
});

it('conCursorPendienteSeReclamaSinEsperar', async () => {
  await runs.claim('t3', 60_000, 10_000);
  await runs.finish('t3', 'k1');
  expect(await runs.claim('t3', 60_000, 10_000)).toEqual({ cursor: 'k1' });
});

it('dosReclamosConcurrentesSoloUnoGana', async () => {
  const results = await Promise.all([runs.claim('t4', 60_000, 10_000), runs.claim('t4', 60_000, 10_000)]);
  expect(results.filter((r) => r !== null)).toHaveLength(1);
});

it('unReclamoVencidoSePuedeReclamarDeNuevo', async () => {
  await runs.claim('t5', 60_000, 10_000);
  expect(await runs.claim('t5', 60_000, 10_000)).toBeNull();
  await sqlOn('t5', "claimed_until = now() - interval '1 second'");
  expect(await runs.claim('t5', 60_000, 10_000)).toEqual({ cursor: null });
});
