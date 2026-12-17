import { Logger } from '@nestjs/common';
import type { DueDeliveryScheduler } from '../delivery/due-delivery-scheduler.js';
import type { DueWebhookScheduler } from '../webhook/due-webhook-scheduler.js';
import type { DueDocumentScheduler } from './due-document-scheduler.js';
import { describeError } from './fixed-delay-scheduler.js';
import type { InProcessDispatcher } from './in-process-dispatcher.js';
import type { PeriodicTask } from './periodic-task.js';
import type { ScheduledTaskRuns } from './scheduled-task-runs.js';

/** Margen sobre el tiempo restante del tick para el lease de una tarea periódica. */
const LEASE_MARGIN_MS = 5_000;

/** Tiempo que debe quedarle al tick para empezar una tarea periódica: con menos apenas haría nada antes de parar. */
const MIN_TASK_MS = 5_000;

export interface TickSummary {
  dispatched: number;
  tasks: string[];
  elapsedMs: number;
}

/**
 * Un tick del procesamiento sin worker continuo: encola lo vencido, despacha el outbox en proceso y, con el tiempo
 * que quede, ejecuta las tareas periódicas que le toquen. Varios ticks a la vez son seguros: el outbox se reclama
 * con SKIP LOCKED y cada tarea periódica con un reclamo atómico.
 */
export class TickService {
  private readonly logger = new Logger(TickService.name);

  constructor(
    private readonly due: DueDocumentScheduler,
    private readonly dueDeliveries: DueDeliveryScheduler,
    private readonly dueWebhooks: DueWebhookScheduler,
    private readonly dispatcher: InProcessDispatcher,
    private readonly runs: ScheduledTaskRuns,
    private readonly tasks: readonly PeriodicTask[],
  ) {}

  async tick(budgetMs: number): Promise<TickSummary> {
    const started = Date.now();
    const deadline = started + budgetMs;
    await this.due.enqueueDue();
    await this.dueDeliveries.enqueueDue();
    await this.enqueueDueWebhooks();
    const dispatched = await this.dispatcher.dispatchPending(deadline);
    const tasks: string[] = [];
    for (const task of this.tasks) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_TASK_MS) break;
      // El lease cubre toda la pasada, así no vence mientras la tarea sigue.
      const claim = await this.runs.claim(task.name, task.intervalMs, remaining + LEASE_MARGIN_MS);
      if (claim === null) continue;
      tasks.push(task.name);
      let cursor = claim.cursor;
      try {
        cursor = await task.run(deadline, claim.cursor);
      } catch (error) {
        this.logger.warn(`La tarea ${task.name} falló: ${describeError(error)}`);
      }
      if (!(await this.runs.finish(task.name, claim.claimedUntil, cursor))) {
        this.logger.warn(`La tarea ${task.name} tardó más que su reclamo y otra instancia la retomó`);
      }
    }
    return { dispatched, tasks, elapsedMs: Date.now() - started };
  }

  /** Los avisos son un añadido: si su planificador falla, el resto del tick sigue. */
  private async enqueueDueWebhooks(): Promise<void> {
    try {
      await this.dueWebhooks.enqueueDue();
    } catch (error) {
      this.logger.warn(`No se pudieron encolar los avisos vencidos: ${describeError(error)}`);
    }
  }
}
