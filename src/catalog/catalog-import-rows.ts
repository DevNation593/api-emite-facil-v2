import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ApiException } from '../common/api-exception.js';
import { strip } from '../common/text.js';
import { readSheet, type SheetCell, type SheetRow, XlsxTooLargeError } from '../spreadsheet/xlsx-reader.js';
import {
  CUSTOMER_COLUMNS,
  type ImportColumn,
  type ImportKind,
  MAX_IMPORT_ROWS,
  optionLabel,
  PRODUCT_COLUMNS,
  SHEET_NAMES,
} from './catalog-import-columns.js';
import { CustomerDto, ProductDto } from './catalog.dto.js';
import { identificationFits, type IdentificationType, type TaxRate } from './catalog.repository.js';
import type { CustomerInput } from './customer.service.js';
import type { ProductInput } from './product.service.js';

/*
 * De las filas del Excel a clientes y productos. Las reglas son las de los DTO de la API; aquí solo se dicen en
 * español, por fila y columna. Un mensaje nunca repite lo que decía la celda: puede ser un dato personal.
 */

/** `row` es la fila de Excel y `column`, el encabezado de la columna. */
export interface RowError {
  row: number;
  column: string;
  message: string;
}

export interface ParsedRow<T> {
  row: number;
  input: T;
}

/** `rows` son las filas sin errores; `rowCount`, todas las que traen datos. */
export interface ParsedFile<T> {
  rows: ParsedRow<T>[];
  errors: RowError[];
  rowCount: number;
}

/** Tope de lo que ocupa el libro sin comprimir. */
const MAX_UNZIPPED_BYTES = 20_000_000;

const REQUIRED = 'Es obligatoria';
const NOT_AN_OPTION = 'Elija una opción de la lista';
const BAD_CELL = 'La celda tiene una fecha, un error u otro valor que no es texto ni número';
const BAD_IDENTIFICATION =
  'No tiene el formato de su tipo. Si empieza con cero, revise que Excel no lo haya quitado';
const BAD_PRICE = 'Debe ser un número sin signo, con hasta 6 decimales';
const AMBIGUOUS_PRICE = 'No se sabe si es decimal o miles: escríbalo como número, sin separador de miles';
const upTo = (max: number) => `Admite hasta ${max} caracteres, sin saltos de línea`;

const invalidFile = (detail: string) => new ApiException(422, 'CATALOG_IMPORT_FILE_INVALID', detail);

/** Una celda ya convertida, o por qué no se pudo. */
type Converted = { text: string } | { problem: string };

interface Format<T, F extends keyof T & string> {
  kind: ImportKind;
  columns: ReadonlyArray<ImportColumn<F>>;
  dto: new () => object;
  /** Conversión propia de una columna; las demás toman su texto. */
  convert: Partial<Record<F, (cell: SheetCell, text: string) => Converted>>;
  /** Lo que se dice cuando el campo no cumple la regla de su DTO. */
  messages: Record<F, string>;
  /** Lo que el DTO no comprueba; se llama con la fila ya válida. */
  check?: (input: T) => { field: F; message: string } | null;
  key: { field: F; of: (input: T) => string; repeated: string };
}

export function parseCustomers(file: Buffer, types: IdentificationType[]): ParsedFile<CustomerInput> {
  return parse<CustomerInput, keyof CustomerInput>(file, {
    kind: 'CUSTOMERS',
    columns: CUSTOMER_COLUMNS,
    dto: CustomerDto,
    convert: { idType: choice(types.map(({ code, name }) => ({ code, name }))) },
    messages: {
      idType: NOT_AN_OPTION,
      idNumber: BAD_IDENTIFICATION,
      name: upTo(300),
      email: 'No es un correo válido',
      address: upTo(300),
      phone: upTo(30),
    },
    check: ({ idType, idNumber }) => {
      const type = types.find((candidate) => candidate.code === idType);
      return type !== undefined && identificationFits(types, type, idNumber)
        ? null
        : { field: 'idNumber', message: BAD_IDENTIFICATION };
    },
    key: {
      field: 'idNumber',
      of: ({ idType, idNumber }) => `${idType} ${idNumber}`,
      repeated: 'Repite la identificación de la fila',
    },
  });
}

/** `ivaRates` son solo las tarifas del IVA. */
export function parseProducts(file: Buffer, ivaRates: TaxRate[]): ParsedFile<ProductInput> {
  return parse<ProductInput, keyof ProductInput>(file, {
    kind: 'PRODUCTS',
    columns: PRODUCT_COLUMNS,
    dto: ProductDto,
    convert: {
      ivaRateCode: choice(ivaRates.map(({ rateCode, description }) => ({ code: rateCode, name: description }))),
      unitPrice: price,
    },
    messages: {
      sku: 'Hasta 25 caracteres: letras sin tilde, números, punto, guion y guion bajo',
      name: upTo(300),
      unitPrice: BAD_PRICE,
      ivaRateCode: NOT_AN_OPTION,
    },
    key: { field: 'sku', of: ({ sku }) => sku, repeated: 'Repite el código de la fila' },
  });
}

/** Minúsculas, sin tildes ni espacios en los extremos. */
const fold = (text: string) => clean(text).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const clean = (text: string) => strip(text.replaceAll('\u00a0', ' '));

