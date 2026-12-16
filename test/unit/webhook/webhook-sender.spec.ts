import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { delivered, requestHead, type SendResult, WebhookSender } from '../../../src/webhook/webhook-sender.js';
import { type ParsedWebhookUrl, WebhookUrlPolicy } from '../../../src/webhook/webhook-url-policy.js';
import { localhostTls } from '../../support/test-certificates.js';

// Envío de un aviso por HTTP.
const LOCAL = '127.0.0.1';
const HEADERS: ReadonlyArray<[string, string]> = [
  ['content-type', 'application/json'],
  ['webhook-id', 'evento-1'],
  ['webhook-timestamp', '1790000000'],
  ['webhook-signature', 'v1,firma'],
];
const BODY = Buffer.from('{"eventType":"document.authorized","nota":"año"}', 'utf8');
const policy = new WebhookUrlPolicy(true, true);
const url = (text: string): ParsedWebhookUrl => policy.parse(text);

const sender = new WebhookSender(2_000, 3_000);
/** Lo que cierra cada prueba al acabar, en orden inverso: primero las conexiones, luego los servidores. */
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Lo que el servidor vio de una petición. */
interface Seen {
  method: string;
  target: string;
  host: string | undefined;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, LOCAL, resolve));
  cleanups.push(async () => {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return (server.address() as AddressInfo).port;
}

async function httpServer(seen: Seen[], reply: (response: ServerResponse) => void): Promise<number> {
  const server = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    seen.push({
      method: request.method ?? '',
      target: request.url ?? '',
      host: request.headers.host,
      headers: request.headers,
      body: Buffer.concat(chunks),
    });
    reply(response);
  });
  return listen(server);
}

const status =
  (code: number) =>
  (response: ServerResponse): void => {
    response.writeHead(code).end();
  };

/** Un servidor que acepta la conexión y hace con ella lo que diga la prueba. */
async function rawServer(behaviour: (socket: Socket) => void): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('error', () => undefined);
    behaviour(socket);
  });
  const port = await listen(server);
  cleanups.push(async () => sockets.forEach((socket) => socket.destroy()));
  return { port, connections: () => connections };
}

async function timed(promise: Promise<SendResult>): Promise<{ result: SendResult; ms: number }> {
  const start = performance.now();
  const result = await promise;
  return { result, ms: performance.now() - start };
}

it('postsTheBodyAndHeadersAsGiven', async () => {
  const seen: Seen[] = [];
  const port = await httpServer(seen, status(204));

  const result = await sender.send(url(`http://127.0.0.1:${port}/avisos/erp?ficha=abc%20d`), LOCAL, HEADERS, BODY);

  expect(delivered(result)).toBe(true);
  expect(result).toEqual({ status: 204, error: null });
  expect(seen).toHaveLength(1);
  const request = seen[0] as Seen;
  expect(request.method).toBe('POST');
  expect(request.target).toBe('/avisos/erp?ficha=abc%20d');
  expect(request.host).toBe(`127.0.0.1:${port}`);
  expect(request.body.equals(BODY)).toBe(true);
  expect(request.headers['webhook-id']).toBe('evento-1');
  expect(request.headers['webhook-timestamp']).toBe('1790000000');
  expect(request.headers['webhook-signature']).toBe('v1,firma');
  expect(request.headers['content-type']).toBe('application/json');
  expect(request.headers['content-length']).toBe(String(BODY.length));
});

it('la petición sale byte a byte como se espera', async () => {
  let written = Buffer.alloc(0);
  const { port } = await rawServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      written = Buffer.concat([written, chunk]);
      if (written.length >= expectedLength) socket.end('HTTP/1.1 204 No Content\r\n\r\n');
    });
  });
  const head =
    'POST /avisos/erp?ficha=abc%20d HTTP/1.1\r\n' +
    `Host: receptor.example:${port}\r\n` +
    'User-Agent: einvoice-webhooks/1\r\n' +
    'Accept: */*\r\n' +
    'Connection: close\r\n' +
    `Content-Length: ${BODY.length}\r\n` +
    'content-type: application/json\r\n' +
    'webhook-id: evento-1\r\n' +
    'webhook-timestamp: 1790000000\r\n' +
    'webhook-signature: v1,firma\r\n' +
    '\r\n';
  const expected = Buffer.concat([Buffer.from(head, 'ascii'), BODY]);
  const expectedLength = expected.length;

  const result = await sender.send(
    url(`http://receptor.example:${port}/avisos/erp?ficha=abc%20d`),
    LOCAL,
    HEADERS,
    BODY,
  );

  expect(result).toEqual({ status: 204, error: null });
  expect(written.toString('latin1')).toBe(expected.toString('latin1'));
});

