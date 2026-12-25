import { CUSTOMER_COLUMNS, customerTemplate, PRODUCT_COLUMNS } from '../../../src/catalog/catalog-import-columns.js';
import { parseCustomers, parseProducts } from '../../../src/catalog/catalog-import-rows.js';
import { identificationFits, type IdentificationType, type TaxRate } from '../../../src/catalog/catalog.repository.js';
import { ApiException } from '../../../src/common/api-exception.js';
import { parseDecimal } from '../../../src/common/decimals.js';
import { writeXlsx } from '../../../src/spreadsheet/xlsx-writer.js';
import { workbook } from '../../support/xlsx.js';

const type = (code: string, name: string, idNumberPattern: string, finalConsumer = false): IdentificationType => ({
  code, name, idNumberPattern, finalConsumer,
});
const TYPES = [
  type('04', 'RUC', '[0-9]{13}'),
  type('05', 'CÉDULA', '[0-9]{10}'),
  type('07', 'VENTA A CONSUMIDOR FINAL', '9{13}', true),
];
const RATES: TaxRate[] = [['0', '0%'], ['4', '15%'], ['10', '13%']].map(([rateCode, description]) => ({
  taxCode: '2', rateCode: rateCode!, description: description!, rate: parseDecimal('0', 3, 2),
}));

const sheet = (name: string, headers: string[], rows: string[][]) =>
  writeXlsx([{ name, header: true, columns: headers.map(() => ({ width: 10, format: 'text' as const })), rows: [headers, ...rows] }]);
const CUSTOMER_HEADERS = CUSTOMER_COLUMNS.map((c) => c.header);
const PRODUCT_HEADERS = PRODUCT_COLUMNS.map((c) => c.header);
const customers = (...rows: string[][]) => parseCustomers(sheet('Clientes', CUSTOMER_HEADERS, rows), TYPES);
const products = (...rows: string[][]) => parseProducts(sheet('Productos', PRODUCT_HEADERS, rows), RATES);

const ANA = ['05 - CÉDULA', '1712345678', 'Ana Ruiz', 'ana@ejemplo.ec', 'Quito', '022345678'];
const SERVICE = ['SRV-001', 'Servicio', '10.5', '4 - 15%'];
const changed = (row: string[], column: number, text: string) => row.map((cell, i) => (i === column ? text : cell));

/** Libro de productos con las celdas tal cual, para números y errores de Excel. */
const rawProducts = (...rows: string[]) =>
  parseProducts(
    workbook(
      'Productos',
      `<row r="1">${PRODUCT_HEADERS.map((h) => `<c t="inlineStr"><is><t>${h}</t></is></c>`).join('')}</row>${rows.join('')}`,
    ),
    RATES,
  );
const text = (value: string) => `<c t="inlineStr"><is><t>${value}</t></is></c>`;

function fileError(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiException);
    expect(error).toMatchObject({ status: 422, errorCode: 'CATALOG_IMPORT_FILE_INVALID' });
    return (error as ApiException).detail;
  }
  throw new Error('Se esperaba un error de archivo');
}

it('lee un cliente completo y uno sin sus datos opcionales', () => {
  expect(customers(ANA, ['04 - RUC', '1712345678001', 'Andina S.A.', '', '', ''])).toEqual({
    rowCount: 2,
    errors: [],
    rows: [
      { row: 2, input: { idType: '05', idNumber: '1712345678', name: 'Ana Ruiz', email: 'ana@ejemplo.ec', address: 'Quito', phone: '022345678' } },
      { row: 3, input: { idType: '04', idNumber: '1712345678001', name: 'Andina S.A.', email: null, address: null, phone: null } },
    ],
  });
});

it('lee un producto', () => {
  expect(products(SERVICE).rows).toEqual([
    { row: 2, input: { sku: 'SRV-001', name: 'Servicio', unitPrice: '10.5', ivaRateCode: '4' } },
  ]);
});

