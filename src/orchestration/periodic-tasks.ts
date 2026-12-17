import { Logger } from '@nestjs/common';
import type { AppConfig } from '../config/app-config.js';
import { AUTH_PURGE_INTERVAL_MS, type AuthPurge } from '../identity/auth-purge.js';
import { ARTIFACT_INTEGRITY, type ArtifactIntegrityVerifier } from '../storage/artifact-integrity-verifier.js';
import { FILE_RELOCATION, type FileRelocation } from '../storage/file-relocation.js';
import { ORPHAN_OBJECTS, type OrphanObjects } from '../storage/orphan-objects.js';
import { WEBHOOK_PURGE, type WebhookHistoryPurge } from '../webhook/webhook-history-purge.js';
import { describeError } from './fixed-delay-scheduler.js';
import type { PeriodicTask } from './periodic-task.js';

/** Una tarea periódica con su espera inicial en modo worker (el tick no la usa: reclama por intervalo). */
export interface WorkerPeriodicTask extends PeriodicTask {
  initialDelayMs?: number;
}

export interface PeriodicTaskDeps {
  authPurge: AuthPurge;
  webhookPurge: WebhookHistoryPurge;
  integrity: ArtifactIntegrityVerifier;
  relocation: FileRelocation;
  orphans: OrphanObjects;
}

export const AUTH_PURGE = 'auth-purge';

const logger = new Logger('PeriodicTasks');

/**
 * Las tareas periódicas (purgas, verificación de integridad, traslado al bucket y limpieza del bucket) con sus
 * intervalos. Las usan el worker (FixedDelayScheduler) y el tick (reclamo en `scheduled_task_runs`).
 * Un fallo se registra y la tarea espera a su siguiente pasada, sin avanzar el cursor.
 */
export function periodicTasks(deps: PeriodicTaskDeps, config: AppConfig): WorkerPeriodicTask[] {
  return [
    {
      name: AUTH_PURGE,
      intervalMs: AUTH_PURGE_INTERVAL_MS,
      // purge() registra sus propios fallos.
      run: async (deadline) => {
        await deps.authPurge.purge(deadline);
        return null;
      },
    },
    {
      // El historial de avisos, cada hora: la primera pasada tras un intervalo.
      name: WEBHOOK_PURGE,
      initialDelayMs: config.webhooks.purgeIntervalMs,
      intervalMs: config.webhooks.purgeIntervalMs,
      run: async (deadline, cursor) => {
        try {
          const deleted = await deps.webhookPurge.purge(deadline);
          if (deleted > 0) logger.log(`Historial de avisos: ${deleted} avisos antiguos borrados`);
          return null;
        } catch (error) {
          logger.warn(`La purga del historial de avisos falló: ${describeError(error)}`);
          return cursor;
        }
      },
    },
    {
      // La huella de los artefactos, por lotes.
      name: ARTIFACT_INTEGRITY,
      initialDelayMs: config.integrity.initialDelayMs,
      intervalMs: config.integrity.intervalMs,
      run: async (deadline) => {
        await deps.integrity.scheduled(config.integrity.batchSize, deadline);
        return null;
      },
    },
    {
      // Los archivos que aún se guardan en la base, al bucket por lotes.
      name: FILE_RELOCATION,
      initialDelayMs: config.relocation.initialDelayMs,
      intervalMs: config.relocation.intervalMs,
      run: async (deadline) => {
        await deps.relocation.scheduled(config.relocation.batchSize, deadline);
        return null;
      },
    },
    {
      // Los objetos del bucket que ninguna fila referencia, una vez al día; un recorrido largo sigue en la siguiente pasada.
      name: ORPHAN_OBJECTS,
      initialDelayMs: config.orphans.initialDelayMs,
      intervalMs: config.orphans.intervalMs,
      run: async (deadline, cursor) => {
        try {
          const { deleted, next } = await deps.orphans.sweepUntil(new Date(), deadline, cursor);
          if (deleted > 0) logger.log(`Limpieza del bucket: ${deleted} objetos huérfanos borrados`);
          return next;
        } catch (error) {
          logger.warn(`La limpieza del bucket falló: ${describeError(error)}`);
          return cursor;
        }
      },
    },
  ];
}