it.each([
  ['http://receptor.example/x', 80, 'POST /x HTTP/1.1\r\nHost: receptor.example\r\n'],
  ['http://receptor.example:80/x', 80, 'POST /x HTTP/1.1\r\nHost: receptor.example\r\n'],
  ['https://receptor.example:443/x?', 443, 'POST /x? HTTP/1.1\r\nHost: receptor.example\r\n'],
  ['https://receptor.example:80/x', 80, 'POST /x HTTP/1.1\r\nHost: receptor.example:80\r\n'],
  ['HTTPS://Receptor.Example:8443?a=1', 8443, 'POST /?a=1 HTTP/1.1\r\nHost: Receptor.Example:8443\r\n'],
  ['https://[2606:4700::1111]/aviso', 443, 'POST /aviso HTTP/1.1\r\nHost: [2606:4700::1111]\r\n'],
])('la cabecera de %s empieza como se espera', (text, port, start) => {
  expect(requestHead(url(text), port, [], 0).startsWith(start)).toBe(true);
});

it('anAddressWithoutPathAsksForTheRoot', async () => {
  const seen: Seen[] = [];
  const port = await httpServer(seen, status(200));

  expect(delivered(await sender.send(url(`http://127.0.0.1:${port}`), LOCAL, HEADERS, BODY))).toBe(true);
  expect(seen[0]?.target).toBe('/');
});

it('onlyA2xxAnswerCountsAsDelivered', async () => {
  for (const code of [200, 201, 202, 204]) {
    const port = await httpServer([], status(code));
    expect(delivered(await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY)), `${code}`).toBe(true);
  }
  for (const code of [301, 400, 401, 404, 410, 429, 500, 503]) {
    const port = await httpServer([], status(code));
    const result = await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY);
    expect(delivered(result), `${code}`).toBe(false);
    expect(result.status).toBe(code);
  }
});

it('aRedirectionIsNotFollowed', async () => {
  const elsewhere: Seen[] = [];
  const inner = await httpServer(elsewhere, status(200));
  const port = await httpServer([], (response) => {
    response.writeHead(302, { Location: `http://127.0.0.1:${inner}/interno` }).end();
  });

  const result = await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY);

  expect(delivered(result)).toBe(false);
  expect(result.status).toBe(302);
  expect(elsewhere).toHaveLength(0);
});

it('connectsToTheAddressItIsGivenWhateverTheNameSays', async () => {
  const seen: Seen[] = [];
  const port = await httpServer(seen, status(200));

  // El nombre no existe: si se volviera a resolver, no llegaría.
  const result = await sender.send(url(`http://receptor.no-existe.invalid:${port}/x`), LOCAL, HEADERS, BODY);

  expect(delivered(result)).toBe(true);
  expect(seen[0]?.host).toBe(`receptor.no-existe.invalid:${port}`);
});

it('aReceiverThatNeverAnswersIsGivenUpOnInTime', async () => {
  const { port } = await rawServer(() => {
    // Acepta y calla.
  });
  const impatient = new WebhookSender(1_000, 600);

  const { result, ms } = await timed(impatient.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY));

  expect(ms).toBeLessThan(600 + 250);
  expect(result).toEqual({ status: 0, error: 'El receptor no respondió a tiempo' });
});

it('aReceiverThatDripsItsAnswerDoesNotStretchTheDeadline', async () => {
  const { port } = await rawServer((socket) => {
    const letters = [...Buffer.from('HTTP/1.1 200 OK tarde\r\n\r\n', 'ascii')];
    const timer = setInterval(() => {
      const letter = letters.shift();
      if (letter === undefined || socket.destroyed) {
        clearInterval(timer);
        return;
      }
      socket.write(Buffer.of(letter));
    }, 200);
    socket.on('close', () => clearInterval(timer));
  });
  const impatient = new WebhookSender(1_000, 800);

  const { result, ms } = await timed(impatient.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY));

  expect(ms).toBeLessThan(800 + 250);
  expect(result).toEqual({ status: 0, error: 'El receptor no respondió a tiempo' });
});

it('un receptor que manda un byte por segundo termina en el plazo total', async () => {
  const { port } = await rawServer((socket) => {
    const timer = setInterval(() => socket.destroyed || socket.write('H'), 1_000);
    socket.on('close', () => clearInterval(timer));
  });
  const impatient = new WebhookSender(1_000, 1_500);

  const { result, ms } = await timed(impatient.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY));

  expect(ms).toBeLessThan(1_500 + 250);
  expect(result.error).toBe('El receptor no respondió a tiempo');
});

