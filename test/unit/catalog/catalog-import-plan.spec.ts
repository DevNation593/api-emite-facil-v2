import { type Existing, planCustomers, planProducts } from '../../../src/catalog/catalog-import-plan.js';
import type { ParsedRow } from '../../../src/catalog/catalog-import-rows.js';
import type { CustomerInput } from '../../../src/catalog/customer.service.js';
import type { ProductInput } from '../../../src/catalog/product.service.js';

const TENANT = '0b9d6c5e-3f0a-4a57-9c0e-2f1d3b4a5c6d';
const SHA = 'a'.repeat(64);
const ANA: CustomerInput = { idType: '05', idNumber: '1712345678', name: 'Ana', email: 'ana@ejemplo.ec', address: 'Quito', phone: '022' };
const PEN: ProductInput = { sku: 'P-1', name: 'Pluma', unitPrice: '10.500000', ivaRateCode: '4' };

const row = <T>(base: T, changes: Partial<T> = {}, number = 2): ParsedRow<T> => ({ row: number, input: { ...base, ...changes } });
const saved = <T>(base: T, changes: Partial<T> = {}, id = 'id-1', version = '0'): Existing<T> => ({ id, version, input: { ...base, ...changes } });

it('separa nuevos, cambiados e iguales', () => {
  const plan = planProducts(
    TENANT, SHA,
    [row(PEN), row(PEN, { sku: 'P-2', name: 'Otro' }, 3), row(PEN, { sku: 'P-3' }, 4)],
    [saved(PEN), saved(PEN, { sku: 'P-2' }, 'id-2', '7')],
  );
  expect(plan.creates).toEqual([{ ...PEN, sku: 'P-3' }]);
  expect(plan.updates).toEqual([{ id: 'id-2', version: '7', input: { ...PEN, sku: 'P-2', name: 'Otro' } }]);
  expect(plan.unchanged).toBe(1);
  expect(plan.review).toMatch(/^[0-9a-f]{64}$/);
});

it('una opcional vacía conserva el dato guardado', () => {
  const plan = planCustomers(TENANT, SHA, [row(ANA, { name: 'Ana Ruiz', email: null, address: null, phone: '099' })], [saved(ANA)]);
  expect(plan.updates[0]!.input).toEqual({ ...ANA, name: 'Ana Ruiz', phone: '099' });
});

it('una opcional vacía, sin más cambios, cuenta como igual', () => {
  const plan = planCustomers(TENANT, SHA, [row(ANA, { email: null, address: null, phone: null })], [saved(ANA)]);
  expect(plan).toMatchObject({ creates: [], updates: [], unchanged: 1 });
});

it('10.5 y 10.500000 son el mismo precio', () => {
  expect(planProducts(TENANT, SHA, [row(PEN, { unitPrice: '10.5' })], [saved(PEN)]).unchanged).toBe(1);
  expect(planProducts(TENANT, SHA, [row(PEN, { unitPrice: '10.500001' })], [saved(PEN)]).updates).toHaveLength(1);
});

it('la misma identificación con otro tipo es otro cliente', () => {
  const plan = planCustomers(TENANT, SHA, [row(ANA, { idType: '06' })], [saved(ANA)]);
  expect(plan.creates).toHaveLength(1);
  expect(plan.updates).toEqual([]);
});

it('review cambia con todo lo que cambiaría la carga', () => {
  const rows = [row(ANA, { name: 'Ana Ruiz' })];
  const reviews = [
    planCustomers(TENANT, SHA, rows, [saved(ANA)]),
    planCustomers('1b9d6c5e-3f0a-4a57-9c0e-2f1d3b4a5c6d', SHA, rows, [saved(ANA)]),
    planCustomers(TENANT, 'b'.repeat(64), rows, [saved(ANA)]),
    planCustomers(TENANT, SHA, rows, [saved(ANA, {}, 'id-1', '1')]),
    planCustomers(TENANT, SHA, rows, [saved(ANA, {}, 'id-2')]),
    planCustomers(TENANT, SHA, rows, []),
  ].map((plan) => plan.review);
  expect(new Set(reviews).size).toBe(reviews.length);
});

it('review no depende del orden de los existentes ni de los que no están en el archivo', () => {
  const rows = [row(PEN), row(PEN, { sku: 'P-2' }, 3)];
  const existing = [saved(PEN), saved(PEN, { sku: 'P-2' }, 'id-2')];
  const review = planProducts(TENANT, SHA, rows, existing).review;
  expect(planProducts(TENANT, SHA, rows, [...existing].reverse()).review).toBe(review);
  expect(planProducts(TENANT, SHA, rows, [...existing, saved(PEN, { sku: 'P-9' }, 'id-9')]).review).toBe(review);
});
