import { readSheet, type SheetRow, XlsxTooLargeError, XlsxUnreadableError } from '../../../src/spreadsheet/xlsx-reader.js';
import { workbook, workbookParts, zipOf } from '../../support/xlsx.js';

const LIMITS = { maxBytes: 20_000_000, maxRows: 3 };
const cells = (row: SheetRow) => [...row.cells].map(([column, cell]) => [column, cell.kind, cell.text]);
const firstCell = (sheetData: string, shared?: string[]) =>
  readSheet(workbook('Datos', sheetData, shared), 'Datos', LIMITS)![0]!.cells.get(0);

it('lee texto compartido, texto en línea, número y fórmula con su resultado', () => {
  const file = workbook(
    'Datos',
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Quito</t></is></c></row>' +
      '<row r="4"><c r="A4"><v>1.1000000000000001</v></c><c r="B4" t="str"><f>A1</f><v>Ana</v></c></row>',
    ['Nombre'],
  );
  const rows = readSheet(file, 'Datos', LIMITS)!;
  expect(rows.map((r) => r.number)).toEqual([1, 4]);
  expect(cells(rows[0]!)).toEqual([[0, 'text', 'Nombre'], [2, 'text', 'Quito']]);
  expect(cells(rows[1]!)).toEqual([[0, 'number', '1.1'], [1, 'text', 'Ana']]);
});

it('una celda con error de Excel o con un valor lógico es kind error', () => {
  expect(firstCell('<row r="1"><c r="A1" t="e"><v>#N/A</v></c></row>')?.kind).toBe('error');
  expect(firstCell('<row r="1"><c r="A1" t="b"><v>1</v></c></row>')?.kind).toBe('error');
});

it('un texto compartido que no existe es un archivo ilegible', () => {
  expect(() => firstCell('<row r="1"><c r="A1" t="s"><v>7</v></c></row>')).toThrow(XlsxUnreadableError);
});

it('un número que no se puede leer es un archivo ilegible', () => {
  expect(() => firstCell('<row r="1"><c r="A1"><v>abc</v></c></row>')).toThrow(XlsxUnreadableError);
});

it('une los tramos de un texto con formato y omite la guía fonética', () => {
  const shared = ['<r><t>Ma</t></r><r><rPr><b/></rPr><t>ría</t></r><rPh sb="0" eb="1"><t>x</t></rPh>'];
  expect(firstCell('<row r="1"><c r="A1" t="s"><v>0</v></c></row>', shared)?.text).toBe('María');
});

it('decodifica los caracteres escapados de Excel', () => {
  expect(firstCell('<row r="1"><c r="A1" t="s"><v>0</v></c></row>', ['a_x000D_b_x005F_x000D_'])?.text).toBe('a\rb_x000D_');
});

