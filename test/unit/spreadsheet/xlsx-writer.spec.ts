import { strFromU8, unzipSync } from 'fflate';
import { readSheet } from '../../../src/spreadsheet/xlsx-reader.js';
import { type SheetSpec, writeXlsx } from '../../../src/spreadsheet/xlsx-writer.js';

const LIMITS = { maxBytes: 1_000_000, maxRows: 10 };
const sheet = (changes: Partial<SheetSpec> = {}): SheetSpec => ({
  name: 'Datos',
  header: true,
  columns: [{ width: 20, format: 'text' }],
  rows: [['Nombre']],
  ...changes,
});
const part = (file: Buffer, path: string) => strFromU8(unzipSync(file)[path]!);

it('lo que escribe lo lee readSheet, con acentos y caracteres de XML', () => {
  const file = writeXlsx([sheet({ rows: [['Razón <&> "social"'], ['  con espacios ']] })]);
  const rows = readSheet(file, 'Datos', LIMITS)!;
  expect(rows[0]!.cells.get(0)).toEqual({ kind: 'text', text: 'Razón <&> "social"' });
  expect(rows[1]!.cells.get(0)?.text).toBe('  con espacios ');
});

it('escribe varias hojas y cada una se lee por su nombre', () => {
  const file = writeXlsx([sheet(), sheet({ name: 'Otra & más', rows: [['x']] })]);
  expect(readSheet(file, 'Otra & más', LIMITS)![0]!.cells.get(0)?.text).toBe('x');
});

it('una celda vacía no se escribe', () => {
  const file = writeXlsx([sheet({ columns: [{ width: 5, format: 'text' }, { width: 5, format: 'text' }], rows: [['', 'b']] })]);
  expect([...readSheet(file, 'Datos', LIMITS)![0]!.cells.keys()]).toEqual([1]);
});

it('la columna entera lleva su formato: texto (49) o precio', () => {
  const file = writeXlsx([sheet({ columns: [{ width: 20, format: 'text' }, { width: 12, format: 'price' }] })]);
  const styles = part(file, 'xl/styles.xml');
  const formats = [...styles.split('<cellXfs')[1]!.matchAll(/<xf numFmtId="(\d+)"/g)].map((m) => m[1]);
  const columnStyles = [...part(file, 'xl/worksheets/sheet1.xml').matchAll(/<col min="(\d+)" max="\d+" width="\d+" style="(\d+)"/g)].map(
    (m) => [m[1], formats[Number(m[2])]],
  );
  expect(columnStyles).toEqual([['1', '49'], ['2', '164']]);
  expect(styles).toContain('<numFmt numFmtId="164" formatCode="0.00####"/>');
});

it('la lista apunta a su rango, rechaza otros valores y va después de los datos', () => {
  const xml = part(
    writeXlsx([sheet({ lists: [{ column: 0, firstRow: 2, lastRow: 1001, source: 'Listas!$A$1:$A$5' }] })]),
    'xl/worksheets/sheet1.xml',
  );
  expect(xml).toMatch(/<\/sheetData><dataValidations count="1"><dataValidation type="list"[^>]*showErrorMessage="1"[^>]*sqref="A2:A1001"><formula1>Listas!\$A\$1:\$A\$5<\/formula1>/);
});

it('el encabezado queda fijo solo si lo hay', () => {
  expect(part(writeXlsx([sheet()]), 'xl/worksheets/sheet1.xml')).toContain('state="frozen"');
  expect(part(writeXlsx([sheet({ header: false })]), 'xl/worksheets/sheet1.xml')).not.toContain('frozen');
});

it('dos escrituras iguales dan los mismos bytes', () => {
  expect(writeXlsx([sheet()]).equals(writeXlsx([sheet()]))).toBe(true);
});
