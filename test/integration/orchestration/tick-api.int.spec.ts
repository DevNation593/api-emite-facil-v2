import { startStack, type StackHandle } from '../../support/containers.js';
import { freshIp, startTestApp, type TestApp } from '../../support/test-app.js';

// La ruta interna del tick: secreto en Authorization, 10 fallos por minuto y cliente, sin identidad de usuario.
const SECRET = 'x'.repeat(32);
const ROUTE = '/api/v1/internal/tick';
let stack: StackHandle;
let tickApp: TestApp;
let plainApp: TestApp;

const baseEnv = {
  EINVOICE_WORKER_ENABLED: 'false',
  RABBITMQ_URL: '',
  SRI_CONNECT_TIMEOUT: '2s',
  SRI_READ_TIMEOUT: '5s',
};

beforeAll(async () => {
  stack = await startStack();
  tickApp = await startTestApp(stack, { ...baseEnv, EINVOICE_TICK_SECRET: SECRET });
  // Sin secreto: la ruta no existe (se arranca con broker para que el modo sin tick sea el de siempre).
  plainApp = await startTestApp(stack, { EINVOICE_TICK_SECRET: '' });
}, 300_000);
afterAll(async () => {
  await tickApp?.close();
  await plainApp?.close();
  await stack?.stop();
});

describe('POST /api/v1/internal/tick', () => {
  it('sin modo tick la ruta no existe: 404, también con credenciales', async () => {
    await plainApp.http.post(ROUTE).set('Authorization', `Bearer ${SECRET}`).expect(404);
    await plainApp.http.post(ROUTE).expect(404);
  });

  it('secreto incorrecto o ausente: 401 sin revelar nada', async () => {
    const ip = freshIp();
    const wrong = await tickApp.http
      .post(ROUTE)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${'y'.repeat(32)}`)
      .expect(401);
    expect(wrong.headers['content-type']).toContain('application/problem+json');
    expect(JSON.stringify(wrong.body)).not.toContain(SECRET);
    await tickApp.http.post(ROUTE).set('X-Forwarded-For', ip).expect(401);
    await tickApp.http.post(ROUTE).set('X-Forwarded-For', ip).set('Authorization', SECRET).expect(401);
  });

  it('secreto correcto: 200 con el resumen del tick', async () => {
    const res = await tickApp.http
      .post(ROUTE)
      .set('X-Forwarded-For', freshIp())
      .set('Authorization', `Bearer ${SECRET}`)
      .expect(200);
    const body = res.body as { dispatched: number; tasks: string[]; elapsedMs: number };
    expect(typeof body.dispatched).toBe('number');
    expect(Array.isArray(body.tasks)).toBe(true);
    expect(typeof body.elapsedMs).toBe('number');
  });

  it('otros métodos no ejecutan el tick', async () => {
    const res = await tickApp.http.get(ROUTE).set('Authorization', `Bearer ${SECRET}`);
    expect(res.status).not.toBe(200);
  });

  it('11 fallos desde la misma IP: el último 429 y después también con el secreto correcto; otra IP, 200', async () => {
    const ip = freshIp();
    const wrong = () =>
      tickApp.http.post(ROUTE).set('X-Forwarded-For', ip).set('Authorization', `Bearer ${'z'.repeat(32)}`);
    for (let i = 0; i < 10; i += 1) await wrong().expect(401);
    const blocked = await wrong().expect(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    await tickApp.http
      .post(ROUTE)
      .set('X-Forwarded-For', ip)
      .set('Authorization', `Bearer ${SECRET}`)
      .expect(429);
    await tickApp.http
      .post(ROUTE)
      .set('X-Forwarded-For', freshIp())
      .set('Authorization', `Bearer ${SECRET}`)
      .expect(200);
  });
});