it('las filas vacías con formato no cuentan', () => {
  const empty = Array.from({ length: 5_000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" s="1"/><c r="B${i + 1}" t="inlineStr"><is><t> \u00a0 </t></is></c></row>`);
  expect(readSheet(workbook('Datos', empty.join('')), 'Datos', LIMITS)).toEqual([]);
});

it('sin atributo r, celdas y filas van en orden', () => {
  const rows = readSheet(workbook('Datos', '<row><c><v>1</v></c><c><v>2</v></c></row><row><c><v>3</v></c></row>'), 'Datos', LIMITS)!;
  expect(rows.map((r) => [r.number, cells(r)])).toEqual([
    [1, [[0, 'number', '1'], [1, 'number', '2']]],
    [2, [[0, 'number', '3']]],
  ]);
});

it('ignora las columnas lejanas', () => {
  expect(readSheet(workbook('Datos', '<row r="1"><c r="XFD1"><v>1</v></c></row>'), 'Datos', LIMITS)).toEqual([]);
});

it('sigue una ruta absoluta y admite el formato Strict', () => {
  const parts = workbookParts('Datos', '<row r="1"><c r="A1"><v>5</v></c></row>', [], '/xl/worksheets/sheet1.xml');
  const strict = Object.fromEntries(
    Object.entries(parts).map(([path, xml]) => [
      path,
      xml
        .replaceAll('http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://purl.oclc.org/ooxml/spreadsheetml/main')
        .replaceAll('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'),
    ]),
  );
  for (const file of [parts, strict]) expect(readSheet(zipOf(file), 'Datos', LIMITS)![0]!.cells.get(0)?.text).toBe('5');
});

it('lee un libro sin textos compartidos', () => {
  const { 'xl/sharedStrings.xml': _shared, ...parts } = workbookParts('Datos', '<row r="1"><c r="A1"><v>5</v></c></row>');
  expect(readSheet(zipOf(parts), 'Datos', LIMITS)).toHaveLength(1);
});

it('devuelve null si no está la hoja', () => {
  expect(readSheet(workbook('Otra', ''), 'Datos', LIMITS)).toBeNull();
});

it('más de maxRows filas con datos es demasiado grande', () => {
  const rows = (n: number) => workbook('Datos', '<row><c><v>1</v></c></row>'.repeat(n));
  expect(readSheet(rows(3), 'Datos', LIMITS)).toHaveLength(3);
  expect(() => readSheet(rows(4), 'Datos', LIMITS)).toThrow(XlsxTooLargeError);
});

it('más de maxBytes descomprimidos es demasiado grande', () => {
  const file = workbook('Datos', ' '.repeat(50_000));
  expect(file.length).toBeLessThan(5_000);
  expect(() => readSheet(file, 'Datos', { maxBytes: 40_000, maxRows: 3 })).toThrow(XlsxTooLargeError);
});

it('un ZIP que declara menos de lo que trae es ilegible', () => {
  const file = workbook('Datos', '<row><c><v>1</v></c></row>'.repeat(3));
  // El directorio central lleva el tamaño sin comprimir en el byte 24 de cada entrada: se rebaja en todas.
  const mark = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  for (let at = file.indexOf(mark); at >= 0; at = file.indexOf(mark, at + 4)) file.writeUInt32LE(20, at + 24);
  expect(() => readSheet(file, 'Datos', LIMITS)).toThrow(XlsxUnreadableError);
});

it.each([
  ['un DOCTYPE', () => zipOf({ ...workbookParts('Datos', ''), 'xl/workbook.xml': '<!DOCTYPE x [<!ENTITY a "b">]><workbook/>' })],
  ['un DOCTYPE en la hoja', () => zipOf({ ...workbookParts('Datos', ''), 'xl/worksheets/sheet1.xml': '<!DOCTYPE x><worksheet/>' })],
  ['un archivo vacío', () => Buffer.alloc(0)],
  ['un texto', () => Buffer.from('cédula;nombre')],
  ['un .xls', () => Buffer.from('d0cf11e0a1b11ae1'.padEnd(2_000, '0'), 'hex')],
  ['un ZIP cortado', () => workbook('Datos', '').subarray(0, 300)],
  ['un ZIP sin libro', () => zipOf({ 'hola.txt': 'hola' })],
])('%s es ilegible', (_name, file) => {
  expect(() => readSheet(file(), 'Datos', LIMITS)).toThrow(XlsxUnreadableError);
});

it('una fecha no es un número: Excel convierte 10.5 en 10-may', () => {
  const styles = (formats: string, ids: number[]) =>
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts>${formats}</numFmts>` +
    `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${ids.map((id) => `<xf numFmtId="${id}"/>`).join('')}</cellXfs></styleSheet>`;
  const kinds = (formats: string, ids: number[]) => {
    const row = `<row r="1">${ids.map((_, i) => `<c s="${i}"><v>46152</v></c>`).join('')}</row>`;
    const file = zipOf({ ...workbookParts('Datos', row), 'xl/styles.xml': styles(formats, ids) });
    return [...readSheet(file, 'Datos', LIMITS)![0]!.cells.values()].map((cell) => cell.kind);
  };
  // General, entero, moneda, porcentaje, texto; fecha corta, día y mes, hora, minutos.
  expect(kinds('', [0, 1, 7, 9, 49, 14, 16, 20, 45])).toEqual([
    'number', 'number', 'number', 'number', 'number', 'error', 'error', 'error', 'error',
  ]);
  const format = (id: number, code: string) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`;
  expect(
    kinds(format(164, 'dd/mm/yyyy') + format(165, '[h]:mm') + format(166, '[Red]#,##0.00&quot; dólares&quot;') + format(167, '[$$-300A]\\ #,##0.00'), [164, 165, 166, 167]),
  ).toEqual(['error', 'error', 'number', 'number']);
});

it('un texto con muchos espacios dentro no detiene el proceso', () => {
  const text = `x${' '.repeat(30_000)}x`;
  const started = performance.now();
  const rows = Array.from({ length: 3 }, (_, i) => `<row r="${i + 1}"><c t="inlineStr"><is><t>${text}</t></is></c></row>`);
  expect(readSheet(workbook('Datos', rows.join('')), 'Datos', LIMITS)).toHaveLength(3);
  expect(performance.now() - started).toBeLessThan(500);
});

it('un texto más largo de lo que admite Excel es un archivo ilegible', () => {
  const cell = '<row r="1"><c r="A1" t="s"><v>0</v></c></row>';
  expect(firstCell(cell, ['x'.repeat(32_767)])?.text).toHaveLength(32_767);
  expect(() => firstCell(cell, ['x'.repeat(32_768)])).toThrow(XlsxUnreadableError);
});

it('rechaza un ZIP con entradas que comparten los mismos bytes', () => {
  const zip = zipOf(workbookParts('Datos', '<row r="1"><c r="A1"><v>1</v></c></row>'));
  const end = zip.length - 22;
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  const central = zip.subarray(start, end);
  const tail = Buffer.from(zip.subarray(end));
  tail.writeUInt16LE(count * 50, 8);
  tail.writeUInt16LE(count * 50, 10);
  tail.writeUInt32LE(central.length * 50, 12);
  const file = Buffer.concat([zip.subarray(0, start), ...Array.from({ length: 50 }, () => central), tail]);
  expect(() => readSheet(file, 'Datos', LIMITS)).toThrow(XlsxUnreadableError);
});
