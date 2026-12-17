import type { Redis } from 'ioredis';
import type { ApiException } from '../../../src/common/api-exception.js';
import { matchesTickSecret, TickGuard } from '../../../src/orchestration/tick-guard.js';

const SECRET = 's'.repeat(40);
/** Reloj fijo: los límites son por minuto y una prueba que cruce de minuto empezaría otra cuenta. */
const CLOCK = () => 1_000_000_000;

describe('matchesTickSecret', () => {
  it('acepta Bearer con el secreto, sin distinguir mayúsculas en el esquema', () => {
    expect(matchesTickSecret(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(matchesTickSecret(`bearer ${SECRET}`, SECRET)).toBe(true);
    expect(matchesTickSecret(`BEARER ${SECRET}`, SECRET)).toBe(true);
  });

  it.each([
    ['sin esquema', SECRET],
    ['otro secreto de la misma longitud', `Bearer ${'t'.repeat(40)}`],
    ['otro secreto más corto', 'Bearer corto'],
    ['otro secreto más largo', `Bearer ${SECRET}${SECRET}`],
    ['sin cabecera', undefined],
    ['Bearer vacío', 'Bearer '],
    ['solo el esquema', 'Bearer'],
    ['otro esquema', `Basic ${SECRET}`],
    ['cadena vacía', ''],
  ])('rechaza %s sin lanzar', (_name, header) => {
    expect(matchesTickSecret(header, SECRET)).toBe(false);
  });
});

describe('TickGuard', () => {
  /** Redis mínimo en memoria; cada comando cede el turno para que las ráfagas se intercalen. */
  function fakeRedis(): Redis {
    const values = new Map<string, number>();
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    return {
      status: 'ready',
      options: { commandTimeout: 1_000 },
      incr: async (key: string) => {
        await tick();
        const next = (values.get(key) ?? 0) + 1;
        values.set(key, next);
        return next;
      },
      decr: async (key: string) => {
        await tick();
        const next = (values.get(key) ?? 0) - 1;
        values.set(key, next);
        return next;
      },
      expire: async () => 1,
    } as unknown as Redis;
  }

  const outcome = (guard: TickGuard, header: string | undefined, ip = '203.0.113.9') =>
    guard.authorize(header, ip).then(
      () => 200,
      (error: ApiException) => error.status,
    );

  it('en ráfaga solo 10 secretos incorrectos se evalúan (401); el resto recibe 429', async () => {
    const guard = new TickGuard(fakeRedis(), SECRET, CLOCK);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => outcome(guard, `Bearer mal-${i}`)));
    expect(results.filter((status) => status === 401)).toHaveLength(10);
    expect(results.filter((status) => status === 429)).toHaveLength(10);
  });

  it('agotados los fallos, el secreto correcto también recibe 429; otra IP pasa', async () => {
    const guard = new TickGuard(fakeRedis(), SECRET, CLOCK);
    for (let i = 0; i < 10; i += 1) expect(await outcome(guard, 'Bearer mal')).toBe(401);
    expect(await outcome(guard, `Bearer ${SECRET}`)).toBe(429);
    expect(await outcome(guard, `Bearer ${SECRET}`, '203.0.113.10')).toBe(200);
  });

  it('un secreto correcto no gasta el cupo de fallos', async () => {
    const guard = new TickGuard(fakeRedis(), SECRET, CLOCK);
    for (let i = 0; i < 9; i += 1) expect(await outcome(guard, 'Bearer mal')).toBe(401);
    for (let i = 0; i < 5; i += 1) expect(await outcome(guard, `Bearer ${SECRET}`)).toBe(200);
    expect(await outcome(guard, 'Bearer mal')).toBe(401);
    expect(await outcome(guard, 'Bearer mal')).toBe(429);
  });

  it('la llamada válida 31 de la ventana recibe 429', async () => {
    const guard = new TickGuard(fakeRedis(), SECRET, CLOCK);
    for (let i = 0; i < 30; i += 1) expect(await outcome(guard, `Bearer ${SECRET}`, `198.51.100.${i}`)).toBe(200);
    expect(await outcome(guard, `Bearer ${SECRET}`, '198.51.100.99')).toBe(429);
  });
});
