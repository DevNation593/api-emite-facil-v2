/**
 * Caracteres que cuentan como espacio. Excluye los espacios
 * de no ruptura (U+00A0, U+2007, U+202F) y U+0085, a diferencia de `\s` y `trim()` de JS.
 */
const WHITESPACE_CHARS =
  '\\t\\n\\u000B\\f\\r\\u001C-\\u001F \\u1680\\u2000-\\u2006\\u2008-\\u200A\\u2028\\u2029\\u205F\\u3000';
const LEADING = new RegExp(`^[${WHITESPACE_CHARS}]+`);
const ONE_WHITESPACE = new RegExp(`^[${WHITESPACE_CHARS}]$`);

/** Quita los espacios (WHITESPACE_CHARS) de los extremos. */
export function strip(value: string): string {
  // Desde el final y no con `[…]+$`, que tarda el cuadrado de los espacios interiores.
  let end = value.length;
  while (end > 0 && isWhitespaceChar(value[end - 1]!)) end--;
  return value.slice(0, end).replace(LEADING, '');
}

/** Como `Character.isWhitespace` sobre un solo carácter. */
export function isWhitespaceChar(character: string): boolean {
  return ONE_WHITESPACE.test(character);
}

/** Como `Character.isISOControl` sobre un solo carácter: U+0000–U+001F y U+007F–U+009F. */
export function isIsoControl(character: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^[\u0000-\u001f\u007f-\u009f]$/.test(character);
}

const ANY_WHITESPACE = new RegExp(`[${WHITESPACE_CHARS}]`, 'g');

/** Quita todo espacio (WHITESPACE_CHARS), también el interior. */
export function removeAllWhitespace(value: string): string {
  return value.replace(ANY_WHITESPACE, '');
}

// eslint-disable-next-line no-control-regex
const TRIM_EDGES = /^[\u0000- ]+|[\u0000- ]+$/g;

/** Quita en los extremos todo carácter hasta U+0020. */
export function trimControlChars(value: string): string {
  return value.replace(TRIM_EDGES, '');
}

/** Como `String.codePointCount`: un par sustituto cuenta uno; un sustituto suelto también. */
export function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}
