import { posix } from 'node:path';
import { unzipSync } from 'fflate';
import { plainSpreadsheetNumber } from '../common/decimals.js';
import { strip } from '../common/text.js';
import { readXml, type XmlHandler } from '../xml/secure-sax.js';

/*
 * Lector de .xlsx para archivos que sube cualquiera: solo descomprime las partes que usa, con un tope, y lee el XML
 * con el lector seguro, que rechaza DOCTYPE (docs/10-security.md). De una fórmula toma el resultado guardado.
 */

export interface SheetCell {
  /** 'error' es una celda con #N/A y similares, o con un valor lógico. */
  kind: 'text' | 'number' | 'error';
  text: string;
}

/** `number` es la fila de Excel, desde 1; `cells` va por columna, desde 0, y omite las vacías. */
export interface SheetRow {
  number: number;
  cells: ReadonlyMap<number, SheetCell>;
}

export interface XlsxLimits {
  /** Tope de lo descomprimido, entre todas las partes. */
  maxBytes: number;
  /** Tope de filas con algún contenido, encabezado incluido. */
  maxRows: number;
}

/** No es un .xlsx, está dañado o trae algo que no se admite. */
export class XlsxUnreadableError extends Error {}

/** Pasa de alguno de los límites. */
export class XlsxTooLargeError extends Error {}

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELATIONS = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS = 'xl/sharedStrings.xml';
const SHEET = /^xl\/worksheets\/[^/]+\.xml$/;

/** Las columnas desde esta se ignoran: ninguna plantilla llega tan lejos. */
const MAX_COLUMNS = 50;

/** null si el libro no tiene esa hoja. Omite las filas sin ninguna celda con contenido. */
export function readSheet(file: Buffer, sheetName: string, limits: XlsxLimits): SheetRow[] | null {
  try {
    const parts = unzip(file, limits.maxBytes);
    const path = sheetPath(parts, sheetName);
    if (path === null) return null;
    const shared = parts[SHARED_STRINGS];
    return readRows(required(parts, path), shared === undefined ? [] : readSharedStrings(shared), limits.maxRows);
  } catch (error) {
    if (error instanceof XlsxTooLargeError) throw error;
    // El motivo no lleva el contenido del archivo: solo el tipo de fallo.
    throw new XlsxUnreadableError(error instanceof Error ? error.name : 'desconocido');
  }
}

function unzip(file: Buffer, maxBytes: number): Record<string, Uint8Array> {
  let size = 0;
  return unzipSync(file, {
    filter: (part) => {
      if (part.name !== WORKBOOK && part.name !== WORKBOOK_RELATIONS && part.name !== SHARED_STRINGS && !SHEET.test(part.name)) {
        return false;
      }
      // fflate reserva justo lo declarado: quien declare de menos recibe un XML cortado, no más memoria.
      size += part.originalSize;
      if (size > maxBytes) throw new XlsxTooLargeError('El contenido descomprimido pasa del límite');
      return true;
    },
  });
}

function required(parts: Record<string, Uint8Array>, path: string): Uint8Array {
  const part = parts[path];
  if (part === undefined) throw new Error('Falta una parte del libro');
  return part;
}

function read(part: Uint8Array, handler: XmlHandler): void {
  readXml(Buffer.from(part.buffer, part.byteOffset, part.byteLength), handler);
}

/** El atributo por su nombre local: el espacio de nombres cambia en el formato Strict. */
function attribute(attributes: ReadonlyMap<string, string>, local: string, qualified = false): string | undefined {
  if (!qualified) return attributes.get(`{}${local}`);
  for (const [key, value] of attributes) if (!key.startsWith('{}') && key.endsWith(`}${local}`)) return value;
  return undefined;
}

function sheetPath(parts: Record<string, Uint8Array>, sheetName: string): string | null {
  let relation: string | undefined;
  read(required(parts, WORKBOOK), {
    open: (_uri, local, attributes) => {
      if (local === 'sheet' && attribute(attributes, 'name') === sheetName) relation = attribute(attributes, 'id', true);
    },
  });
  if (relation === undefined) return null;
  let target: string | undefined;
  read(required(parts, WORKBOOK_RELATIONS), {
    open: (_uri, local, attributes) => {
      if (local === 'Relationship' && attribute(attributes, 'Id') === relation) target = attribute(attributes, 'Target');
    },
  });
  if (target === undefined) throw new Error('La hoja no tiene su relación');
  // Relativa a xl/, o absoluta desde la raíz del paquete.
  return posix.resolve('/xl', target).slice(1);
}

