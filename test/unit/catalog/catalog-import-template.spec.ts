import { strFromU8, unzipSync } from 'fflate';
import { customerTemplate, productTemplate } from '../../../src/catalog/catalog-import-columns.js';
import type { TaxRate } from '../../../src/catalog/catalog.repository.js';
import { parseDecimal } from '../../../src/common/decimals.js';
import { readSheet } from '../../../src/spreadsheet/xlsx-reader.js';

const LIMITS = { maxBytes: 1_000_000, maxRows: 100 };
const TYPES = [{ code: '05', name: 'CÉDULA' }, { code: '04', name: 'RUC' }];
const RATES: TaxRate[] = [
  { taxCode: '2', rateCode: '0', description: '0%', rate: parseDecimal('0', 3, 2) },
  { taxCode: '2', rateCode: '4', description: '15%', rate: parseDecimal('15', 3, 2) },
];
const texts = (file: Buffer, sheet: string) =>
  readSheet(file, sheet, LIMITS)!.map((row) => [...row.cells.values()].map((cell) => cell.text));
const firstSheet = (file: Buffer) => strFromU8(unzipSync(file)['xl/worksheets/sheet1.xml']!);

it('la hoja de datos de clientes solo trae el encabezado', () => {
  expect(texts(customerTemplate(TYPES), 'Clientes')).toEqual([
    ['Tipo de identificación *', 'Identificación *', 'Nombre o razón social *', 'Correo', 'Dirección', 'Teléfono'],
  ]);
});

it('la hoja de datos de productos solo trae el encabezado', () => {
  expect(texts(productTemplate(RATES), 'Productos')).toEqual([
    ['Código *', 'Nombre *', 'Precio unitario sin IVA *', 'Tarifa de IVA *'],
  ]);
});

it('las opciones salen del catálogo, con su código', () => {
  expect(texts(customerTemplate(TYPES), 'Listas')).toEqual([['05 - CÉDULA'], ['04 - RUC']]);
  expect(texts(productTemplate(RATES), 'Listas')).toEqual([['0 - 0%'], ['4 - 15%']]);
});

it('la lista cubre las 1.000 filas de datos y todas las opciones', () => {
  expect(firstSheet(customerTemplate(TYPES))).toMatch(/sqref="A2:A1001"><formula1>Listas!\$A\$1:\$A\$2</);
  expect(firstSheet(productTemplate(RATES))).toMatch(/sqref="D2:D1001"><formula1>Listas!\$A\$1:\$A\$2</);
});

it('las instrucciones explican las reglas, cada columna y un ejemplo', () => {
  const customers = texts(customerTemplate(TYPES), 'Instrucciones').flat();
  expect(customers).toEqual(
    expect.arrayContaining([
      'Las columnas con * son obligatorias.',
      'Hasta 1.000 filas por archivo.',
      'Si el registro ya existe, se actualiza.',
      'Una celda opcional vacía no borra el dato que ya está guardado.',
      'Tipo de identificación *', 'Teléfono', '05 - CÉDULA', '1712345678', 'maria@ejemplo.ec',
    ]),
  );
  expect(texts(productTemplate(RATES), 'Instrucciones').flat()).toEqual(expect.arrayContaining(['SRV-001', '10.50', '0 - 0%']));
});

it('el ejemplo de cliente es una cédula aunque el catálogo empiece por otro tipo', () => {
  const example = texts(customerTemplate([TYPES[1]!, TYPES[0]!]), 'Instrucciones').find((row) => row[0] === 'Tipo de identificación *');
  expect(example?.[2]).toBe('05 - CÉDULA');
});