describe('un archivo que no sirve', () => {
  it.each<[string, () => Buffer, string]>([
    ['no es xlsx', () => Buffer.from('cédula;nombre'), 'El archivo no es un Excel (.xlsx) que se pueda leer'],
    ['es de productos', () => sheet('Productos', PRODUCT_HEADERS, [SERVICE]), 'El archivo no tiene la hoja «Clientes»: use la plantilla de clientes'],
    ['le falta una columna opcional', () => sheet('Clientes', CUSTOMER_HEADERS.map((h) => (h === 'Correo' ? 'Correo electrónico' : h)), [ANA]), 'Falta la columna «Correo»: use la plantilla de clientes'],
    ['le falta una columna', () => sheet('Clientes', CUSTOMER_HEADERS.filter((h) => h !== 'Identificación'), [ANA]), 'Falta la columna «Identificación»: use la plantilla de clientes'],
    ['es la plantilla sin llenar', () => customerTemplate(TYPES), 'El archivo no tiene filas con datos'],
    ['tiene la hoja vacía', () => sheet('Clientes', [], []), 'El archivo no tiene filas con datos'],
    ['pasa de 1.000 filas', () => sheet('Clientes', CUSTOMER_HEADERS, Array.from({ length: 1_001 }, () => ANA)), 'El archivo pasa de 1.000 filas o es demasiado grande: divídalo en varios'],
  ])('%s', (_name, file, detail) => {
    expect(fileError(() => parseCustomers(file(), TYPES))).toBe(detail);
  });
});

it('admite justo 1.000 filas', () => {
  const rows = Array.from({ length: 1_000 }, (_, i) => changed(ANA, 1, String(1_700_000_000 + i)));
  expect(customers(...rows).rows).toHaveLength(1_000);
});

it.each<[string, number, string, string, string]>([
  ['una cédula sin su cero', 1, '102030405', 'Identificación', 'No tiene el formato de su tipo. Si empieza con cero, revise que Excel no lo haya quitado'],
  ['una identificación larguísima', 1, '1'.repeat(21), 'Identificación', 'No tiene el formato de su tipo. Si empieza con cero, revise que Excel no lo haya quitado'],
  ['el código suelto del tipo', 0, '05', 'Tipo de identificación', 'Elija una opción de la lista'],
  ['sin nombre', 2, '', 'Nombre o razón social', 'Es obligatoria'],
  ['sin tipo', 0, '', 'Tipo de identificación', 'Es obligatoria'],
  ['un nombre con salto de línea', 2, 'Ana\nRuiz', 'Nombre o razón social', 'Admite hasta 300 caracteres, sin saltos de línea'],
  ['un nombre muy largo', 2, 'x'.repeat(301), 'Nombre o razón social', 'Admite hasta 300 caracteres, sin saltos de línea'],
  ['un correo incompleto', 3, 'ana@', 'Correo', 'No es un correo válido'],
  ['una dirección muy larga', 4, 'x'.repeat(301), 'Dirección', 'Admite hasta 300 caracteres, sin saltos de línea'],
  ['un teléfono muy largo', 5, '1'.repeat(31), 'Teléfono', 'Admite hasta 30 caracteres, sin saltos de línea'],
])('cliente con %s', (_name, column, value, header, message) => {
  const parsed = customers(changed(ANA, column, value));
  expect(parsed.errors).toEqual([{ row: 2, column: header, message }]);
  expect(parsed.rows).toEqual([]);
});

it('el número de consumidor final no vale como RUC', () => {
  expect(customers(['04 - RUC', '9999999999999', 'X', '', '', '']).errors).toHaveLength(1);
  expect(customers(['07 - VENTA A CONSUMIDOR FINAL', '9999999999999', 'X', '', '', '']).errors).toEqual([]);
  expect(identificationFits(TYPES, TYPES[0]!, '9999999999999')).toBe(false);
  expect(identificationFits(TYPES, TYPES[0]!, '1712345678001')).toBe(true);
});