it('anEndlessAnswerIsNotRead', async () => {
  const flood = (head: string) => (socket: Socket) => {
    socket.write(head);
    const chunk = Buffer.alloc(8192, 'x');
    const pump = (): void => {
      while (!socket.destroyed && socket.write(chunk));
      if (!socket.destroyed) socket.once('drain', pump);
    };
    pump();
  };
  const endlessLine = await rawServer(flood(''));
  const endlessBody = await rawServer(flood('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n'));

  const noStatus = await timed(sender.send(url(`http://127.0.0.1:${endlessLine.port}/x`), LOCAL, HEADERS, BODY));
  const withStatus = await sender.send(url(`http://127.0.0.1:${endlessBody.port}/x`), LOCAL, HEADERS, BODY);

  // Sin línea de estado no hay respuesta; con ella basta, y el resto no interesa.
  expect(noStatus.result).toEqual({ status: 0, error: 'El receptor respondió algo que no es HTTP' });
  // Se dejó de leer por el tope, no porque se agotara el plazo.
  expect(noStatus.ms).toBeLessThan(1_000);
  expect(delivered(withStatus)).toBe(true);
});

it('una línea de estado de 10 000 bytes sin salto se corta en 512', async () => {
  const { port: valid } = await rawServer((socket) => {
    socket.write(`HTTP/1.1 200 ${'x'.repeat(10_000)}`);
  });
  const { port: garbage } = await rawServer((socket) => {
    socket.write(`HTTP/1.1 2000${'x'.repeat(10_000)}`);
  });

  // Se leen 512 caracteres y se compara lo leído: si empieza como una línea de estado, vale; el resto no se lee.
  const startedValid = await timed(sender.send(url(`http://127.0.0.1:${valid}/x`), LOCAL, HEADERS, BODY));
  const notHttp = await timed(sender.send(url(`http://127.0.0.1:${garbage}/x`), LOCAL, HEADERS, BODY));

  expect(startedValid.result).toEqual({ status: 200, error: null });
  expect(notHttp.result).toEqual({ status: 0, error: 'El receptor respondió algo que no es HTTP' });
  expect(Math.max(startedValid.ms, notHttp.ms)).toBeLessThan(1_000);
});

it('una línea de estado de 512 caracteres justos con su salto vale', async () => {
  const { port } = await rawServer((socket) => {
    const line = `HTTP/1.1 200 ${'x'.repeat(512 - 13)}`;
    socket.end(`${line}\r\n\r\n`);
  });

  expect(await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY)).toEqual({
    status: 200,
    error: null,
  });
});

it.each([
  ['HTTP/1.1 200 OK', 200],
  ['HTTP/1.0 204', 204],
  ['HTTP/1.1 599 x', 599],
  ['HTTP/2 200 OK', 0],
  ['HTTP/1.1 600 x', 0],
  ['HTTP/1.1 099 x', 0],
  ['HTTP/1.1 20 OK', 0],
  ['HTTP/1.1 200OK', 0],
  ['http/1.1 200 OK', 0],
  ['HTTP/1.1 200 \u0085', 0],
])('la línea %j da %i', async (line, code) => {
  const { port } = await rawServer((socket) => {
    socket.end(Buffer.from(`${line}\r\n\r\n`, 'latin1'));
  });
  const result = await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY);
  expect(result.status).toBe(code);
});

it('una respuesta informativa se descarta y cuenta la definitiva', async () => {
  // Las dos respuestas en una misma escritura, y también en escrituras separadas.
  const { port: together } = await rawServer((socket) => {
    socket.end('HTTP/1.1 103 Early Hints\r\nLink: </estilo.css>; rel=preload\r\n\r\nHTTP/1.1 200 OK\r\n\r\n');
  });
  const { port: apart } = await rawServer((socket) => {
    socket.write('HTTP/1.1 100 Continue\r\n\r\n');
    setTimeout(() => socket.write('HTTP/1.1 102 Processing\r\nX: 1\r\n\r\n'), 50);
    setTimeout(() => socket.end('HTTP/1.1 500 Error\r\n\r\n'), 100);
  });

  expect(await sender.send(url(`http://127.0.0.1:${together}/x`), LOCAL, HEADERS, BODY)).toEqual({
    status: 200,
    error: null,
  });
  expect(await sender.send(url(`http://127.0.0.1:${apart}/x`), LOCAL, HEADERS, BODY)).toEqual({
    status: 500,
    error: null,
  });
});

