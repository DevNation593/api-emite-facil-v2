import { strToU8, zipSync } from 'fflate';

/* Escritor de .xlsx para las plantillas: textos, formato por columna y listas desplegables. */

export type ColumnFormat = 'general' | 'text' | 'price';

export interface SheetSpec {
  name: string;
  /** Formato de toda la columna, también para las celdas que se llenen después. */
  columns: Array<{ width: number; format: ColumnFormat }>;
  rows: string[][];
  /** La fila 1 va en negrita y fija al desplazarse. */
  header: boolean;
  /** Listas desplegables: la columna (desde 0), sus filas de Excel y el rango con las opciones. */
  lists?: Array<{ column: number; firstRow: number; lastRow: number; source: string }>;
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_RELATIONS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const SPREADSHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

/** Posición de cada formato en <cellXfs>; 49 es «Texto» y 164, el primero propio. */
const STYLES: Record<ColumnFormat, number> = { general: 0, text: 1, price: 2 };
const HEADER_STYLE = 3;

const STYLES_XML =
  `${DECLARATION}<styleSheet xmlns="${MAIN}">` +
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="0.00####"/></numFmts>' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

/** Fecha fija: la misma plantilla son siempre los mismos bytes. */
const MODIFIED = new Date(1980, 0, 1);

function escape(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/** 0 → 'A'. Las plantillas no pasan de la Z. */
function letter(column: number): string {
  if (column > 25) throw new Error('El escritor solo admite columnas de la A a la Z');
  return String.fromCharCode(65 + column);
}

function sheetXml(sheet: SheetSpec): string {
  const columns = sheet.columns
    .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" style="${STYLES[c.format]}" customWidth="1"/>`)
    .join('');
  const rows = sheet.rows
    .map((row, r) => {
      const cells = row.map((text, c) => {
        if (text === '') return '';
        const style = sheet.header && r === 0 ? HEADER_STYLE : STYLES[sheet.columns[c]?.format ?? 'general'];
        return `<c r="${letter(c)}${r + 1}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escape(text)}</t></is></c>`;
      });
      return `<row r="${r + 1}">${cells.join('')}</row>`;
    })
    .join('');
  const lists = sheet.lists ?? [];
  const validations = lists.map(({ column, firstRow, lastRow, source }) => {
    const range = `${letter(column)}${firstRow}:${letter(column)}${lastRow}`;
    return (
      '<dataValidation type="list" allowBlank="1" showErrorMessage="1" errorTitle="Valor no admitido" ' +
      `error="Elija una opción de la lista" sqref="${range}"><formula1>${escape(source)}</formula1></dataValidation>`
    );
  });
  // El orden de estos elementos lo fija el formato: con otro, Excel da el archivo por dañado.
  return (
    `${DECLARATION}<worksheet xmlns="${MAIN}">` +
    `<sheetViews><sheetView workbookViewId="0">${
      sheet.header ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''
    }</sheetView></sheetViews>` +
    `<cols>${columns}</cols><sheetData>${rows}</sheetData>` +
    (lists.length === 0 ? '' : `<dataValidations count="${lists.length}">${validations.join('')}</dataValidations>`) +
    '</worksheet>'
  );
}

export function writeXlsx(sheets: SheetSpec[]): Buffer {
  const numbered = sheets.map((sheet, i) => ({ sheet, id: i + 1 }));
  const stylesId = sheets.length + 1;
  const parts: Record<string, string> = {
    '[Content_Types].xml':
      `${DECLARATION}<Types xmlns="${CONTENT_TYPES}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/xl/workbook.xml" ContentType="${SPREADSHEET_TYPE}.sheet.main+xml"/>` +
      `<Override PartName="/xl/styles.xml" ContentType="${SPREADSHEET_TYPE}.styles+xml"/>` +
      numbered
        .map(({ id }) => `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="${SPREADSHEET_TYPE}.worksheet+xml"/>`)
        .join('') +
      '</Types>',
    '_rels/.rels':
      `${DECLARATION}<Relationships xmlns="${PACKAGE_RELATIONS}">` +
      `<Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':
      `${DECLARATION}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONS}"><sheets>` +
      numbered.map(({ sheet, id }) => `<sheet name="${escape(sheet.name)}" sheetId="${id}" r:id="rId${id}"/>`).join('') +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      `${DECLARATION}<Relationships xmlns="${PACKAGE_RELATIONS}">` +
      numbered
        .map(({ id }) => `<Relationship Id="rId${id}" Type="${RELATIONS}/worksheet" Target="worksheets/sheet${id}.xml"/>`)
        .join('') +
      `<Relationship Id="rId${stylesId}" Type="${RELATIONS}/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': STYLES_XML,
    ...Object.fromEntries(numbered.map(({ sheet, id }) => [`xl/worksheets/sheet${id}.xml`, sheetXml(sheet)])),
  };
  const entries = Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)]);
  return Buffer.from(zipSync(Object.fromEntries(entries) as Record<string, Uint8Array>, { mtime: MODIFIED }));
}
