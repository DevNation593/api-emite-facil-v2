import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * Receptor de avisos simulado, como support/WebhookReceiverStub.java: un servidor HTTP local. Cada prueba usa una
 * ruta propia (`/hook/<nombre>`); sin guion, responde 200 a todo.
 */

/** Una respuesta del guion: el estado, tras `delayMs`; con `hang`, no responde nunca. */
export interface StubReply {
  status: number;
  delayMs?: number;
  hang?: boolean;
}

/** Lo que llegó en una petición; los nombres de las cabeceras, en minúsculas (con su primer valor). */
export interface ReceivedWebhook {
  name: string;
  method: string;
  target: string;
  headers: Record<string, string>;
  body: Buffer;
}

export const reply = {
  status: (status: number): StubReply => ({ status }),
  delayed: (delayMs: number, status: number): StubReply => ({ status, delayMs }),
  hang: (): StubReply => ({ status: 0, hang: true }),
};

export class WebhookReceiverStub {
  private readonly scripts = new Map<string, StubReply[]>();
  private readonly captured: ReceivedWebhook[] = [];
  private readonly hanging = new Set<ServerResponse>();

  private constructor(private readonly server: Server) {}

  static async start(): Promise<WebhookReceiverStub> {
    const server = createServer();
    const stub = new WebhookReceiverStub(server);
    server.on('request', (request, response) => void stub.handle(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return stub;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** Dirección del receptor con ese nombre, con una ficha en la consulta como suele llevar. */
  url(name: string): string {
    return `http://127.0.0.1:${this.port}/hook/${name}?ficha=ficha-${name}`;
  }

  /** Cada petición consume la siguiente respuesta; la última se repite. */
  on(name: string, ...replies: StubReply[]): void {
    this.scripts.set(name, [...replies]);
  }

  received(name: string): ReceivedWebhook[] {
    return this.captured.filter((request) => request.name === name);
  }

  /** Todas las peticiones, en el orden en que llegaron. */
  async requests(): Promise<ReceivedWebhook[]> {
    return [...this.captured];
  }

  async close(): Promise<void> {
    for (const response of this.hanging) response.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const target = request.url ?? '';
    const path = target.split('?')[0] ?? '';
    if (!path.startsWith('/hook/')) {
      response.writeHead(404).end();
      return;
    }
    const name = path.slice('/hook/'.length);
    const headers: Record<string, string> = {};
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      const key = (request.rawHeaders[i] as string).toLowerCase();
      headers[key] ??= request.rawHeaders[i + 1] as string;
    }
    this.captured.push({ name, method: request.method ?? '', target, headers, body: Buffer.concat(chunks) });
    const script = this.scripts.get(name) ?? [];
    const next = (script.length > 1 ? script.shift() : script[0]) ?? reply.status(200);
    if (next.hang === true) {
      this.hanging.add(response);
      return;
    }
    if (next.delayMs !== undefined && next.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, next.delayMs));
    }
    response.writeHead(next.status).end();
  }
}
