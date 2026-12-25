import pg from 'pg';
import { CUSTOMER_COLUMNS, PRODUCT_COLUMNS } from '../../../src/catalog/catalog-import-columns.js';
import { readSheet } from '../../../src/spreadsheet/xlsx-reader.js';
import { writeXlsx } from '../../../src/spreadsheet/xlsx-writer.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, createCustomer, createProduct, customerJson, memberToken, newOwner } from '../../support/scenario.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Carga masiva de clientes y productos por la API.
const IMPORTS = '/api/v1/catalog-imports';
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let owner: string;
let tenant: string;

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
beforeEach(async () => {
  ({ token: owner, tenant } = await newOwner(testApp.http));
});

type Kind = 'customers' | 'products';
const http = () => testApp.http;
const HEADERS = { customers: CUSTOMER_COLUMNS.map((c) => c.header), products: PRODUCT_COLUMNS.map((c) => c.header) };
const SHEETS = { customers: 'Clientes', products: 'Productos' };

function file(kind: Kind, rows: string[][]): { fileName: string; content: string } {
  const columns = HEADERS[kind].map(() => ({ width: 10, format: 'text' as const }));
  const xlsx = writeXlsx([{ name: SHEETS[kind], header: true, columns, rows: [HEADERS[kind], ...rows] }]);
  return { fileName: `${kind}.xlsx`, content: xlsx.toString('base64') };
}
const preview = (token: string, kind: Kind, body: object) =>
  http().post(`${IMPORTS}/${kind}/preview`).set('Authorization', bearer(token)).send(body);
const confirm = (token: string, kind: Kind, body: object, review: string) =>
  http().post(`${IMPORTS}/${kind}`).set('Authorization', bearer(token)).send({ ...body, review });
const history = (token: string, query: Record<string, string> = {}) =>
  http().get(IMPORTS).query(query).set('Authorization', bearer(token));
async function load(token: string, kind: Kind, rows: string[][]) {
  const body = file(kind, rows);
  const { review } = (await preview(token, kind, body).expect(200)).body as { review: string };
  return confirm(token, kind, body, review);
}
const count = async (table: string, of = tenant) =>
  Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [of])).rows[0]!.n);

const ANA = ['05 - CÉDULA', '1712345678', 'Ana Ruiz', '', '', ''];
const LUIS = ['CÉDULA', '1712345679', 'Luis', 'luis@example.test', 'Quito', '099'];

