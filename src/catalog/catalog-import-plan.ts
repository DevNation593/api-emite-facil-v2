import { createHash } from 'node:crypto';
import { formatDecimal } from '../common/decimals.js';
import type { ImportKind } from './catalog-import-columns.js';
import type { ParsedRow } from './catalog-import-rows.js';
import type { CustomerInput } from './customer.service.js';
import type { ProductInput } from './product.service.js';

/** Un registro que ya está en la empresa. */
export interface Existing<T> {
  id: string;
  version: string;
  input: T;
}

export interface ImportPlan<T> {
  creates: T[];
  updates: Existing<T>[];
  unchanged: number;
  /**
   * Huella de lo revisado: la empresa, el archivo y qué se hará con cada fila, con la versión del registro que
   * cambia. Si al confirmar no es la misma, algo cambió desde la revisión.
   */
  review: string;
}

export function planCustomers(
  tenantId: string,
  fileSha256: string,
  rows: ParsedRow<CustomerInput>[],
  existing: Existing<CustomerInput>[],
): ImportPlan<CustomerInput> {
  return plan('CUSTOMERS', tenantId, fileSha256, rows, existing, {
    key: ({ idType, idNumber }) => `${idType} ${idNumber}`,
    // Una celda vacía no borra lo guardado.
    merge: (input, saved) => ({
      ...input,
      email: input.email ?? saved.email,
      address: input.address ?? saved.address,
      phone: input.phone ?? saved.phone,
    }),
    same: (a, b) => a.name === b.name && a.email === b.email && a.address === b.address && a.phone === b.phone,
  });
}

export function planProducts(
  tenantId: string,
  fileSha256: string,
  rows: ParsedRow<ProductInput>[],
  existing: Existing<ProductInput>[],
): ImportPlan<ProductInput> {
  return plan('PRODUCTS', tenantId, fileSha256, rows, existing, {
    key: ({ sku }) => sku,
    merge: (input) => input,
    same: (a, b) =>
      a.name === b.name &&
      a.ivaRateCode === b.ivaRateCode &&
      formatDecimal(a.unitPrice, 6) === formatDecimal(b.unitPrice, 6),
  });
}

function plan<T>(
  kind: ImportKind,
  tenantId: string,
  fileSha256: string,
  rows: ParsedRow<T>[],
  existing: Existing<T>[],
  rules: { key: (input: T) => string; merge: (input: T, saved: T) => T; same: (a: T, b: T) => boolean },
): ImportPlan<T> {
  const saved = new Map(existing.map((record) => [rules.key(record.input), record]));
  const creates: T[] = [];
  const updates: Existing<T>[] = [];
  let unchanged = 0;
  const steps = rows.map(({ row, input }) => {
    const record = saved.get(rules.key(input));
    if (record === undefined) {
      creates.push(input);
      return [row, 'create', null, null];
    }
    const merged = rules.merge(input, record.input);
    const same = rules.same(merged, record.input);
    if (same) unchanged++;
    else updates.push({ id: record.id, version: record.version, input: merged });
    return [row, same ? 'same' : 'update', record.id, record.version];
  });
  const review = createHash('sha256')
    .update(JSON.stringify([kind, tenantId, fileSha256, ...steps]))
    .digest('hex');
  return { creates, updates, unchanged, review };
}