/**
 * Por la etiqueta completa o por el nombre, nunca por el código suelto: el código 10 es la tarifa del 13 %, y quien
 * escriba 10 pensando en el porcentaje grabaría mal el producto sin enterarse.
 */
function choice(options: Array<{ code: string; name: string }>): (cell: SheetCell, text: string) => Converted {
  const codes = new Map<string, string>();
  for (const { code, name } of options) {
    codes.set(fold(name), code);
    codes.set(fold(optionLabel(code, name)), code);
  }
  return (_cell, text) => {
    const code = codes.get(fold(text));
    return code === undefined ? { problem: NOT_AN_OPTION } : { text: code };
  };
}

/** Un número de Excel va tal cual. Un texto admite punto o coma, salvo que pueda ser un separador de miles. */
function price(cell: SheetCell, text: string): Converted {
  if (cell.kind === 'number') return { text };
  if (/^[0-9]{1,3}[.,][0-9]{3}$/.test(text)) return { problem: AMBIGUOUS_PRICE };
  return { text: /^[0-9]+,[0-9]+$/.test(text) ? text.replace(',', '.') : text };
}

function readRows(file: Buffer, kind: ImportKind): SheetRow[] {
  let rows: SheetRow[] | null;
  try {
    // El encabezado también cuenta como fila con contenido.
    rows = readSheet(file, SHEET_NAMES[kind], { maxBytes: MAX_UNZIPPED_BYTES, maxRows: MAX_IMPORT_ROWS + 1 });
  } catch (error) {
    throw invalidFile(
      error instanceof XlsxTooLargeError
        ? 'El archivo pasa de 1.000 filas o es demasiado grande: divídalo en varios'
        : 'El archivo no es un Excel (.xlsx) que se pueda leer',
    );
  }
  if (rows === null) {
    throw invalidFile(`El archivo no tiene la hoja «${SHEET_NAMES[kind]}»: ${useTemplate(kind)}`);
  }
  return rows;
}

const useTemplate = (kind: ImportKind) => `use la plantilla de ${SHEET_NAMES[kind].toLowerCase()}`;

/**
 * En qué columna de la hoja está cada campo. La primera con ese nombre manda. También han de estar las opcionales:
 * con «Correo» renombrada, los clientes quedarían sin correo y nadie lo notaría.
 */
function locate<F extends string>(
  header: SheetRow,
  columns: ReadonlyArray<ImportColumn<F>>,
  kind: ImportKind,
): Map<F, number> {
  const positions = new Map<string, number>();
  for (const [position, cell] of header.cells) {
    const name = fold(clean(cell.text).replace(/\*$/, ''));
    if (!positions.has(name)) positions.set(name, position);
  }
  const located = new Map<F, number>();
  for (const { field, header: name } of columns) {
    const position = positions.get(fold(name));
    if (position === undefined) throw invalidFile(`Falta la columna «${name}»: ${useTemplate(kind)}`);
    located.set(field, position);
  }
  return located;
}

function parse<T, F extends keyof T & string>(file: Buffer, format: Format<T, F>): ParsedFile<T> {
  const [header, ...data] = readRows(file, format.kind);
  if (header === undefined) throw invalidFile('El archivo no tiene filas con datos');
  const positions = locate(header, format.columns, format.kind);
  if (data.length === 0) throw invalidFile('El archivo no tiene filas con datos');

  const rows: ParsedRow<T>[] = [];
  const errors: RowError[] = [];
  const firstRows = new Map<string, number>();
  for (const { number, cells } of data) {
    const { input, problems } = readRow(cells, positions, format);
    if (problems.size === 0) {
      const extra = format.check?.(input) ?? null;
      if (extra !== null) problems.set(extra.field, extra.message);
    }
    if (problems.size === 0) {
      const key = format.key.of(input);
      const first = firstRows.get(key);
      if (first === undefined) firstRows.set(key, number);
      else problems.set(format.key.field, `${format.key.repeated} ${first}`);
    }
    if (problems.size === 0) rows.push({ row: number, input });
    for (const { field, header: column } of format.columns) {
      const message = problems.get(field);
      if (message !== undefined) errors.push({ row: number, column, message });
    }
  }
  return { rows, errors, rowCount: data.length };
}

function readRow<T, F extends keyof T & string>(
  cells: ReadonlyMap<number, SheetCell>,
  positions: Map<F, number>,
  format: Format<T, F>,
): { input: T; problems: Map<F, string> } {
  const problems = new Map<F, string>();
  const values: Partial<Record<F, string | null>> = {};
  for (const { field, required } of format.columns) {
    const position = positions.get(field);
    const cell = position === undefined ? undefined : cells.get(position);
    values[field] = null;
    if (cell === undefined) {
      if (required) problems.set(field, REQUIRED);
    } else if (cell.kind === 'error') {
      problems.set(field, BAD_CELL);
    } else {
      const text = clean(cell.text);
      const converted: Converted = format.convert[field]?.(cell, text) ?? { text };
      if ('problem' in converted) problems.set(field, converted.problem);
      else values[field] = converted.text;
    }
  }
  for (const { property } of validateSync(plainToInstance(format.dto, values))) {
    const field = property as F;
    if (!problems.has(field)) problems.set(field, format.messages[field]);
  }
  return { input: values as T, problems };
}