it('revisa sin guardar y confirma lo revisado', async () => {
  await createCustomer(http(), owner, '05', '1712345678');
  const body = file('customers', [ANA, LUIS]);
  const reviewed = await preview(owner, 'customers', body).expect(200);
  expect(reviewed.body).toEqual({
    rowCount: 2, created: 1, updated: 1, unchanged: 0, errorCount: 0, errors: [], review: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(await count('customers')).toBe(1);
  expect(await count('catalog_imports')).toBe(0);

  const done = await confirm(owner, 'customers', body, reviewed.body.review as string).expect(201);
  expect(done.body).toEqual({
    id: expect.any(String), kind: 'CUSTOMERS', fileName: 'customers.xlsx', createdBy: expect.stringContaining('@'),
    createdAt: expect.any(String), rowCount: 2, created: 1, updated: 1, unchanged: 0,
  });
  expect(await count('customers')).toBe(2);
  expect((await history(owner).expect(200)).body).toEqual({ items: [done.body], page: 0, size: 20, total: 1 });
});

it('actualiza lo que existe y una celda vacía conserva el dato', async () => {
  const id = await createCustomer(http(), owner, '05', '1712345678');
  expect((await load(owner, 'customers', [ANA])).status).toBe(201);
  const customer = await http().get(`/api/v1/customers/${id}`).set('Authorization', bearer(owner)).expect(200);
  expect(customer.body).toEqual({ id, ...customerJson('05', '1712345678', 'Ana Ruiz') });
});

it('guarda los productos con su precio exacto', async () => {
  expect((await load(owner, 'products', [['P-1', 'Pluma', '12,50', '15%'], ['P-2', 'Lápiz', '0.000001', '0%']])).status).toBe(201);
  const list = await http().get('/api/v1/products').set('Authorization', bearer(owner)).expect(200);
  expect((list.body.items as Array<Record<string, string>>).map((p) => [p.sku, p.unitPrice, p.ivaRateCode])).toEqual([
    ['P-2', '0.000001', '0'], ['P-1', '12.500000', '4'],
  ]);
});

it('con un error no guarda ninguna fila', async () => {
  const body = file('customers', [ANA, ['05 - CÉDULA', '123', 'Mal', '', '', '']]);
  const reviewed = await preview(owner, 'customers', body).expect(200);
  expect(reviewed.body).toMatchObject({ rowCount: 2, created: 0, updated: 0, unchanged: 0, errorCount: 1, review: null });
  expect(reviewed.body.errors).toEqual([{ row: 3, column: 'Identificación', message: expect.any(String) }]);
  const res = await confirm(owner, 'customers', body, 'a'.repeat(64)).expect(422);
  expect(res.body.errorCode).toBe('CATALOG_IMPORT_HAS_ERRORS');
  expect(await count('customers')).toBe(0);
  expect(await count('catalog_imports')).toBe(0);
});

it('devuelve los 100 primeros errores y cuántos hay', async () => {
  const rows = Array.from({ length: 150 }, () => ['', 'x', 'X', '', '', '']);
  const res = await preview(owner, 'customers', file('customers', rows)).expect(200);
  expect(res.body.errors).toHaveLength(100);
  expect(res.body.errorCount).toBe(300);
});

it('si un cliente cambió después de la revisión no guarda nada', async () => {
  const id = await createCustomer(http(), owner, '05', '1712345678');
  const body = file('customers', [ANA, LUIS]);
  const { review } = (await preview(owner, 'customers', body).expect(200)).body as { review: string };
  await http().put(`/api/v1/customers/${id}`).set('Authorization', bearer(owner)).send(customerJson('05', '1712345678', 'Recién editada')).expect(200);
  const res = await confirm(owner, 'customers', body, review).expect(409);
  expect(res.body).toMatchObject({ errorCode: 'CATALOG_IMPORT_STALE', detail: 'Los datos cambiaron desde la revisión. Revise el archivo de nuevo' });
  expect(await count('customers')).toBe(1);
  expect(await count('catalog_imports')).toBe(0);
});

it('confirmar dos veces deja una sola carga', async () => {
  const body = file('customers', [ANA]);
  const { review } = (await preview(owner, 'customers', body).expect(200)).body as { review: string };
  await confirm(owner, 'customers', body, review).expect(201);
  expect((await confirm(owner, 'customers', body, review).expect(409)).body.errorCode).toBe('CATALOG_IMPORT_STALE');
  expect(await count('catalog_imports')).toBe(1);
});

it.each([['altas', false], ['cambios', true]])('dos confirmaciones a la vez dejan una sola carga: %s', async (_name, exists) => {
  if (exists) await createCustomer(http(), owner, '05', '1712345678');
  const body = file('customers', [ANA]);
  const { review } = (await preview(owner, 'customers', body).expect(200)).body as { review: string };
  const results = await Promise.all([1, 2].map(() => confirm(owner, 'customers', body, review)));
  expect(results.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([201, 409]);
  expect(await count('catalog_imports')).toBe(1);
  expect(await count('customers')).toBe(1);
});

it('sin nada que cambiar no registra la carga', async () => {
  expect((await load(owner, 'customers', [ANA])).status).toBe(201);
  const again = await load(owner, 'customers', [ANA]);
  expect([again.status, again.body.errorCode]).toEqual([422, 'CATALOG_IMPORT_NO_CHANGES']);
  expect(await count('catalog_imports')).toBe(1);
});

it('lo eliminado se crea de nuevo', async () => {
  const id = await createProduct(http(), owner, 'P-1', '1.00', '4');
  await http().delete(`/api/v1/products/${id}`).set('Authorization', bearer(owner)).expect(204);
  expect((await load(owner, 'products', [['P-1', 'Pluma', '2', '15%']])).body).toMatchObject({ created: 1, updated: 0 });
});

it('cada rol carga lo que ya podía registrar, y todos ven el historial', async () => {
  const biller = await memberToken(http(), db, tenant, 'BILLER');
  const auditor = await memberToken(http(), db, tenant, 'AUDITOR');
  const products = file('products', [['P-1', 'Pluma', '1', '15%']]);
  expect((await load(biller, 'customers', [ANA])).status).toBe(201);
  for (const [token, kind, body] of [
    [biller, 'products', products], [auditor, 'products', products], [auditor, 'customers', file('customers', [LUIS])],
  ] as const) {
    expect((await preview(token, kind, body).expect(403)).body.errorCode).toBe('ROLE_FORBIDDEN');
    expect((await confirm(token, kind, body, 'a'.repeat(64)).expect(403)).body.errorCode).toBe('ROLE_FORBIDDEN');
  }
  expect((await history(auditor).expect(200)).body.total).toBe(1);
  await http().get(`${IMPORTS}/templates/customers`).set('Authorization', bearer(auditor)).expect(200);
});

it('una API key no entra en ninguna de las rutas', async () => {
  const { key } = (await http().post('/api/v1/api-keys').set('Authorization', bearer(owner)).send({ name: 'ERP' }).expect(201)).body as { key: string };
  const body = file('customers', [ANA]);
  for (const call of [
    http().get(IMPORTS), http().get(`${IMPORTS}/templates/customers`),
    http().post(`${IMPORTS}/customers/preview`).send(body), http().post(`${IMPORTS}/customers`).send({ ...body, review: 'a'.repeat(64) }),
  ]) {
    expect((await call.set('X-Api-Key', key).expect(403)).body.errorCode).toBe('API_KEY_NOT_ALLOWED');
  }
});

it('los registros y el historial de otra empresa ni se ven ni se tocan', async () => {
  const other = await newOwner(http());
  const id = await createProduct(http(), other.token, 'P-1', '1.00', '4');
  expect((await load(owner, 'products', [['P-1', 'Pluma', '9', '15%']])).body).toMatchObject({ created: 1, updated: 0 });
  const untouched = await http().get(`/api/v1/products/${id}`).set('Authorization', bearer(other.token)).expect(200);
  expect(untouched.body.unitPrice).toBe('1.000000');
  expect((await history(other.token).expect(200)).body.total).toBe(0);
});

it('cada registro deja su evento con la carga y sin datos personales', async () => {
  await createCustomer(http(), owner, '05', '1712345678');
  const { id } = (await load(owner, 'customers', [ANA, LUIS])).body as { id: string };
  const events = await db.query<{ action: string; metadata: object }>(
    "SELECT action, metadata FROM audit_events WHERE tenant_id = $1 AND metadata->>'importId' = $2 ORDER BY action", [tenant, id],
  );
  expect(events.rows).toEqual([
    { action: 'CUSTOMER_CREATED', metadata: { idType: '05', importId: id } },
    { action: 'CUSTOMER_UPDATED', metadata: { idType: '05', importId: id } },
  ]);
});

it('el historial no se puede cambiar ni borrar', async () => {
  await load(owner, 'customers', [ANA]);
  await expect(db.query("UPDATE catalog_imports SET file_name = 'x'")).rejects.toThrow('solo inserción');
  await expect(db.query('DELETE FROM catalog_imports')).rejects.toThrow('solo inserción');
});

it('carga 1.000 productos y luego los actualiza', async () => {
  const rows = (price: string) => Array.from({ length: 1_000 }, (_, i) => [`P-${i}`, `Producto ${i}`, price, '15%']);
  expect((await load(owner, 'products', rows('1'))).body).toMatchObject({ created: 1_000, updated: 0 });
  expect((await load(owner, 'products', rows('2.5'))).body).toMatchObject({ created: 0, updated: 1_000 });
  expect(await count('products')).toBe(1_000);
});

it('el historial va del más reciente al más antiguo, por páginas', async () => {
  await load(owner, 'customers', [ANA]);
  await load(owner, 'products', [['P-1', 'Pluma', '1', '15%']]);
  const page = await history(owner, { size: '1' }).expect(200);
  expect(page.body).toMatchObject({ total: 2, size: 1, items: [{ kind: 'PRODUCTS' }] });
  expect((await history(owner, { size: '1', page: '1' })).body.items).toMatchObject([{ kind: 'CUSTOMERS' }]);
  await history(owner, { size: '101' }).expect(400);
});

it.each([['customers', 'Clientes'], ['products', 'Productos']])('descarga la plantilla de %s', async (kind, sheet) => {
  const res = await http()
    .get(`${IMPORTS}/templates/${kind}`)
    .set('Authorization', bearer(owner))
    .buffer(true)
    .parse((stream, done) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => done(null, Buffer.concat(chunks)));
    })
    .expect(200);
  expect(res.headers['content-disposition']).toMatch(/^attachment; filename="plantilla-/);
  expect(readSheet(res.body as Buffer, sheet, { maxBytes: 1e6, maxRows: 10 })).toHaveLength(1);
});

it('rechaza un cuerpo incompleto y un tipo desconocido', async () => {
  await preview(owner, 'customers', { fileName: 'a.xlsx' }).expect(400);
  await confirm(owner, 'customers', file('customers', [ANA]), 'corta').expect(400);
  await http().get(`${IMPORTS}/templates/otros`).set('Authorization', bearer(owner)).expect(404);
});