it('sin respuesta definitiva tras una informativa no hay respuesta', async () => {
  const { port: onlyInformational } = await rawServer((socket) => {
    socket.end('HTTP/1.1 103 Early Hints\r\n\r\n');
  });
  const { port: cutHeaders } = await rawServer((socket) => {
    socket.end('HTTP/1.1 103 Early Hints\r\nLink: </a>');
  });

  for (const port of [onlyInformational, cutHeaders]) {
    const { result, ms } = await timed(sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY));
    expect(result).toEqual({ status: 0, error: 'El receptor respondió algo que no es HTTP' });
    expect(ms).toBeLessThan(1_000);
  }
});

it('las respuestas informativas sin fin se dejan de leer en el tope', async () => {
  const { port } = await rawServer((socket) => {
    const pump = (): void => {
      while (!socket.destroyed && socket.write('HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n'));
      if (!socket.destroyed) socket.once('drain', pump);
    };
    pump();
  });

  const { result, ms } = await timed(sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY));

  expect(result).toEqual({ status: 0, error: 'El receptor respondió algo que no es HTTP' });
  expect(ms).toBeLessThan(1_000);
});

it('un 101 no es informativo: es la respuesta y no se entrega', async () => {
  const { port } = await rawServer((socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\nHTTP/1.1 200 OK\r\n\r\n');
  });
  const result = await sender.send(url(`http://127.0.0.1:${port}/x`), LOCAL, HEADERS, BODY);
  expect(result).toEqual({ status: 101, error: null });
  expect(delivered(result)).toBe(false);
});

it('aDroppedConnectionOrAClosedPortIsReportedNotThrown', async () => {
  const dropping = await rawServer((socket) => socket.destroy());
  const free = createNetServer();
  await new Promise<void>((resolve) => free.listen(0, LOCAL, resolve));
  const closed = (free.address() as AddressInfo).port;
  await new Promise((resolve) => free.close(resolve));

  const dropped = await sender.send(url(`http://127.0.0.1:${dropping.port}/x`), LOCAL, HEADERS, BODY);
  const refused = await sender.send(url(`http://127.0.0.1:${closed}/x`), LOCAL, HEADERS, BODY);

  expect(delivered(dropped)).toBe(false);
  expect(dropped.error).toMatch(/\S/);
  expect(refused).toEqual({ status: 0, error: 'No se pudo conectar con el receptor' });
});

it('overTlsTheCertificateMustBeTrustedAndMatchTheName', async () => {
  const { key, cert } = localhostTls();
  const seen: Seen[] = [];
  const server = createHttpsServer({ key, cert }, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    seen.push({
      method: request.method ?? '',
      target: request.url ?? '',
      host: request.headers.host,
      headers: {},
      body: Buffer.concat(chunks),
    });
    response.writeHead(200).end();
  });
  const port = await listen(server);
  const trusting = new WebhookSender(2_000, 5_000, { ca: cert });

  // Certificado que nadie avala: con la confianza por defecto no se entrega.
  const untrusted = await sender.send(url(`https://localhost:${port}/x`), LOCAL, HEADERS, BODY);
  // Avalado, pero para otro nombre.
  const otherName = await trusting.send(url(`https://otro-nombre.test:${port}/x`), LOCAL, HEADERS, BODY);
  expect(seen).toHaveLength(0);
  const good = await trusting.send(url(`https://localhost:${port}/x`), LOCAL, HEADERS, BODY);

  const tlsError = 'No se pudo establecer una conexión segura con el receptor (certificado o TLS)';
  expect(untrusted).toEqual({ status: 0, error: tlsError });
  expect(otherName).toEqual({ status: 0, error: tlsError });
  expect(good).toEqual({ status: 200, error: null });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.body.equals(BODY)).toBe(true);
});

it('un receptor TLS que acepta y no saluda termina en el plazo total', async () => {
  const { port } = await rawServer(() => {
    // Acepta la conexión TCP y nunca contesta al saludo TLS.
  });
  const impatient = new WebhookSender(1_000, 600, { ca: localhostTls().cert });

  const { result, ms } = await timed(impatient.send(url(`https://localhost:${port}/x`), LOCAL, HEADERS, BODY));

  expect(ms).toBeLessThan(600 + 250);
  expect(result).toEqual({ status: 0, error: 'El receptor no respondió a tiempo' });
});
