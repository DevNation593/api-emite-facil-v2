import { type ColumnFormat, type SheetSpec, writeXlsx } from '../spreadsheet/xlsx-writer.js';
import type { CodeName, TaxRate } from './catalog.repository.js';
import type { CustomerInput } from './customer.service.js';
import type { ProductInput } from './product.service.js';

/* Columnas del Excel de la carga masiva. Las comparten las plantillas y la lectura de lo que se sube. */

export type ImportKind = 'CUSTOMERS' | 'PRODUCTS';

/** Filas de datos que admite un archivo, sin contar el encabezado. */
export const MAX_IMPORT_ROWS = 1_000;

export interface ImportColumn<F extends string = string> {
  field: F;
  header: string;
  required: boolean;
  width: number;
  format: ColumnFormat;
  /** Lo que dice la hoja de instrucciones. */
  help: string;
}

export const CUSTOMER_COLUMNS: ReadonlyArray<ImportColumn<keyof CustomerInput>> = [
  { field: 'idType', header: 'Tipo de identificación', required: true, width: 32, format: 'text', help: 'Elija una opción de la lista.' },
  { field: 'idNumber', header: 'Identificación', required: true, width: 20, format: 'text', help: 'Con todos sus dígitos, también el cero inicial.' },
  { field: 'name', header: 'Nombre o razón social', required: true, width: 40, format: 'text', help: 'Hasta 300 caracteres.' },
  { field: 'email', header: 'Correo', required: false, width: 32, format: 'text', help: 'A donde se envían sus comprobantes.' },
  { field: 'address', header: 'Dirección', required: false, width: 40, format: 'text', help: 'Hasta 300 caracteres.' },
  { field: 'phone', header: 'Teléfono', required: false, width: 18, format: 'text', help: 'Hasta 30 caracteres.' },
];

export const PRODUCT_COLUMNS: ReadonlyArray<ImportColumn<keyof ProductInput>> = [
  { field: 'sku', header: 'Código', required: true, width: 26, format: 'text', help: 'Hasta 25 caracteres: letras sin tilde, números, punto, guion y guion bajo.' },
  { field: 'name', header: 'Nombre', required: true, width: 44, format: 'text', help: 'Hasta 300 caracteres.' },
  { field: 'unitPrice', header: 'Precio unitario sin IVA', required: true, width: 26, format: 'price', help: 'En dólares, hasta 6 decimales y sin separador de miles.' },
  { field: 'ivaRateCode', header: 'Tarifa de IVA', required: true, width: 28, format: 'text', help: 'Elija una opción de la lista.' },
];

export const SHEET_NAMES: Record<ImportKind, string> = { CUSTOMERS: 'Clientes', PRODUCTS: 'Productos' };
const LISTS_SHEET = 'Listas';

const RULES = [
  'Las columnas con * son obligatorias.',
  'Hasta 1.000 filas por archivo.',
  'Si el registro ya existe, se actualiza.',
  'Una celda opcional vacía no borra el dato que ya está guardado.',
  'No cambie los nombres de las hojas ni de las columnas.',
];

/** Lo que se elige en la lista: «05 - CÉDULA», «4 - 15%». */
export function optionLabel(code: string, name: string): string {
  return `${code} - ${name}`;
}

const headerLabel = (column: ImportColumn) => (column.required ? `${column.header} *` : column.header);

function template<F extends string>(
  kind: ImportKind,
  columns: ReadonlyArray<ImportColumn<F>>,
  listField: F,
  options: string[],
  example: Record<F, string>,
): Buffer {
  const title = SHEET_NAMES[kind];
  const data: SheetSpec = {
    name: title,
    header: true,
    columns: columns.map(({ width, format }) => ({ width, format })),
    rows: [columns.map(headerLabel)],
    lists: [
      {
        column: columns.findIndex((column) => column.field === listField),
        firstRow: 2,
        lastRow: MAX_IMPORT_ROWS + 1,
        source: `${LISTS_SHEET}!$A$1:$A$${options.length}`,
      },
    ],
  };
  // El ejemplo va aquí y no en la hoja de datos, para que nadie lo cargue por descuido.
  const instructions: SheetSpec = {
    name: 'Instrucciones',
    header: false,
    columns: [{ width: 34, format: 'text' }, { width: 78, format: 'text' }, { width: 34, format: 'text' }],
    rows: [
      [`Llene la hoja «${title}», una fila por registro.`],
      ...RULES.map((rule) => [rule]),
      [],
      ['Columna', 'Qué escribir', 'Ejemplo'],
      ...columns.map((column) => [headerLabel(column), column.help, example[column.field]]),
    ],
  };
  const lists: SheetSpec = {
    name: LISTS_SHEET,
    header: false,
    columns: [{ width: 40, format: 'text' }],
    rows: options.map((option) => [option]),
  };
  return writeXlsx([data, instructions, lists]);
}

export function customerTemplate(types: CodeName[]): Buffer {
  const options = types.map((type) => optionLabel(type.code, type.name));
  // El número del ejemplo es una cédula (tabla 6 de la ficha).
  const example = types.findIndex((type) => type.code === '05');
  return template('CUSTOMERS', CUSTOMER_COLUMNS, 'idType', options, {
    idType: options[Math.max(example, 0)] ?? '',
    idNumber: '1712345678',
    name: 'María Pérez',
    email: 'maria@ejemplo.ec',
    address: 'Av. Amazonas N34-12, Quito',
    phone: '022345678',
  });
}

/** `ivaRates` son solo las tarifas del IVA. */
export function productTemplate(ivaRates: TaxRate[]): Buffer {
  const options = ivaRates.map((rate) => optionLabel(rate.rateCode, rate.description));
  return template('PRODUCTS', PRODUCT_COLUMNS, 'ivaRateCode', options, {
    sku: 'SRV-001',
    name: 'Servicio de consultoría',
    unitPrice: '10.50',
    ivaRateCode: options[0] ?? '',
  });
}
