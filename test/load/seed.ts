import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { customerJson, productJson, randomRuc, taxpayerJson } from '../support/scenario-data.js';
import { TEST_P12_PASSWORD, testP12 } from '../support/test-certificates.js';
import { integerEnv, requireDisposableTarget, requiredEnv } from './guard.js';

/*
 * Crea por la API las empresas de la prueba de carga, cada una con emisor, certificado de prueba, cliente, producto,
 * API key y unas facturas ya emitidas (para que los listados no estén vacíos). Deja lo que k6 necesita en
 * .salida/seed.json.
 */

const baseUrl = requiredEnv('LOAD_BASE_URL');
const databaseUrl = requiredEnv('DATABASE_URL');
const tenants = integerEnv('LOAD_TENANTS');
const invoicesPerTenant = integerEnv('LOAD_INVOICES_PER_TENANT');
const PARALLEL = 4;
const PASSWORD = 'una contraseña larga';

/** Lo que k6 recibe de cada empresa. */
interface SeededTenant {
  apiKey: string;
  invoice: Record<string, unknown>;
}

async function post<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`POST ${path} respondió ${response.status}: ${text}`);
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** La API debe escribir en la base desechable: si la cuenta recién creada no está allí, es otra API. */
async function requireSameDatabase(email: string): Promise<void> {
  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  try {
    const { rowCount } = await db.query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (rowCount !== 1) throw new Error('La API no usa la base de la prueba de carga');
  } finally {
    await db.end();
  }
}

async function seedTenant(index: number): Promise<SeededTenant> {
  const email = `carga-${randomUUID()}@example.test`;
  // Una IP por cuenta (rango reservado para pruebas de rendimiento): /auth limita las peticiones por IP.
  const ip = { 'X-Forwarded-For': `198.18.${Math.floor(index / 250)}.${(index % 250) + 1}` };
  await post('/auth/register', { email, password: PASSWORD }, ip);
  if (index === 0) await requireSameDatabase(email);
  const session = await post<{ accessToken: string }>('/auth/login', { email, password: PASSWORD }, ip);
  const auth = { Authorization: `Bearer ${session.accessToken}` };
  const create = async (path: string, body: unknown) => (await post<{ id: string }>(path, body, auth)).id;

  await create('/tenants', { name: `Empresa de carga ${index + 1}` });
  const taxpayerId = await create('/taxpayers', taxpayerJson(randomRuc()));
  const establishmentId = await create(`/taxpayers/${taxpayerId}/establishments`, {
    code: '001',
    address: 'Av. 10 de Agosto, Quito',
  });
  await create('/emission-points', { establishmentId, code: '001' });
  await create('/certificates', {
    taxpayerId,
    p12: testP12('valid').toString('base64'),
    password: TEST_P12_PASSWORD,
  });
  const customerId = await create('/customers', customerJson('05', '1712345678', 'María Pérez'));
  const productId = await create('/products', productJson('SRV-001', '10.00', '4'));
  const { key } = await post<{ key: string }>('/api-keys', { name: 'Prueba de carga' }, auth);

  // 2 × 10.00 más el 15 % de IVA.
  const invoice = {
    taxpayerId,
    establishmentCode: '001',
    emissionPointCode: '001',
    customerId,
    lines: [{ productId, quantity: '2' }],
    payments: [{ methodCode: '20', amount: '23.00' }],
  };
  for (let i = 0; i < invoicesPerTenant; i++) {
    await post('/invoices', invoice, { 'X-Api-Key': key, 'Idempotency-Key': randomUUID() });
  }
  return { apiKey: key, invoice };
}

requireDisposableTarget(baseUrl, databaseUrl);
if (tenants < 1) throw new Error('LOAD_TENANTS debe ser al menos 1');
// La primera va sola: comprueba la base antes de crear nada más.
const seeded: SeededTenant[] = [await seedTenant(0)];
let next = 1;
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    while (next < tenants) seeded.push(await seedTenant(next++));
  }),
);
const output = new URL('./.salida/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('seed.json', output), JSON.stringify(seeded));
console.log(`${seeded.length} empresas con ${invoicesPerTenant} facturas cada una`);
