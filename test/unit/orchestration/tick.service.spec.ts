import { Logger } from '@nestjs/common';
import type { PeriodicTask } from '../../../src/orchestration/periodic-task.js';
import { TickService } from '../../../src/orchestration/tick.service.js';

// El tick con colaboradores falsos y reloj fijo: cuándo reclama una tarea periódica y cómo la cierra. Lo demás se
// prueba en integración.
const NOW = new Date('2026-12-17T12:00:00Z');
const BUDGET = 45_000;

type Runs = ConstructorParameters<typeof TickService>[4];

function build(dispatchMs: number, tasks: PeriodicTask[], finished = true) {
  const claim = vi.fn(async (name: string) => ({ cursor: `cursor-${name}`, claimedUntil: `marca-${name}` }));
  const finish = vi.fn(async () => finished);
  const scheduler = { enqueueDue: async () => 0 };
  const service = new TickService(
    scheduler as never,
    scheduler as never,
    scheduler as never,
    {
      dispatchPending: async () => {
        vi.setSystemTime(Date.now() + dispatchMs);
        return 0;
      },
    } as never,
    { claim, finish } as unknown as Runs,
    tasks,
  );
  return { service, claim, finish };
}

const task = (name: string, run: PeriodicTask['run'] = async () => null): PeriodicTask => ({
  name,
  intervalMs: 60_000,
  run,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('no reclama una tarea con menos de 5 s por delante', async () => {
  const { service, claim } = build(BUDGET - 4_999, [task('a')]);

  expect((await service.tick(BUDGET)).tasks).toEqual([]);

  expect(claim).not.toHaveBeenCalled();
});

it('con 5 s justos la reclama, y deja sin reclamar la siguiente si ya no queda el mínimo', async () => {
  const deadlines: number[] = [];
  const slow = task('a', async (deadline) => {
    deadlines.push(deadline);
    vi.setSystemTime(Date.now() + 1);
    return null;
  });
  const { service, claim } = build(BUDGET - 5_000, [slow, task('b')]);

  expect((await service.tick(BUDGET)).tasks).toEqual(['a']);

  expect(claim).toHaveBeenCalledTimes(1);
  expect(deadlines).toEqual([NOW.getTime() + BUDGET]);
});

it('cierra cada tarea con la marca de su propio reclamo', async () => {
  const { service, finish } = build(0, [task('a', async () => 'sigue-aqui'), task('b')]);

  await service.tick(BUDGET);

  expect(finish.mock.calls).toEqual([
    ['a', 'marca-a', 'sigue-aqui'],
    ['b', 'marca-b', null],
  ]);
});

it('si el reclamo ya es de otro, lo avisa y sigue con las demás tareas', async () => {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const { service } = build(0, [task('a'), task('b')], false);

  expect((await service.tick(BUDGET)).tasks).toEqual(['a', 'b']);

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('tarea a'));
});
