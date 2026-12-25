import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { requireDisposableTarget } from '../../load/guard.js';
import { type SequenceCounter, sequenceProblems } from '../../load/sequences.js';
import { startSriServer } from '../../load/sri-server.js';
import { parseAuthorization, parseReception } from '../../../src/sri/sri-response-parser.js';

const API = 'http://127.0.0.1:18080';
const DATABASE = 'postgresql://carga:secreta@localhost:5432/einvoice_load';

describe('requireDisposableTarget', () => {
  it('acepta la pila local de carga', () => {
    expect(() => requireDisposableTarget(API, DATABASE)).not.toThrow();
  });

  it.each([
    ['una API remota', 'https://api.example.com', DATABASE],
    ['una base remota', API, 'postgresql://u:secreta@db.example.com:5432/einvoice_load'],
    ['la base de desarrollo', API, 'postgresql://u:secreta@localhost:5432/einvoice'],
  ])('rechaza %s sin mostrar la contraseña', (_case, api, database) => {
    let message = '';
    try {
      requireDisposableTarget(api, database);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('prueba de carga');
    expect(message).not.toContain('secreta');
  });
});

describe('sequenceProblems', () => {
  const good: SequenceCounter = { emissionPointId: 'p', documents: 5, distinct: 5, first: 1, last: 5, next: 6 };

  it('no dice nada de una numeración seguida ni de un contador sin usar', () => {
    const unused = { ...good, documents: 0, distinct: 0, first: 1, last: 0, next: 1 };
    expect(sequenceProblems([good, unused])).toEqual([]);
  });

  it.each([
    ['repetidos', { documents: 6 }],
    ['saltos', { documents: 4, distinct: 4 }],
    ['saltos', { documents: 4, distinct: 4, first: 2 }],
    ['el contador sigue', { next: 9 }],
  ])('detecta %s', (text, change) => {
    expect(sequenceProblems([{ ...good, ...change }]).join('\n')).toContain(text);
  });
});

describe('SRI simulado de carga', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = await startSriServer(0, 0);
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const post = (path: string, body: string) => fetch(url + path, { method: 'POST', body });

  it('responde lo que la aplicación entiende como recibido y autorizado', async () => {
    const key = '1'.repeat(49);
    const reception = await post('/recepcion', '<xml/>');
    expect(parseReception(Buffer.from(await reception.arrayBuffer())).outcome).toBe('RECEIVED');
    const consulted = `<claveAccesoComprobante>${key}</claveAccesoComprobante>`;
    const authorization = await post('/autorizacion', consulted);
    const result = parseAuthorization(Buffer.from(await authorization.arrayBuffer()));
    expect(result.outcome).toBe('AUTHORIZED');
    expect(JSON.stringify(result)).toContain(key);
  });

  it('responde 404 a una consulta sin clave de acceso', async () => {
    expect((await post('/autorizacion', '<xml/>')).status).toBe(404);
  });
});
