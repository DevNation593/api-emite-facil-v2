import { lookup } from 'node:dns/promises';
import { strip } from '../common/java-text.js';

/*
 * A qué direcciones puede llamar la aplicación por encargo de un cliente, como webhook/WebhookUrlPolicy.java. La
 * dirección la escribe él, así que no se confía en ella: solo https y solo servidores de la internet pública. Si no,
 * serviría para alcanzar desde dentro lo que desde fuera no se ve (otros servicios, la consola de la nube, la propia
 * base).
 *
 * `vet` devuelve la dirección ya comprobada, y es a esa a la que hay que conectarse: volver a resolver el nombre al
 * enviar dejaría que cambiara entre la comprobación y el uso.
 */

export const MAX_URL_LENGTH = 2048;

/** Una dirección que no se admite. Su mensaje nunca repite la dirección: va a la respuesta y a `last_error`. */
export class WebhookUrlException extends Error {
  constructor(
    message: string,
    /** Si puede resolverse sola (el nombre no se encontró ahora): el aviso se reintenta en vez de fallar. */
    readonly temporary = false,
  ) {
    super(message);
    this.name = 'WebhookUrlException';
  }
}

/** Lo que la política mira de una dirección, con los valores de `java.net.URI` (`port` -1 si no lo lleva). */
export interface ParsedWebhookUrl {
  /** Como se escribió (`getScheme`); ya se comprobó que, en minúsculas, es https (o http en desarrollo). */
  scheme: string;
  /** Como se escribió (`getHost`): un literal IPv6 va entre corchetes. */
  host: string;
  port: number;
  rawPath: string;
  rawQuery: string | null;
}

/** Cómo se resuelve un nombre; las pruebas ponen el suyo. Lanza si el nombre no existe. */
export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address);

/** Lo que `getaddrinfo` leería como número (`127.1`, `0x7f000001`) y Java buscaría como nombre sin encontrarlo. */
const NUMERIC_NAME = /^(0[xX][0-9a-fA-F]*|[0-9]+)(\.(0[xX][0-9a-fA-F]*|[0-9]+)){0,3}$/;

const NOT_FOUND = 'No se encontró el servidor de la dirección';
const NOT_PUBLIC = 'La dirección debe ser de un servidor público de internet, no de una red local o privada';

export class WebhookUrlPolicy {
  constructor(
    private readonly allowInsecureHttp: boolean,
    private readonly allowPrivateAddresses: boolean,
    private readonly resolver: Resolver = systemResolver,
  ) {}

  /** Comprueba la forma de la dirección, sin resolver su nombre. */
  parse(url: string | null): ParsedWebhookUrl {
    if (url === null || strip(url) === '' || url.length > MAX_URL_LENGTH) {
      throw new WebhookUrlException(`La dirección debe tener entre 1 y ${MAX_URL_LENGTH} caracteres`);
    }
    for (let i = 0; i < url.length; i++) {
      const code = url.charCodeAt(i);
      if (code <= 0x20 || code >= 0x7f) {
        // La petición se escribe en ASCII: una tilde sin codificar llegaría convertida en otra cosa.
        throw new WebhookUrlException(
          'La dirección solo puede llevar letras sin tilde, dígitos y signos; codifique lo demás con %',
        );
      }
    }
    let uri: JavaUri;
    try {
      uri = new JavaUri(url);
    } catch (error) {
      if (error instanceof UriSyntaxError) throw new WebhookUrlException('La dirección no está bien escrita');
      throw error;
    }
    const scheme = uri.scheme?.toLowerCase() ?? '';
    if (scheme !== 'https' && !(this.allowInsecureHttp && scheme === 'http')) {
      throw new WebhookUrlException('La dirección debe empezar por https://');
    }
    if (uri.host === null || strip(uri.host) === '') {
      throw new WebhookUrlException('La dirección no indica un servidor válido');
    }
    if (uri.host.endsWith('.')) throw new WebhookUrlException('El nombre del servidor no puede acabar en punto');
    if (uri.userInfo !== null || (uri.authority?.includes('@') ?? false)) {
      throw new WebhookUrlException('La dirección no puede llevar usuario ni contraseña');
    }
    if (uri.fragment !== null) throw new WebhookUrlException('La dirección no puede llevar fragmento (#)');
    if (uri.port === 0 || uri.port > 65535) throw new WebhookUrlException('El puerto de la dirección no es válido');
    return {
      scheme: uri.scheme as string,
      host: uri.host,
      port: uri.port,
      rawPath: uri.path ?? '',
      rawQuery: uri.query,
    };
  }

