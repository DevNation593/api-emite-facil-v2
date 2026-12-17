import { Logger } from '@nestjs/common';
import { waitUntil } from '@vercel/functions';
import {
  BackgroundWork,
  type BackgroundDeps,
  type DocumentProbe,
} from '../../../src/orchestration/background-work.js';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

// El avance en segundo plano con un despachador y un pipeline falsos (lo real se prueba en integración).
const TENANT = '11111111-1111-4111-8111-111111111111';
const DOC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCOPE = { tenantId: TENANT, aggregateId: DOC };

beforeEach(() => vi.mocked(waitUntil).mockClear());

function build(probes: Array<DocumentProbe | null>, overrides: Partial<BackgroundDeps> = {}) {
  const calls = { dispatch: [] as unknown[], advance: 0, sleeps: [] as number[] };
  const queue = [...probes];
  const deps: BackgroundDeps = {
    dispatcher: {
      dispatchPending: async (_deadline, scope) => {
        calls.dispatch.push(scope);
        return 0;
      },
    },
    probe: async () => (queue.length > 1 ? queue.shift()! : (queue[0] ?? null)),
    advance: async () => {
      calls.advance++;
      return 'RECEIVED';
    },
    inlineBudgetMs: 50_000,
    minStartMs: 7_000,
    sleep: async (ms) => void calls.sleeps.push(ms),
    keepAlive: () => undefined,
    ...overrides,
  };
  return { calls, work: new BackgroundWork(deps) };
}

const received = (inMs: number | null): DocumentProbe => ({
  state: 'RECEIVED',
  nextAttemptAt: inMs === null ? null : new Date(Date.now() + inMs),
});

describe('BackgroundWork.after', () => {
  it('fuera del modo tick no hace nada', async () => {
    const work = new BackgroundWork(null);
    work.after(TENANT, DOC);
    await work.advanceNow(TENANT, DOC);
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('en modo tick prolonga la función con waitUntil de Vercel', async () => {
    const { work, calls } = build([null], { keepAlive: undefined });
    work.after(TENANT, DOC);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await vi.mocked(waitUntil).mock.calls[0]![0];
    expect(calls.dispatch).toEqual([SCOPE]);
  });

  it('en modo tick un error de advanceNow se registra y no se propaga', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const kept: Promise<unknown>[] = [];
    const { work } = build([null], {
      dispatcher: {
        dispatchPending: async () => {
          throw new Error('fallo de base');
        },
      },
      keepAlive: (promise) => void kept.push(promise),
    });
    work.after(TENANT, DOC);
    expect(kept).toHaveLength(1);
    await expect(kept[0]).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fallo de base'));
    warn.mockRestore();
  });

  it('despacha solo ese agregado de esa empresa', async () => {
    const { work, calls } = build([null]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.dispatch).toEqual([SCOPE]);
    expect(calls.advance).toBe(0);
  });
});

describe('BackgroundWork.advanceNow', () => {
  it('RECEIVED con la consulta dentro del presupuesto: espera y avanza otra vez', async () => {
    const { work, calls } = build([received(1_000), { state: 'AUTHORIZED', nextAttemptAt: null }]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.advance).toBe(1);
    expect(calls.sleeps).toHaveLength(1);
    expect(calls.sleeps[0]).toBeGreaterThan(0);
    // Despacha antes y después del avance (la autorización deja eventos de archivo y entrega).
    expect(calls.dispatch).toEqual([SCOPE, SCOPE]);
  });

  it('RECEIVED con la consulta fuera del presupuesto: no avanza', async () => {
    const { work, calls } = build([received(60_000)]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.advance).toBe(0);
    expect(calls.dispatch).toEqual([SCOPE]);
  });

  it('no deja la consulta para un momento en que ya no cabe una llamada al SRI', async () => {
    // Cae a 45 s de un presupuesto de 50 s con 7 s de margen: no cabe.
    const { work, calls } = build([received(45_000)]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.advance).toBe(0);
  });

  it('con la consulta ya vencida y el presupuesto casi agotado, no empieza una llamada que no cabe', async () => {
    // Presupuesto 8 s con 7 s de margen: tras un despacho de 1,5 s quedan 6,5 s, menos que el margen, y la consulta
    // venció hace 10 s.
    const { work, calls } = build([received(-10_000)], {
      dispatcher: {
        dispatchPending: async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          return 0;
        },
      },
      minStartMs: 7_000,
    });
    await work.advanceNow(TENANT, DOC, 8_000);
    expect(calls.advance).toBe(0);
  });

  it('con la consulta ya vencida y tiempo de sobra, avanza', async () => {
    const { work, calls } = build([received(-10_000), { state: 'AUTHORIZED', nextAttemptAt: null }]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.advance).toBe(1);
  });

  it('pasa la empresa a la sonda, al avance y al encolado de avisos', async () => {
    const seen: string[] = [];
    let probes = 0;
    const { work } = build([received(10), { state: 'AUTHORIZED', nextAttemptAt: null }], {
      probe: async (tenantId, aggregateId) => {
        seen.push(`probe:${tenantId}:${aggregateId}`);
        return ++probes === 1 ? received(10) : { state: 'AUTHORIZED', nextAttemptAt: null };
      },
      advance: async (tenantId, documentId) => {
        seen.push(`advance:${tenantId}:${documentId}`);
        return 'RECEIVED';
      },
      enqueueWebhooks: async (scope) => void seen.push(`webhooks:${scope.tenantId}:${scope.aggregateId}`),
    });
    await work.advanceNow(TENANT, DOC);
    expect(seen).toContain(`probe:${TENANT}:${DOC}`);
    expect(seen).toContain(`advance:${TENANT}:${DOC}`);
    expect(seen).toContain(`webhooks:${TENANT}:${DOC}`);
  });

  it('si el avance no mueve la consulta, no da vueltas', async () => {
    const same = received(500);
    const { work, calls } = build([same, same, same]);
    await work.advanceNow(TENANT, DOC);
    expect(calls.advance).toBe(1);
  });
});
