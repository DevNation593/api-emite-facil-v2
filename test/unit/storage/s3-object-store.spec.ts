import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { S3ObjectStore } from '../../../src/storage/s3-object-store.js';

// Un bucket que acepta la conexión y nunca responde no puede colgar a quien sube o lee: la subida ocurre con la
// transacción del comprobante abierta.
let server: Server;
const sockets: Socket[] = [];
beforeAll(async () => {
  server = createServer((socket) => {
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function silentBucket(): S3ObjectStore {
  const { port } = server.address() as AddressInfo;
  return new S3ObjectStore(
    {
      bucket: 'einvoice',
      endpoint: `http://127.0.0.1:${port}`,
      region: 'auto',
      accessKeyId: 'prueba',
      secretAccessKey: 'prueba',
      forcePathStyle: true,
    },
    { connectionTimeoutMs: 200, requestTimeoutMs: 300, maxAttempts: 1 },
  );
}

it('una subida a un bucket que no responde falla por tiempo en vez de quedarse esperando', async () => {
  const objects = silentBucket();
  try {
    const started = Date.now();
    await expect(objects.put('tenants/x', Buffer.from('x'))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    objects.destroy();
  }
}, 10_000);

it('una lectura de un bucket que no responde también falla por tiempo', async () => {
  const objects = silentBucket();
  try {
    await expect(objects.get('tenants/x')).rejects.toThrow();
  } finally {
    objects.destroy();
  }
}, 10_000);

it('una lectura cuyo cuerpo llega a cuentagotas también falla por tiempo', async () => {
  // Las cabeceras llegan enseguida y el cuerpo, un byte cada 100 ms: el tiempo límite del SDK ya no cuenta.
  const timers: NodeJS.Timeout[] = [];
  const trickle: HttpServer = createHttpServer((_request, response) => {
    response.writeHead(200, { 'Content-Length': '1000', 'Content-Type': 'application/octet-stream' });
    timers.push(setInterval(() => response.write('x'), 100));
  });
  await new Promise<void>((resolve) => trickle.listen(0, '127.0.0.1', resolve));
  const { port } = trickle.address() as AddressInfo;
  const objects = new S3ObjectStore(
    {
      bucket: 'einvoice',
      endpoint: `http://127.0.0.1:${port}`,
      region: 'auto',
      accessKeyId: 'prueba',
      secretAccessKey: 'prueba',
      forcePathStyle: true,
    },
    { connectionTimeoutMs: 200, requestTimeoutMs: 500, maxAttempts: 1 },
  );
  try {
    const started = Date.now();
    await expect(objects.get('tenants/x')).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    objects.destroy();
    for (const timer of timers) clearInterval(timer);
    trickle.closeAllConnections();
    await new Promise<void>((resolve) => trickle.close(() => resolve()));
  }
}, 15_000);
