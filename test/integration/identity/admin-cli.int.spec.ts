import pg from 'pg';
import { main } from '../../../src/identity/admin-cli.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer } from '../../support/scenario.js';
import { registerAndLogin, startTestApp, type TestApp } from '../../support/test-app.js';

/* npm run admin:create: la única vía para crear una cuenta que administra la plataforma. */

const PASSWORD = 'contraseña del administrador';
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack);
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
}, 300_000);
afterAll(async () => {
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

async function create(email: string, databaseUrl = stack.databaseUrl) {
  const lines: string[] = [];
  const exitCode = await main([email], { DATABASE_URL: databaseUrl }, {
    log: (line) => lines.push(line),
    readPassword: () => Promise.resolve(PASSWORD),
  });
  return { exitCode, output: lines.join('\n') };
}

const login = (email: string, password: string) =>
  testApp.http.post('/api/v1/auth/login').send({ email, password });

async function userRow(email: string) {
  const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

it('crea una cuenta que entra con su contraseña y abre el panel de administración', async () => {
  const result = await create(' Admin.Uno@Ejemplo.com ');

  expect(result.exitCode).toBe(0);
  expect(result.output).toContain('admin.uno@ejemplo.com');
  expect(result.output).not.toContain(PASSWORD);

  const session = await login('admin.uno@ejemplo.com', PASSWORD).expect(200);
  const token = bearer(session.body.accessToken);
  const me = await testApp.http.get('/api/v1/auth/me').set('Authorization', token).expect(200);
  expect(me.body).toMatchObject({ email: 'admin.uno@ejemplo.com', emailVerified: true, platformAdmin: true });
  await testApp.http.get('/api/v1/admin/subscriptions').set('Authorization', token).expect(200);
});

it('no toca una cuenta que ya existe: ni su contraseña ni sus permisos', async () => {
  const user = await registerAndLogin(testApp.http);
  const before = await userRow(user.email);

  const result = await create(user.email);

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain('Ya existe una cuenta');
  expect(await userRow(user.email)).toEqual(before);
  expect(before.platform_admin).toBe(false);
});

it('usa el esquema de currentSchema', async () => {
  await db.query('CREATE SCHEMA otro');
  await db.query('CREATE TABLE otro.users (LIKE public.users INCLUDING ALL)');
  const url = `${stack.databaseUrl}${stack.databaseUrl.includes('?') ? '&' : '?'}currentSchema=otro`;

  expect((await create('admin.otro@ejemplo.com', url)).exitCode).toBe(0);

  const count = async (table: string) =>
    (await db.query(`SELECT 1 FROM ${table} WHERE email = 'admin.otro@ejemplo.com'`)).rowCount;
  expect(await count('otro.users')).toBe(1);
  expect(await count('public.users')).toBe(0);
});

it('sin las migraciones aplicadas dice qué falta', async () => {
  await db.query('CREATE SCHEMA vacio');
  const url = `${stack.databaseUrl}${stack.databaseUrl.includes('?') ? '&' : '?'}currentSchema=vacio`;

  const result = await create('admin.vacio@ejemplo.com', url);

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain('npm run migrate');
});
