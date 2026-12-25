import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { authorized, received } from '../support/sri-soap-samples.js';
import { integerEnv } from './guard.js';

/*
 * SRI simulado para carga: recibe y autoriza todo tras una espera fija. No es SriStub porque ese guarda cada petición
 * para que la prueba la examine, y con miles de comprobantes agotaría la memoria.
 */

const CONSULTED_KEY = /<claveAccesoComprobante>\s*([0-9]{49})\s*<\/claveAccesoComprobante>/;

async function answer(request: IncomingMessage, response: ServerResponse, delayMs: number): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  let body: string | null = null;
  if (request.url === '/recepcion') {
    body = received();
  } else if (request.url === '/autorizacion') {
    const accessKey = CONSULTED_KEY.exec(Buffer.concat(chunks).toString('utf8'))?.[1];
    body = accessKey === undefined ? null : authorized(accessKey);
  }
  response.writeHead(body === null ? 404 : 200, { 'Content-Type': 'text/xml; charset=UTF-8' });
  response.end(body ?? '');
}

export async function startSriServer(port: number, delayMs: number): Promise<Server> {
  const server = createServer((request, response) => {
    // Un cliente que corta a medias no debe tumbar el simulador.
    answer(request, response, delayMs).catch(() => response.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startSriServer(integerEnv('LOAD_SRI_PORT'), integerEnv('LOAD_SRI_DELAY_MS'));
  console.log('SRI simulado en marcha');
}
