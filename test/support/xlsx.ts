import { strToU8, zipSync } from 'fflate';

/** Un .xlsx mínimo: ruta interna → XML. */
export function zipOf(parts: Record<string, string>): Buffer {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([path, xml]) => [path, strToU8(xml)]))));
}

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';

/** Las partes de un libro de una hoja con ese contenido de <sheetData>. */
export function workbookParts(
  sheetName: string,
  sheetData: string,
  shared: string[] = [],
  target = 'worksheets/sheet1.xml',
): Record<string, string> {
  return {
    'xl/workbook.xml': `<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="${target}"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="${MAIN}">${shared.map((si) => (si.startsWith('<') ? `<si>${si}</si>` : `<si><t>${si}</t></si>`)).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${MAIN}"><sheetData>${sheetData}</sheetData></worksheet>`,
  };
}

/** Libro de una hoja; un texto compartido que empieza por `<` se escribe tal cual dentro de su <si>. */
export function workbook(sheetName: string, sheetData: string, shared: string[] = []): Buffer {
  return zipOf(workbookParts(sheetName, sheetData, shared));
}