  /**
   * Resuelve el servidor y devuelve la dirección a la que conectarse, escrita como `getHostAddress`. La rechaza si
   * alguna de las direcciones a las que resuelve no es de la internet pública.
   */
  async vet(url: ParsedWebhookUrl): Promise<string> {
    const bracketed = url.host.startsWith('[');
    // Un literal IPv6 viene entre corchetes.
    const host = bracketed ? url.host.slice(1, -1) : url.host;
    let addresses: string[];
    const literal = javaInetLiteral(host);
    if (literal !== null) {
      // Un literal no consulta DNS, como InetAddress.getAllByName.
      addresses = [literal];
    } else if (bracketed || host.includes(':') || NUMERIC_NAME.test(host)) {
      // Lo que Java no lee como literal y tampoco encontraría como nombre (un IPv6 con zona, `0x7f000001`).
      throw new WebhookUrlException(NOT_FOUND, true);
    } else {
      let resolved: string[];
      try {
        resolved = await this.resolver(host);
      } catch {
        throw new WebhookUrlException(NOT_FOUND, true);
      }
      addresses = resolved.map((address) => javaInetLiteral(address.replace(/%.*$/, '')) ?? address);
    }
    if (addresses.length === 0) throw new WebhookUrlException(NOT_FOUND, true);
    if (!this.allowPrivateAddresses) {
      for (const address of addresses) {
        if (!WebhookUrlPolicy.isPublic(address)) throw new WebhookUrlException(NOT_PUBLIC);
      }
    }
    return addresses[0] as string;
  }

  /** Si la dirección es de la internet pública: ni local, ni privada, ni reservada. Lo que no es una IP no lo es. */
  static isPublic(address: string): boolean {
    const raw = literalBytes(address);
    if (raw === null) return false;
    if (raw.length === 4) return isPublicV4(raw[0] as number, raw[1] as number, raw[2] as number);
    const first = raw[0] as number;
    const second = raw[1] as number;
    // De IPv6 solo vale el rango de direcciones globales (2000::/3)...
    if ((first & 0xe0) !== 0x20) return false;
    // ...menos lo que dentro de él está reservado o lleva dentro una dirección IPv4:
    // 2001::/23 (protocolos, incluido Teredo), 2001:db8::/32 (documentación) y 2002::/16 (6to4).
    const protocols = first === 0x20 && second === 0x01 && ((raw[2] as number) & 0xfe) === 0;
    const documentation = first === 0x20 && second === 0x01 && raw[2] === 0x0d && raw[3] === 0xb8;
    const sixToFour = first === 0x20 && second === 0x02;
    return !protocols && !documentation && !sixToFour;
  }
}

function isPublicV4(a: number, b: number, c: number): boolean {
  return !(
    a === 0 || // "esta red"
    a === 10 || // privada
    (a === 100 && b >= 64 && b <= 127) || // compartida entre operadores (CGNAT)
    a === 127 || // la propia máquina
    (a === 169 && b === 254) || // enlace local: aquí viven los metadatos de las nubes
    (a === 172 && b >= 16 && b <= 31) || // privada
    (a === 192 && b === 0 && c === 0) || // asignaciones de protocolo
    (a === 192 && b === 0 && c === 2) || // documentación
    (a === 192 && b === 88 && c === 99) || // relevo 6to4
    (a === 192 && b === 168) || // privada
    (a === 198 && (b === 18 || b === 19)) || // pruebas de rendimiento
    (a === 198 && b === 51 && c === 100) || // documentación
    (a === 203 && b === 0 && c === 113) || // documentación
    a >= 224 // multidifusión, reservadas y difusión
  );
}

// ------------------------------------------------------------------------------------------- literales IP

/**
 * Un literal IP leído como `InetAddress.getByName` y escrito como `getHostAddress` (IPv6 sin abreviar, una mapeada
 * `::ffff:` como IPv4), o `null` si Java lo buscaría como nombre. Una zona (`%eth0`) da `null`: Java solo la acepta si
 * la interfaz existe en la máquina.
 */
