import { Logger } from '@nestjs/common';
import { waitUntil } from '@vercel/functions';
import { describeError } from './fixed-delay-scheduler.js';
import { RECEIVED } from './document-pipeline.js';
import type { DispatchScope } from './in-process-dispatcher.js';

/*
 * Trabajo en segundo plano tras una petición que escribió en el outbox (modo tick, sin worker continuo): intenta
 * llevar ese agregado hasta donde se pueda sin esperar al siguiente tick. Es un adelanto, no una garantía: si la
 * función se corta, el tick toma el relevo con lo que quede en el outbox o vencido.
 */

/** Lo que BackgroundWork necesita del despachador del outbox. */
export interface PendingDispatcher {
  dispatchPending(deadline: number, scope?: DispatchScope): Promise<number>;
}

/** Estado de un comprobante tal como lo ve el avance en segundo plano. */
export interface DocumentProbe {
  state: string;
  nextAttemptAt: Date | null;
}

export interface BackgroundDeps {
  dispatcher: PendingDispatcher;
  /** Estado y próximo intento del comprobante; nulo si el agregado no es un comprobante de esa empresa. */
  probe(tenantId: string, aggregateId: string): Promise<DocumentProbe | null>;
  /** `DocumentPipeline.advance`. */
  advance(tenantId: string, documentId: string): Promise<string>;
  /** Vuelve a la cola los avisos vencidos de esa empresa y ese agregado (no pasan por el outbox). Opcional. */
  enqueueWebhooks?: (scope: DispatchScope) => Promise<unknown>;
  /** Duración del intento en segundo plano (`EINVOICE_INLINE_BUDGET_MS`). */
  inlineBudgetMs: number;
  /** Margen mínimo para empezar una llamada al SRI (conexión + lectura). */
  minStartMs: number;
  /** Espera en milisegundos; se inyecta en las pruebas. */
  sleep?: (ms: number) => Promise<void>;
  /** Prolonga la vida de la función mientras dure la promesa; por defecto `waitUntil` de Vercel. */
  keepAlive?: (promise: Promise<unknown>) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `waitUntil` no lanza fuera de Vercel (no hace nada), pero se protege: un fallo aquí nunca debe tumbar la petición. */
function vercelKeepAlive(promise: Promise<unknown>): void {
  try {
    waitUntil(promise);
  } catch {
    // La promesa ya está en marcha: sin Vercel simplemente no se espera.
  }
}

export class BackgroundWork {
  private readonly logger = new Logger(BackgroundWork.name);

  /** `deps` nulo: fuera del modo tick, `after` no hace nada. */
  constructor(private readonly deps: BackgroundDeps | null) {}

  /**
   * Lanza el avance del agregado sin que la petición lo espere. Llamarlo cuando la transacción ya confirmó y la
   * respuesta está lista. Nunca lanza ni deja una promesa rechazada.
   */
  after(tenantId: string, aggregateId: string): void {
    const deps = this.deps;
    if (deps === null) return;
    const work = this.advanceNow(tenantId, aggregateId).catch((error: unknown) => {
      this.logger.warn(`El avance en segundo plano de ${aggregateId} falló: ${describeError(error)}`);
    });
    (deps.keepAlive ?? vercelKeepAlive)(work);
  }

  /**
   * Despacha los eventos de ese agregado de esa empresa y, si el comprobante queda en RECEIVED con la consulta de
   * autorización programada dentro del presupuesto, espera esa hora y lo avanza de nuevo. Repite mientras quepa.
   */
  async advanceNow(tenantId: string, aggregateId: string, budgetMs?: number): Promise<void> {
    const deps = this.deps;
    if (deps === null) return;
    const deadline = Date.now() + (budgetMs ?? deps.inlineBudgetMs);
    const sleep = deps.sleep ?? defaultSleep;
    await this.pump(deps, deadline, tenantId, aggregateId);
    let previous: number | null = null;
    for (;;) {
      const document = await deps.probe(tenantId, aggregateId);
      if (document === null || document.state !== RECEIVED || document.nextAttemptAt === null) return;
      const due = document.nextAttemptAt.getTime();
      // Sin cambio desde la vuelta anterior: el avance no hizo nada (p. ej. espera de reintento): no dar vueltas.
      // Con `due` ya vencido cuenta la hora actual: sin tiempo para la llamada al SRI no se empieza.
      if (due === previous || Math.max(due, Date.now()) > deadline - deps.minStartMs) return;
      previous = due;
      const wait = due - Date.now();
      if (wait > 0) await sleep(wait);
      await deps.advance(tenantId, aggregateId);
      await this.pump(deps, deadline, tenantId, aggregateId);
    }
  }

  private async pump(deps: BackgroundDeps, deadline: number, tenantId: string, aggregateId: string): Promise<void> {
    if (deps.enqueueWebhooks !== undefined) {
      try {
        await deps.enqueueWebhooks({ tenantId, aggregateId });
      } catch (error) {
        // Los avisos son un añadido: si fallan, el tick los recoge.
        this.logger.warn(`No se pudieron encolar los avisos vencidos: ${describeError(error)}`);
      }
    }
    await deps.dispatcher.dispatchPending(deadline, { tenantId, aggregateId });
  }
}
