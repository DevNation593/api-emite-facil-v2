import { periodicTasks, type PeriodicTaskDeps } from '../../../src/orchestration/periodic-tasks.js';
import { testConfig } from '../../support/test-env.js';

// Cada tarea periódica recibe el plazo de quien la llama: el del tick, o Infinity en el worker.
function build() {
  const deadlines: Record<string, number | undefined> = {};
  const deps = {
    authPurge: { purge: async (deadline?: number) => void (deadlines['auth-purge'] = deadline) },
    webhookPurge: {
      purge: async (deadline?: number) => {
        deadlines['webhook-purge'] = deadline;
        return 0;
      },
    },
    integrity: {
      scheduled: async (_batch: number, deadline?: number) => void (deadlines['artifact-integrity'] = deadline),
    },
    relocation: {
      scheduled: async (_batch: number, deadline?: number) => void (deadlines['file-relocation'] = deadline),
    },
    orphans: {
      sweepUntil: async (_now: Date, deadline: number) => {
        deadlines['orphan-objects'] = deadline;
        return { deleted: 0, next: null };
      },
    },
  } as unknown as PeriodicTaskDeps;
  return { deadlines, tasks: periodicTasks(deps, testConfig) };
}

it.each([[1_234], [Infinity]])('el plazo %s llega a las cinco tareas', async (deadline) => {
  const { deadlines, tasks } = build();

  for (const task of tasks) await task.run(deadline, null);

  expect(deadlines).toEqual({
    'auth-purge': deadline,
    'webhook-purge': deadline,
    'artifact-integrity': deadline,
    'file-relocation': deadline,
    'orphan-objects': deadline,
  });
});