/** Excel escribe un carácter de control como _x000D_, y un guion bajo que lo parezca, como _x005F_. */
function unescape(text: string): string {
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** Junta el texto de los <t>, salvo los de la guía fonética (<rPh>). */
class TextCollector {
  private text = '';
  private inText = false;
  private phonetic = 0;

  reset(): void {
    this.text = '';
  }

  open(local: string): void {
    if (local === 'rPh') this.phonetic++;
    this.inText = local === 't' && this.phonetic === 0;
  }

  add(text: string): void {
    if (this.inText) this.text += text;
  }

  close(local: string): void {
    if (local === 'rPh') this.phonetic--;
    if (local === 't') this.inText = false;
  }

  result(): string {
    return unescape(this.text);
  }
}

function readSharedStrings(part: Uint8Array): string[] {
  const strings: string[] = [];
  const collector = new TextCollector();
  read(part, {
    open: (_uri, local) => {
      if (local === 'si') collector.reset();
      collector.open(local);
    },
    text: (text) => collector.add(text),
    close: (_uri, local) => {
      collector.close(local);
      if (local === 'si') strings.push(collector.result());
    },
  });
  return strings;
}

/** 'C7' → 2. */
function columnOf(reference: string): number {
  const letters = /^([A-Z]{1,3})[0-9]+$/.exec(reference)?.[1];
  if (letters === undefined) throw new Error('Referencia de celda no válida');
  let column = 0;
  for (const letter of letters) column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}

function rowNumber(text: string): number {
  if (!/^[1-9][0-9]{0,6}$/.test(text)) throw new Error('Número de fila no válido');
  return Number(text);
}

const isBlank = (text: string) => strip(text.replaceAll('\u00a0', ' ')) === '';

function cellOf(type: string, raw: string, inline: string, shared: string[]): SheetCell | null {
  switch (type) {
    case 'inlineStr':
      return isBlank(inline) ? null : { kind: 'text', text: inline };
    case 's': {
      if (raw === '') return null;
      const text = /^[0-9]+$/.test(raw) ? shared[Number(raw)] : undefined;
      if (text === undefined) throw new Error('Texto compartido inexistente');
      return isBlank(text) ? null : { kind: 'text', text };
    }
    case 'str':
    case 'd': {
      const text = unescape(raw);
      return isBlank(text) ? null : { kind: 'text', text };
    }
    case 'e':
    case 'b':
      return raw === '' ? null : { kind: 'error', text: '' };
    default:
      return raw === '' ? null : { kind: 'number', text: plainSpreadsheetNumber(raw) };
  }
}

function readRows(part: Uint8Array, shared: string[], maxRows: number): SheetRow[] {
  const rows: SheetRow[] = [];
  const inline = new TextCollector();
  let number = 0;
  let column = -1;
  let cells = new Map<number, SheetCell>();
  let type = '';
  let raw = '';
  let inValue = false;
  read(part, {
    open: (_uri, local, attributes) => {
      if (local === 'row') {
        const given = attribute(attributes, 'r');
        number = given === undefined ? number + 1 : rowNumber(given);
        column = -1;
        cells = new Map();
      } else if (local === 'c') {
        const given = attribute(attributes, 'r');
        column = given === undefined ? column + 1 : columnOf(given);
        type = attribute(attributes, 't') ?? 'n';
        raw = '';
        inline.reset();
      }
      inValue = local === 'v';
      inline.open(local);
    },
    text: (text) => {
      if (inValue) raw += text;
      inline.add(text);
    },
    close: (_uri, local) => {
      inline.close(local);
      if (local === 'v') inValue = false;
      else if (local === 'c' && column < MAX_COLUMNS) {
        const cell = cellOf(type, raw, inline.result(), shared);
        if (cell !== null) cells.set(column, cell);
      } else if (local === 'row' && cells.size > 0) {
        if (rows.length === maxRows) throw new XlsxTooLargeError('Demasiadas filas');
        rows.push({ number, cells });
      }
    },
  });
  return rows;
}