export function javaInetLiteral(text: string): string | null {
  const raw = literalBytes(text);
  if (raw === null) return null;
  if (raw.length === 4) return raw.join('.');
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((raw[i] as number) << 8) | (raw[i + 1] as number)).toString(16));
  return groups.join(':');
}

const HEX_DIGITS = '0123456789abcdefABCDEF';

function literalBytes(text: string): number[] | null {
  if (text.length === 0) return null;
  const first = text.charAt(0);
  if (!HEX_DIGITS.includes(first) && first !== ':') return null;
  const v4 = textToNumericFormatV4(text);
  if (v4 !== null) return v4;
  if (text.includes('%')) return null;
  return textToNumericFormatV6(text);
}

/** `IPAddressUtil.textToNumericFormatV4`: de una a cuatro partes decimales (`127.1`, `2130706433`). */
function textToNumericFormatV4(src: string): number[] | null {
  const res = [0, 0, 0, 0];
  let value = 0;
  let currentByte = 0;
  let newOctet = true;
  if (src.length === 0 || src.length > 15) return null;
  for (const character of src) {
    if (character === '.') {
      if (newOctet || value > 0xff || currentByte === 3) return null;
      res[currentByte++] = value;
      value = 0;
      newOctet = true;
    } else {
      if (character < '0' || character > '9') return null;
      value = value * 10 + (character.charCodeAt(0) - 48);
      newOctet = false;
    }
  }
  if (newOctet || value >= 2 ** ((4 - currentByte) * 8)) return null;
  for (let i = 3; i >= currentByte; i--) {
    res[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return res;
}

/** `IPAddressUtil.textToNumericFormatV6`, sin zona; una mapeada `::ffff:a.b.c.d` vuelve como sus cuatro bytes. */
function textToNumericFormatV6(src: string): number[] | null {
  if (src.length < 2) return null;
  const dst = Array.from({ length: 16 }, () => 0);
  const length = src.length;
  let colonp = -1;
  let i = 0;
  let j = 0;
  if (src.charAt(i) === ':' && src.charAt(++i) !== ':') return null;
  let curtok = i;
  let sawXdigit = false;
  let value = 0;
  while (i < length) {
    const ch = src.charAt(i++);
    const digit = HEX_DIGITS.indexOf(ch);
    if (digit !== -1) {
      value = (value << 4) | parseInt(ch, 16);
      if (value > 0xffff) return null;
      sawXdigit = true;
      continue;
    }
    if (ch === ':') {
      curtok = i;
      if (!sawXdigit) {
        if (colonp !== -1) return null;
        colonp = j;
        continue;
      } else if (i === length) {
        return null;
      }
      if (j + 2 > 16) return null;
      dst[j++] = (value >> 8) & 0xff;
      dst[j++] = value & 0xff;
      sawXdigit = false;
      value = 0;
      continue;
    }
    if (ch === '.' && j + 4 <= 16) {
      const ia4 = src.substring(curtok, length);
      if (ia4.split('.').length - 1 !== 3) return null;
      const v4 = textToNumericFormatV4(ia4);
      if (v4 === null) return null;
      for (const byte of v4) dst[j++] = byte;
      sawXdigit = false;
      break;
    }
    return null;
  }
  if (sawXdigit) {
    if (j + 2 > 16) return null;
    dst[j++] = (value >> 8) & 0xff;
    dst[j++] = value & 0xff;
  }
  if (colonp !== -1) {
    const n = j - colonp;
    if (j === 16) return null;
    for (let k = 1; k <= n; k++) {
      dst[16 - k] = dst[colonp + n - k] as number;
      dst[colonp + n - k] = 0;
    }
    j = 16;
  }
  if (j !== 16) return null;
  const mapped = dst.slice(0, 10).every((byte) => byte === 0) && dst[10] === 0xff && dst[11] === 0xff;
  return mapped ? dst.slice(12) : dst;
}

// ------------------------------------------------------------------------------------------- java.net.URI

/** Lo que `new URI(text)` rechaza con `URISyntaxException`. */
class UriSyntaxError extends Error {}

/** Clases de caracteres de `java.net.URI` (RFC 2396 con sus desviaciones); `escaped` admite `%hh`. */
interface CharClass {
  chars: string;
  escaped: boolean;
}

const DIGIT = '0123456789';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const ALPHA = LOWER + LOWER.toUpperCase();
const ALPHANUM = ALPHA + DIGIT;
const UNRESERVED = ALPHANUM + "-_.!~*'()";
const charClass = (chars: string, escaped = false): CharClass => ({
  chars,
  escaped,
});
const C_ALPHA = charClass(ALPHA);
const C_DIGIT = charClass(DIGIT);
const C_HEX = charClass(HEX_DIGITS);
const C_ALPHANUM = charClass(ALPHANUM);
const C_ALPHANUM_DASH = charClass(`${ALPHANUM}-`);
const C_DIGIT_DOT = charClass(`${DIGIT}.`);
const C_SCHEME = charClass(`${ALPHA}${DIGIT}+-.`);
const C_URIC = charClass(`;/?:@&=+$,[]${UNRESERVED}`, true);
const C_PATH = charClass(`${UNRESERVED}:@&=+$,;/`, true);
const C_USERINFO = charClass(`${UNRESERVED};:&=+$,`, true);
const C_REG_NAME = charClass(`${UNRESERVED}$,;:@&=+`, true);
const C_SERVER = charClass(`${C_USERINFO.chars}${ALPHANUM}-.:@[]`, true);
const C_SERVER_PERCENT = charClass(`${C_SERVER.chars}%`, true);
const C_SCOPE_ID = charClass(`${ALPHANUM}_.`);

/**
 * El analizador de `java.net.URI` (`URI.Parser` con `requireServerAuthority = false`), solo para texto ASCII visible:
 * la política rechaza lo demás antes. Una autoridad que no se lee como servidor queda como de registro, sin `host`.
 */
class JavaUri {
  scheme: string | null = null;
  authority: string | null = null;
  userInfo: string | null = null;
  host: string | null = null;
  port = -1;
  path: string | null = null;
  query: string | null = null;
  fragment: string | null = null;
  private ipv6ByteCount = 0;

  constructor(private readonly input: string) {
    this.parse();
  }

  private fail(): never {
    throw new UriSyntaxError();
  }

  private at(start: number, end: number, text: string): boolean {
    if (text.length > end - start) return false;
    return this.input.startsWith(text, start);
  }

  /** Hasta el primer carácter de `stop` (su posición) o el final; -1 si antes aparece uno de `err`. */
  private scanUntil(start: number, end: number, err: string, stop: string): number {
    let p = start;
    while (p < end) {
      const c = this.input.charAt(p);
      if (err.includes(c)) return -1;
      if (stop.includes(c)) break;
      p++;
    }
    return p;
  }

  /** La posición siguiente si en `start` está `c`; si no, `start`. */
  private scanChar(start: number, end: number, c: string): number {
    return start < end && this.input.charAt(start) === c ? start + 1 : start;
  }

  private scanClass(start: number, end: number, accepted: CharClass): number {
    let p = start;
    while (p < end) {
      const c = this.input.charAt(p);
      if (accepted.chars.includes(c)) {
        p++;
        continue;
      }
      if (accepted.escaped && c === '%') {
        if (
          p + 3 <= end &&
          C_HEX.chars.includes(this.input.charAt(p + 1)) &&
          C_HEX.chars.includes(this.input.charAt(p + 2))
        ) {
          p += 3;
          continue;
        }
        this.fail(); // "Malformed escape pair"
      }
      break;
    }
    return p;
  }

  private checkChars(start: number, end: number, accepted: CharClass): void {
    if (this.scanClass(start, end, accepted) < end) this.fail();
  }

  private parse(): void {
    const n = this.input.length;
    let p = this.scanUntil(0, n, '/?#', ':');
    if (p >= 0 && this.at(p, n, ':')) {
      if (p === 0) this.fail();
      this.checkChars(0, 1, C_ALPHA);
      this.checkChars(1, p, C_SCHEME);
      this.scheme = this.input.substring(0, p);
      p++;
      if (this.at(p, n, '/')) {
        p = this.parseHierarchical(p, n);
      } else {
        // Opaca (`mailto:...`): sin servidor.
        const q = this.scanUntil(p, n, '', '#');
        if (q <= p) this.fail();
        this.checkChars(p, q, C_URIC);
        p = q;
      }
    } else {
      p = this.parseHierarchical(0, n);
    }
    if (this.at(p, n, '#')) {
      this.checkChars(p + 1, n, C_URIC);
      this.fragment = this.input.substring(p + 1, n);
      p = n;
    }
    if (p < n) this.fail();
  }

  private parseHierarchical(start: number, n: number): number {
    let p = start;
    if (this.at(p, n, '/') && this.at(p + 1, n, '/')) {
      p += 2;
      const q = this.scanUntil(p, n, '', '/?#');
      if (q > p) {
        p = this.parseAuthority(p, q);
      } else if (q >= n) {
        this.fail(); // "Expected authority"
      }
      // Desviación de Java: una autoridad vacía antes de ruta, consulta o fragmento se admite.
    }
    let q = this.scanUntil(p, n, '', '?#');
    this.checkChars(p, q, C_PATH);
    this.path = this.input.substring(p, q);
    p = q;
    if (this.at(p, n, '?')) {
      p++;
      q = this.scanUntil(p, n, '', '#');
      this.checkChars(p, q, C_URIC);
      this.query = this.input.substring(p, q);
      p = q;
    }
    return p;
  }

  private parseAuthority(start: number, n: number): number {
    const p = start;
    let q = p;
    let failure: UriSyntaxError | null = null;
    const serverChars =
      this.scanUntil(p, n, '', ']') > p
        ? this.scanClass(p, n, C_SERVER_PERCENT) === n
        : this.scanClass(p, n, C_SERVER) === n;
    const regChars = this.scanClass(p, n, C_REG_NAME) === n;
    if (regChars && !serverChars) {
      this.authority = this.input.substring(p, n);
      return n;
    }
    if (serverChars) {
      try {
        q = this.parseServer(p, n);
        if (q < n) this.fail();
        this.authority = this.input.substring(p, n);
      } catch (error) {
        if (!(error instanceof UriSyntaxError)) throw error;
        this.userInfo = null;
        this.host = null;
        this.port = -1;
        failure = error;
        q = p;
      }
    }
    if (q < n) {
      if (regChars) {
        this.authority = this.input.substring(p, n);
      } else if (failure !== null) {
        throw failure;
      } else {
        this.fail();
      }
    }
    return n;
  }

  private parseServer(start: number, n: number): number {
    let p = start;
    let q = this.scanUntil(p, n, '/?#', '@');
    if (q >= p && this.at(q, n, '@')) {
      this.checkChars(p, q, C_USERINFO);
      this.userInfo = this.input.substring(p, q);
      p = q + 1;
    }
    if (this.at(p, n, '[')) {
      p++;
      q = this.scanUntil(p, n, '/?#', ']');
      if (q > p && this.at(q, n, ']')) {
        const r = this.scanUntil(p, q, '', '%');
        if (r > p) {
          this.parseIPv6Reference(p, r);
          if (r + 1 === q) this.fail(); // "scope id expected"
          this.checkChars(r + 1, q, C_SCOPE_ID);
        } else {
          this.parseIPv6Reference(p, q);
        }
        this.host = this.input.substring(p - 1, q + 1);
        p = q + 1;
      } else {
        this.fail(); // "Expected closing bracket for IPv6 address"
      }
    } else {
      q = this.parseIPv4Address(p, n);
      if (q <= p) q = this.parseHostname(p, n);
      p = q;
    }
    if (this.at(p, n, ':')) {
      p++;
      q = this.scanUntil(p, n, '', '/');
      if (q > p) {
        this.checkChars(p, q, C_DIGIT);
        const port = Number(this.input.substring(p, q));
        if (port > 2147483647) this.fail(); // "Malformed port number"
        this.port = port;
        p = q;
      }
    }
    if (p < n) this.fail(); // "Expected port number"
    return p;
  }

  private parseIPv4Address(start: number, n: number): number {
    let p: number;
    try {
      p = this.scanIPv4Address(start, n, false);
    } catch (error) {
      if (error instanceof UriSyntaxError) return -1;
      throw error;
    }
    // Tras una IPv4 solo puede venir ":".
    if (p > start && p < n && this.input.charAt(p) !== ':') p = -1;
    if (p > start) this.host = this.input.substring(start, p);
    return p;
  }

  private scanIPv4Address(start: number, n: number, strict: boolean): number {
    let p = start;
    let q = start;
    const m = this.scanClass(p, n, C_DIGIT_DOT);
    if (m <= p || (strict && m !== n)) return -1;
    for (let part = 0; ; part++) {
      if ((q = this.scanByte(p, m)) <= p) break;
      p = q;
      if (part === 3) {
        if (q < m) break;
        return q;
      }
      if ((q = this.scanChar(p, m, '.')) <= p) break;
      p = q;
    }
    return this.fail(); // "Malformed IPv4 address"
  }

  private scanByte(start: number, n: number): number {
    const q = this.scanClass(start, n, C_DIGIT);
    if (q <= start) return q;
    return Number(this.input.substring(start, q)) > 255 ? start : q;
  }

  private parseHostname(start: number, n: number): number {
    let p = start;
    let q: number;
    let l = -1; // Inicio de la última etiqueta
    do {
      q = this.scanClass(p, n, C_ALPHANUM);
      if (q <= p) break;
      l = p;
      p = q;
      q = this.scanClass(p, n, C_ALPHANUM_DASH);
      if (q > p) {
        if (this.input.charAt(q - 1) === '-') this.fail();
        p = q;
      }
      q = this.scanChar(p, n, '.');
      if (q <= p) break;
      p = q;
    } while (p < n);
    if (p < n && !this.at(p, n, ':')) this.fail();
    if (l < 0) this.fail();
    // En un nombre con dominio, la última etiqueta empieza por letra.
    if (l > start && !C_ALPHA.chars.includes(this.input.charAt(l))) this.fail();
    this.host = this.input.substring(start, p);
    return p;
  }

  private parseIPv6Reference(start: number, n: number): number {
    let p = start;
    let compressedZeros = false;
    const q = this.scanHexSeq(p, n);
    if (q > p) {
      p = q;
      if (this.at(p, n, '::')) {
        compressedZeros = true;
        p = this.scanHexPost(p + 2, n);
      } else if (this.at(p, n, ':')) {
        p = this.takeIPv4Address(p + 1, n);
        this.ipv6ByteCount += 4;
      }
    } else if (this.at(p, n, '::')) {
      compressedZeros = true;
      p = this.scanHexPost(p + 2, n);
    }
    if (p < n) this.fail();
    if (this.ipv6ByteCount > 16) this.fail();
    if (!compressedZeros && this.ipv6ByteCount < 16) this.fail();
    if (compressedZeros && this.ipv6ByteCount === 16) this.fail();
    return p;
  }

  private scanHexPost(start: number, n: number): number {
    let p = start;
    if (p === n) return p;
    const q = this.scanHexSeq(p, n);
    if (q > p) {
      p = q;
      if (this.at(p, n, ':')) {
        p++;
        p = this.takeIPv4Address(p, n);
        this.ipv6ByteCount += 4;
      }
    } else {
      p = this.takeIPv4Address(p, n);
      this.ipv6ByteCount += 4;
    }
    return p;
  }

  private scanHexSeq(start: number, n: number): number {
    let p = start;
    let q = this.scanClass(p, n, C_HEX);
    if (q <= p) return -1;
    if (this.at(q, n, '.')) return -1; // Empieza una IPv4
    if (q > p + 4) this.fail();
    this.ipv6ByteCount += 2;
    p = q;
    while (p < n) {
      if (!this.at(p, n, ':')) break;
      if (this.at(p + 1, n, ':')) break; // "::"
      p++;
      q = this.scanClass(p, n, C_HEX);
      if (q <= p) this.fail();
      if (this.at(q, n, '.')) {
        p--;
        break;
      }
      if (q > p + 4) this.fail();
      this.ipv6ByteCount += 2;
      p = q;
    }
    return p;
  }

  private takeIPv4Address(start: number, n: number): number {
    const p = this.scanIPv4Address(start, n, true);
    if (p <= start) this.fail();
    return p;
  }
}
