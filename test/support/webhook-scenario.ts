import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import pg from 'pg';
import { DATABASE } from '../../src/database/database.module.js';
import type { DB } from '../../src/database/schema.js';
import { DocumentPipeline } from '../../src/orchestration/document-pipeline.js';
import { signWebhook, webhookKey } from '../../src/webhook/webhook-signer.js';
import { WebhookDeliveryService } from '../../src/webhook/webhook-delivery.service.js';
import { startStack, type StackHandle } from './containers.js';
import {
  bearer,
  billingScenario,
  invoiceJson,
  issueInvoice,
  uploadTestCertificate,
  type BillingScenario,
} from './scenario.js';
import { SriStub, sriTestEnv } from './sri-stub.js';
import { startTestApp, type TestApp } from './test-app.js';
import { type ReceivedWebhook, WebhookReceiverStub } from './webhook-receiver-stub.js';

/** Como AbstractIntegrationTest de Java: avisos encendidos hacia un receptor local sin TLS. */
export const WEBHOOK_TEST_ENV = {
  EINVOICE_WEBHOOKS_ENABLED: 'true',
  EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP: 'true',
  EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES: 'true',
};

export const ALL_EVENTS = ['document.received', 'document.authorized', 'document.rejected', 'document.delivered'];

/** Una suscripción recién creada: su secreto solo se conoce aquí. */
export interface Subscribed {
  id: string;
  secret: string;
  name: string;
}

/** Una fila de webhook_deliveries tal como la lee pg. */
export type WebhookDeliveryRow = Record<string, unknown> & {
  id: string;
  status: string;
  attempt_count: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  retry_after: Date | null;
  subscription_id: string;
};

/** Contenedores, SRI simulado, receptor de avisos y la aplicación (AbstractWebhookIT de Java). */
export class WebhookHarness {
  private constructor(
    readonly stack: StackHandle,
    readonly sri: SriStub,
    readonly receiver: WebhookReceiverStub,
    readonly testApp: TestApp,
    readonly db: pg.Client,
  ) {}

  static async start(env: Record<string, string> = {}): Promise<WebhookHarness> {
    const stack = await startStack();
    const sri = await SriStub.start();
    const receiver = await WebhookReceiverStub.start();
    const testApp = await startTestApp(stack, { ...sriTestEnv(sri), ...WEBHOOK_TEST_ENV, ...env });
    const db = new pg.Client({ connectionString: stack.databaseUrl });
    await db.connect();
    return new WebhookHarness(stack, sri, receiver, testApp, db);
  }

  async stop(): Promise<void> {
    await this.db.end();
    await this.testApp.close();
    await this.receiver.close();
    await this.sri.close();
    await this.stack.stop();
  }

  get http(): TestApp['http'] {
    return this.testApp.http;
  }

  get kysely(): Kysely<DB> {
    return this.testApp.app.get(DATABASE);
  }

  get pipeline(): DocumentPipeline {
    return this.testApp.app.get(DocumentPipeline);
  }

  get webhooks(): WebhookDeliveryService {
    return this.testApp.app.get(WebhookDeliveryService);
  }

  /** Un emisor con certificado. */
  async scenario(): Promise<BillingScenario> {
    const s = await billingScenario(this.http, this.db);
    await uploadTestCertificate(this.http, s.owner, s.taxpayer);
    return s;
  }

  async subscribe(s: BillingScenario, ...eventTypes: string[]): Promise<Subscribed> {
    const name = `r-${randomUUID()}`;
    const res = await this.http
      .post('/api/v1/webhooks/subscriptions')
      .set('Authorization', bearer(s.owner))
      .send({ url: this.receiver.url(name), eventTypes });
    if (res.status !== 201) throw new Error(`Se esperaba 201 y llegó ${res.status}: ${res.text}`);
    return { id: res.body.id as string, secret: res.body.secret as string, name };
  }

  async state(document: string): Promise<string> {
    return (await this.db.query('SELECT state FROM fiscal_documents WHERE id = $1', [document])).rows[0]
      .state as string;
  }

  async key(document: string): Promise<string> {
    return (await this.db.query('SELECT access_key FROM fiscal_documents WHERE id = $1', [document])).rows[0]
      .access_key as string;
  }

  /** Emite una factura y la lleva hasta ese estado. */
  async invoiceIn(s: BillingScenario, state: string): Promise<string> {
    const document = await issueInvoice(this.http, s.owner, invoiceJson(s, '2', '23.00'));
    await this.advanceTo(s, document, state);
    return document;
  }

  async advanceTo(s: BillingScenario, document: string, state: string): Promise<void> {
    for (let step = 0; step < 10 && (await this.state(document)) !== state; step++) {
      await this.pipeline.advance(s.tenant, document);
    }
    const reached = await this.state(document);
    if (reached !== state) throw new Error(`El comprobante quedó en ${reached}, no en ${state}`);
  }

  /** Avisos anotados para el comprobante, del más antiguo al más reciente. */
  async notifications(document: string): Promise<WebhookDeliveryRow[]> {
    return (
      await this.db.query<WebhookDeliveryRow>(
        'SELECT * FROM webhook_deliveries WHERE document_id = $1 ORDER BY occurred_at, event_type',
        [document],
      )
    ).rows;
  }

  async notification(document: string, eventType: string): Promise<WebhookDeliveryRow> {
    const rows = (
      await this.db.query<WebhookDeliveryRow>(
        'SELECT * FROM webhook_deliveries WHERE document_id = $1 AND event_type = $2',
        [document, eventType],
      )
    ).rows;
    if (rows.length !== 1) throw new Error(`Se esperaba un aviso ${eventType} y hay ${rows.length}`);
    return rows[0]!;
  }

  async subscription(id: string): Promise<Record<string, unknown>> {
    return (await this.db.query('SELECT * FROM webhook_subscriptions WHERE id = $1', [id])).rows[0] as Record<
      string,
      unknown
    >;
  }

  /** Deja los avisos pendientes del comprobante listos para salir ya. */
  async makeDue(document: string): Promise<void> {
    await this.db.query(
      "UPDATE webhook_deliveries SET retry_after = NULL, next_attempt_at = now() WHERE document_id = $1 AND status = 'PENDING'",
      [document],
    );
  }
}

export function eventType(request: ReceivedWebhook): string {
  return json(request).eventType as string;
}

export function json(request: ReceivedWebhook): Record<string, unknown> & { document: Record<string, unknown> } {
  return JSON.parse(request.body.toString('utf8')) as Record<string, unknown> & { document: Record<string, unknown> };
}

/** Si alguna de las firmas del aviso es la de ese secreto. */
export function signedWith(request: ReceivedWebhook, secret: string): boolean {
  const expected = signWebhook(
    webhookKey(secret),
    request.headers['webhook-id']!,
    Number(request.headers['webhook-timestamp']),
    request.body,
  );
  return (request.headers['webhook-signature'] ?? '').split(' ').includes(expected);
}
