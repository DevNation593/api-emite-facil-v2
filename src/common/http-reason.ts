import { STATUS_CODES } from 'node:http';

/**
 * Frases de estado HTTP donde difieren de las de Node: el `title` del problema usa
 * estas, que son las que fija el contrato.
 */
const REASON_PHRASES: Record<number, string> = {
  413: 'Content Too Large',
  416: 'Requested range not satisfiable',
  418: "I'm a teapot",
  422: 'Unprocessable Content',
  505: 'HTTP Version not supported',
};

export function reasonPhrase(status: number): string {
  return REASON_PHRASES[status] ?? STATUS_CODES[status] ?? 'Error';
}