it.each<[string, number, string, string, string]>([
  ['un código con espacios', 0, 'con espacio', 'Código', 'Hasta 25 caracteres: letras sin tilde, números, punto, guion y guion bajo'],
  ['un precio negativo', 2, '-1', 'Precio unitario sin IVA', 'Debe ser un número sin signo, con hasta 6 decimales'],
  ['siete decimales', 2, '1.1234567', 'Precio unitario sin IVA', 'Debe ser un número sin signo, con hasta 6 decimales'],
  ['miles y decimales', 2, '1.234,50', 'Precio unitario sin IVA', 'Debe ser un número sin signo, con hasta 6 decimales'],
  ['coma ambigua', 2, '1,234', 'Precio unitario sin IVA', 'No se sabe si es decimal o miles: escríbalo como número, sin separador de miles'],
  ['punto ambiguo', 2, '1.234', 'Precio unitario sin IVA', 'No se sabe si es decimal o miles: escríbalo como número, sin separador de miles'],
  ['el código suelto de la tarifa', 3, '10', 'Tarifa de IVA', 'Elija una opción de la lista'],
])('producto con %s', (_name, column, value, header, message) => {
  expect(products(changed(SERVICE, column, value)).errors).toEqual([{ row: 2, column: header, message }]);
});

it('señala las filas repetidas con la primera en que aparecen', () => {
  expect(customers(ANA, changed(ANA, 2, 'Otra')).errors).toEqual([
    { row: 3, column: 'Identificación', message: 'Repite la identificación de la fila 2' },
  ]);
  expect(products(SERVICE, SERVICE).errors).toEqual([{ row: 3, column: 'Código', message: 'Repite el código de la fila 2' }]);
});

it('una fila con varios errores los da todos, uno por celda', () => {
  expect(customers(['', '', '', 'mal', '', '']).errors.map((e) => e.column)).toEqual([
    'Tipo de identificación', 'Identificación', 'Nombre o razón social', 'Correo',
  ]);
});

it('acepta la opción completa o solo su nombre, sin distinguir mayúsculas ni tildes', () => {
  const codes = ['05 - CÉDULA', 'cedula', ' Cédula '].map((option) => customers(changed(ANA, 0, option)).rows[0]?.input.idType);
  expect(codes).toEqual(['05', '05', '05']);
  expect(products(changed(SERVICE, 3, '15%')).rows[0]?.input.ivaRateCode).toBe('4');
});

it('el precio guardado como número se lee como se ve, y el de texto admite coma', () => {
  const parsed = rawProducts(
    `<row r="2"><c><v>1001</v></c>${text('A')}<c><v>1.1000000000000001</v></c>${text('15%')}</row>`,
    `<row r="3">${text('B')}${text('B')}<c><v>1.234</v></c>${text('15%')}</row>`,
    `<row r="4">${text('C')}${text('C')}${text('12,50')}${text('15%')}</row>`,
  );
  expect(parsed.errors).toEqual([]);
  expect(parsed.rows.map((r) => [r.input.sku, r.input.unitPrice])).toEqual([['1001', '1.1'], ['B', '1.234'], ['C', '12.50']]);
});

it('una celda con un error de Excel se señala, y la fila es la de Excel', () => {
  const parsed = rawProducts(`<row r="9">${text('A')}<c t="e"><v>#N/A</v></c><c><v>1</v></c>${text('15%')}</row>`);
  expect(parsed.errors).toEqual([
    { row: 9, column: 'Nombre', message: 'La celda tiene una fecha, un error u otro valor que no es texto ni número' },
  ]);
});

it('encuentra las columnas en otro orden, sin tildes ni asterisco, e ignora las demás', () => {
  const file = sheet('Productos', ['Notas', 'TARIFA DE IVA *', 'precio unitario sin iva', 'Codigo', 'Nombre *'], [['x', '15%', '2', 'A', 'B']]);
  expect(parseProducts(file, RATES).rows[0]?.input).toEqual({ sku: 'A', name: 'B', unitPrice: '2', ivaRateCode: '4' });
});

it('quita los espacios de los extremos, también los de no ruptura', () => {
  expect(customers(changed(changed(ANA, 1, ' 1712345678\u00a0'), 2, '\u00a0Ana ')).rows[0]?.input).toMatchObject({
    idNumber: '1712345678', name: 'Ana',
  });
});

it('ningún mensaje contiene lo que decía la celda', () => {
  const secret = 'SECRETO-771';
  const { errors } = customers(Array.from({ length: 6 }, () => `${secret}\n${'x'.repeat(300)}`));
  expect(errors.length).toBeGreaterThan(4);
  expect(JSON.stringify(errors)).not.toContain(secret);
});
