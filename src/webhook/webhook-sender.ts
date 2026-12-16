import { connect as netConnect, type Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { ParsedWebhookUrl } from './webhook-url-policy.js';

/*
 * Entrega un aviso por HTTP. No usa un cliente HTTP a propósito: se conecta a la
 * dirección IP que ya se comprobó (no a lo que el nombre resuelva en ese instante), no sigue redirecciones y de la
 * respuesta lee solo la línea de estado definitiva, con un plazo que abarca el intento entero. Las respuestas
 * informativas (1xx salvo 101) y sus cabeceras se descartan, hasta un tope de bytes. Lo que responda un receptor no
 * interesa y no se guarda.
 */

/** Resultado de un intento: el código HTTP, o cero y el motivo si no hubo respuesta. */
export interface SendResult {
  status: number;
  error: string | null;
}

export function delivered(result: SendResult): boolean {
  return result.status >= 200 && result.status < 300;
}

const MAX_STATUS_LINE = 512;
/** Lo más que se lee de respuestas informativas (1xx) antes de la definitiva. */
const MAX_INFORMATIONAL_BYTES = 16 * 1024;
// La frase de estado no admite U+0085 (un byte 0x85 leído como Latin-1), que `.` de JS sí aceptaría.
const STATUS_LINE = /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: [^\u0085]*)?$/;
const IP_LITERAL = /^(?:[0-9.]+|\[.*\])$/;

const TIMEOUT = 'El receptor no respondió a tiempo';
const TLS_FAILED = 'No se pudo establecer una conexión segura con el receptor (certificado o TLS)';
const CONNECTION_FAILED = 'No se pudo conectar con el receptor';
const NOT_HTTP = 'El receptor respondió algo que no es HTTP';

/** La cabecera de la petición; lo que no sea ASCII sale como `?` (`US_ASCII`). */
export function requestHead(
  url: ParsedWebhookUrl,
  port: number,
  headers: ReadonlyArray<readonly [string, string]>,
  length: number,
): string {
  const https = url.scheme.toLowerCase() === 'https';
  const path = url.rawPath === '' ? '/' : url.rawPath;
  const target = url.rawQuery === null ? path : `${path}?${url.rawQuery}`;
  const defaultPort = port === (https ? 443 : 80);
  let head = `POST ${target} HTTP/1.1\r\n`;
  head += `Host: ${url.host}${defaultPort ? '' : `:${port}`}\r\n`;
  head += 'User-Agent: einvoice-webhooks/1\r\n';
  head += 'Accept: */*\r\n';
  head += 'Connection: close\r\n';
  head += `Content-Length: ${length}\r\n`;
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  return `${head}\r\n`;
}

export class WebhookSender {
  constructor(
    private readonly connectTimeoutMs: number,
    private readonly totalTimeoutMs: number,
    private readonly tlsOptions: ConnectionOptions = {},
  ) {}

  /**
   * Envía el aviso a la dirección dada, que debe ser la que devolvió `WebhookUrlPolicy.vet` para esa URL. Nunca
   * rechaza por un fallo de red: lo devuelve.
   */
  send(
    url: ParsedWebhookUrl,
    address: string,
    headers: ReadonlyArray<readonly [string, string]>,
    body: Buffer,
  ): Promise<SendResult> {
    const https = url.scheme.toLowerCase() === 'https';
    const port = url.port !== -1 ? url.port : https ? 443 : 80;
    const request = Buffer.concat([
      Buffer.from(requestHead(url, port, headers, body.length).replace(/[^\p{ASCII}]/gu, '?'), 'ascii'),
      body,
    ]);

    return new Promise((resolve) => {
      let settled = false;
      let secure: TLSSocket | null = null;
      let handshakeDone = false;
      const line: number[] = [];
      // Tras una respuesta informativa se saltan sus cabeceras hasta la línea vacía.
      let skippingHeaders = false;
      let headerLineLength = 0;
      let informationalBytes = 0;

      const finish = (result: SendResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearTimeout(connectDeadline);
        secure?.destroy();
        plain.destroy();
        resolve(result);
      };

      const plain: Socket = netConnect({ host: address, port });
      // El plazo es de todo el intento: una respuesta que llega a cuentagotas no lo alarga.
      const deadline = setTimeout(() => finish({ status: 0, error: TIMEOUT }), this.totalTimeoutMs);
      const connectDeadline = setTimeout(
        () => finish({ status: 0, error: TIMEOUT }),
        Math.min(this.connectTimeoutMs, this.totalTimeoutMs),
      );

      /** Interpreta la línea leída; devuelve true si era informativa y hay que esperar la definitiva. */
      const statusLine = (): boolean => {
        const match = STATUS_LINE.exec(Buffer.from(line).toString('latin1'));
        const status = match === null ? 0 : Number(match[1]);
        if (status >= 100 && status < 200 && status !== 101) {
          line.length = 0;
          skippingHeaders = true;
          headerLineLength = 0;
          return true;
        }
        finish(match === null ? { status: 0, error: NOT_HTTP } : { status, error: null });
        return false;
      };

      /** La línea de estado definitiva, sin leer más allá de los topes. */
      const read = (chunk: Buffer): void => {
        for (const byte of chunk) {
          if (settled) return;
          if (skippingHeaders || informationalBytes > 0) {
            informationalBytes++;
            if (informationalBytes > MAX_INFORMATIONAL_BYTES) return finish({ status: 0, error: NOT_HTTP });
          }
          if (skippingHeaders) {
            if (byte === 0x0a) {
              if (headerLineLength === 0) skippingHeaders = false;
              headerLineLength = 0;
            } else if (byte !== 0x0d) headerLineLength++;
            continue;
          }
          if (byte === 0x0a) {
            if (!statusLine()) return;
            continue;
          }
          if (byte !== 0x0d) line.push(byte);
          if (line.length >= MAX_STATUS_LINE && !statusLine()) return;
        }
      };

      const exchange = (socket: Socket): void => {
        socket.on('data', read);
        // Sin más datos, lo leído hasta aquí es la línea; a mitad de una respuesta informativa no hay respuesta.
        socket.on('end', () => {
          if (skippingHeaders || statusLine()) finish({ status: 0, error: NOT_HTTP });
        });
        socket.on('close', () => finish({ status: 0, error: CONNECTION_FAILED }));
        socket.write(request);
      };

      plain.on('error', () => finish({ status: 0, error: CONNECTION_FAILED }));
      plain.once('connect', () => {
        clearTimeout(connectDeadline);
        if (!https) {
          exchange(plain);
          return;
        }
        const name = url.host.startsWith('[') ? url.host.slice(1, -1) : url.host;
        secure = tlsConnect({
          ...this.tlsOptions,
          socket: plain,
          // Sin SNI para un literal IP; la identidad del certificado se comprueba siempre contra la URL.
          ...(IP_LITERAL.test(url.host) ? {} : { servername: name }),
          checkServerIdentity: (_host, certificate) => checkServerIdentity(name, certificate),
        });
        secure.on('error', (error: NodeJS.ErrnoException) => {
          const tlsFailure = !handshakeDone || /^ERR_(SSL|TLS)_|^ERR_SSL/.test(error.code ?? '');
          finish({ status: 0, error: tlsFailure ? TLS_FAILED : CONNECTION_FAILED });
        });
        secure.once('secureConnect', () => {
          handshakeDone = true;
          exchange(secure as TLSSocket);
        });
      });
    });
  }
}
