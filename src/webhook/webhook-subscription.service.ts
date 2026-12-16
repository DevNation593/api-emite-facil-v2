import { randomUUID } from 'node:crypto';
import { type Kysely, sql, type Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import type { ErrorCode } from '../common/error-codes.js';
import { offsetDateTimeJsonUtc } from '../common/java-time.js';
import { strip } from '../common/java-text.js';
import { type PageResponse, pageRequest } from '../common/pagination.js';
import type { AesGcmSecretCipher } from '../certificate/secret-cipher.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';
import type { WebhookConfig } from './webhook-config.js';
import { newWebhookSecret } from './webhook-signer.js';
import { WebhookUrlException, type WebhookUrlPolicy } from './webhook-url-policy.js';

/*
 * Suscripciones de una empresa a los avisos de sus comprobantes, como webhook/WebhookSubscriptionService.java. El
 * secreto con que se firman lo genera la aplicación, se entrega una vez y se guarda cifrado; ni él ni la dirección
 * (que suele llevar una ficha) salen de aquí hacia registros o auditoría.
 */

export const WEBHOOK_EVENT_TYPES = [
  'document.received',
  'document.authorized',
  'document.rejected',
  'document.delivered',
] as const;

export const DISABLED_MANUALLY = 'MANUAL';
export const DISABLED_BY_FAILURES = 'TOO_MANY_FAILURES';

/** El aviso de prueba: no anuncia ningún comprobante y nadie se suscribe a él. */
export const TEST_EVENT = 'webhook.test';

export interface Subscription {
  id: string;
  url: string;
  eventTypes: string[];
  description: string | null;
  status: string;
  disabledReason: string | null;
  consecutiveFailures: number;
  createdAt: string;
  previousSecretExpiresAt: string | null;
}

/** La suscripción recién creada, con su secreto: es la única vez que se entrega. */
export interface Created {
  id: string;
  url: string;
  eventTypes: string[];
  description: string | null;
  status: string;
  createdAt: string;
  secret: string;
}

export interface RotatedSecret {
  secret: string;
  previousSecretExpiresAt: string;
}

/** Un aviso del historial de una suscripción. El cuerpo de la respuesta del receptor no se guarda. */
export interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  documentId: string | null;
  status: string;
  attemptCount: number;
  lastStatus: number | null;
  lastError: string | null;
  occurredAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
}

/** Contexto con que se cifra el secreto: uno guardado para una suscripción no vale para otra. */
export function webhookSecretContext(tenantId: string, subscriptionId: string): Buffer {
  return Buffer.from(`webhook|${tenantId}|${subscriptionId}`, 'utf8');
}

const utc = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`);
const optionalTime = (value: string | null) => (value === null ? null : offsetDateTimeJsonUtc(value));

interface SubscriptionRow {
  id: string;
  url: string;
  event_types: string;
  description: string | null;
  status: string;
  disabled_reason: string | null;
  consecutive_failures: number;
  created: string;
  previous_secret_expires: string | null;
}

const COLUMNS = sql`id, url, array_to_string(event_types, ',') AS event_types, description, status, disabled_reason,
  consecutive_failures, ${utc('created_at')} AS created,
  CASE WHEN previous_secret_expires_at > now() THEN ${utc('previous_secret_expires_at')} END AS previous_secret_expires`;

function subscriptionOf(row: SubscriptionRow): Subscription {
  return {
    id: row.id,
    url: row.url,
    eventTypes: row.event_types.split(','),
    description: row.description,
    status: row.status,
    disabledReason: row.disabled_reason,
    consecutiveFailures: row.consecutive_failures,
    createdAt: offsetDateTimeJsonUtc(row.created),
    previousSecretExpiresAt: optionalTime(row.previous_secret_expires),
  };
}

interface DeliverySqlRow {
  id: string;
  event_id: string;
  event_type: string;
  document_id: string | null;
  status: string;
  attempt_count: number;
  last_status: number | null;
  last_error: string | null;
  occurred: string;
  sent: string | null;
  next_attempt: string | null;
}

const DELIVERY_COLUMNS = sql`id, event_id, event_type, document_id, status, attempt_count, last_status, last_error,
  ${utc('occurred_at')} AS occurred, ${utc('sent_at')} AS sent, ${utc('next_attempt_at')} AS next_attempt`;

function deliveryOf(row: DeliverySqlRow): Delivery {
  return {
    id: row.id,
    eventId: row.event_id,
    eventType: row.event_type,
    documentId: row.document_id,
    status: row.status,
    attemptCount: row.attempt_count,
    lastStatus: row.last_status,
    lastError: row.last_error,
    occurredAt: offsetDateTimeJsonUtc(row.occurred),
    sentAt: optionalTime(row.sent),
    nextAttemptAt: optionalTime(row.next_attempt),
  };
}

const conflict = (code: ErrorCode, detail: string) => new ApiException(409, code, detail);

export class WebhookSubscriptionService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly audit: AuditLog,
    private readonly cipher: AesGcmSecretCipher,
    private readonly urls: WebhookUrlPolicy,
    private readonly config: WebhookConfig,
  ) {}

  /**
   * Resolver el nombre de la dirección puede tardar lo que su servidor de nombres quiera, así que se hace antes de
   * abrir la transacción: no retiene ni una conexión ni un bloqueo.
   */
  async create(
    access: TenantAccess,
    url: string,
    eventTypes: readonly string[],
    description: string | null | undefined,
  ): Promise<Created> {
    access.requireWrite();
    this.requireEnabled();
    const address = await this.allowed(url);
    const types = joined(eventTypes);
    return this.db.transaction().execute(async (trx) => {
      // Serializa las altas de la empresa para que el tope se decida de una en una, sin detener a quien mientras
      // tanto emite o registra algo de ella.
      await sql`SELECT id FROM tenants WHERE id = ${access.tenantId} FOR NO KEY UPDATE`.execute(trx);
      const existing = await sql<{ n: string }>`
        SELECT count(*) AS n FROM webhook_subscriptions WHERE tenant_id = ${access.tenantId}`.execute(trx);
      if (Number(existing.rows[0]?.n ?? 0) >= this.config.maxSubscriptions) {
        throw conflict('WEBHOOK_LIMIT_REACHED', 'La empresa ya tiene el máximo de suscripciones; borre alguna');
      }
      const id = randomUUID();
      const secret = newWebhookSecret();
      const inserted = await sql<SubscriptionRow>`
        INSERT INTO webhook_subscriptions (id, tenant_id, url, event_types, description, secret, created_by)
        VALUES (${id}, ${access.tenantId}, ${address}, string_to_array(${types}, ','), ${blankToNull(description)},
                ${this.encrypt(access.tenantId, id, secret)}, ${access.userId})
        RETURNING ${COLUMNS}`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_CREATED', 'WEBHOOK', id, { eventTypes: types });
      const view = subscriptionOf(inserted.rows[0] as SubscriptionRow);
      return {
        id: view.id,
        url: view.url,
        eventTypes: view.eventTypes,
        description: view.description,
        status: view.status,
        createdAt: view.createdAt,
        secret,
      };
    });
  }

  async list(access: TenantAccess): Promise<Subscription[]> {
    access.requireWrite();
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        const result = await sql<SubscriptionRow>`
          SELECT ${COLUMNS} FROM webhook_subscriptions WHERE tenant_id = ${access.tenantId} ORDER BY created_at, id`.execute(
          trx,
        );
        return result.rows.map(subscriptionOf);
      });
  }

  async update(
    access: TenantAccess,
    id: string,
    url: string,
    eventTypes: readonly string[],
    description: string | null | undefined,
    enabled: boolean,
  ): Promise<Subscription> {
    access.requireWrite();
    const found = await sql<{ url: string; status: string }>`
      SELECT url, status FROM webhook_subscriptions WHERE id = ${id} AND tenant_id = ${access.tenantId}`.execute(
      this.db,
    );
    const current = found.rows[0];
    if (current === undefined) throw ApiException.notFound();
    const turningOn = enabled && current.status !== 'ACTIVE';
    if (turningOn) this.requireEnabled();
    // Apagar una dirección que dejó de existir no puede depender de que exista: solo se comprueba la que cambia o la
    // que se vuelve a encender. Y, como al crear, fuera de la transacción.
    if (turningOn || url !== current.url) await this.allowed(url);
    const types = joined(eventTypes);
    return this.db.transaction().execute(async (trx) => {
      await this.lockedStatus(trx, access, id);
      // Volver a encenderla es empezar de nuevo: la cuenta de fallos vuelve a cero.
      const changed = await sql<SubscriptionRow>`
        UPDATE webhook_subscriptions
           SET url = ${url}, event_types = string_to_array(${types}, ','), description = ${blankToNull(description)},
               status = CASE WHEN ${enabled} THEN 'ACTIVE' ELSE 'DISABLED' END,
               disabled_reason = CASE WHEN ${enabled} THEN NULL
                                      WHEN status = 'DISABLED' THEN disabled_reason ELSE ${DISABLED_MANUALLY} END,
               consecutive_failures = CASE WHEN ${enabled} AND status = 'DISABLED' THEN 0 ELSE consecutive_failures END,
               failing_since = CASE WHEN ${enabled} AND status = 'DISABLED' THEN NULL ELSE failing_since END
         WHERE id = ${id} AND tenant_id = ${access.tenantId}
        RETURNING ${COLUMNS}`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_UPDATED', 'WEBHOOK', id, { eventTypes: types, enabled });
      return subscriptionOf(changed.rows[0] as SubscriptionRow);
    });
  }

  async delete(access: TenantAccess, id: string): Promise<void> {
    access.requireWrite();
    await this.db.transaction().execute(async (trx) => {
      await this.lockedStatus(trx, access, id);
      // Con ella se va su historial de avisos; queda el evento de auditoría.
      await sql`DELETE FROM webhook_subscriptions WHERE id = ${id} AND tenant_id = ${access.tenantId}`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_DELETED', 'WEBHOOK', id, {});
    });
  }

  /** Cambia el secreto. El anterior sigue firmando un tiempo para que el receptor pueda cambiarlo sin perder avisos. */
  async rotate(access: TenantAccess, id: string): Promise<RotatedSecret> {
    access.requireWrite();
    return this.db.transaction().execute(async (trx) => {
      await this.lockedStatus(trx, access, id);
      const secret = newWebhookSecret();
      const overlapSeconds = Math.floor(this.config.secretOverlapMs / 1000);
      const result = await sql<{ expires: string }>`
        UPDATE webhook_subscriptions
           SET previous_secret = secret, secret = ${this.encrypt(access.tenantId, id, secret)},
               previous_secret_expires_at = now() + make_interval(secs => CAST(${overlapSeconds} AS double precision))
         WHERE id = ${id} AND tenant_id = ${access.tenantId}
        RETURNING ${utc('previous_secret_expires_at')} AS expires`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_SECRET_ROTATED', 'WEBHOOK', id, {});
      return {
        secret,
        previousSecretExpiresAt: offsetDateTimeJsonUtc((result.rows[0] as { expires: string }).expires),
      };
    });
  }

  /** Avisos de la suscripción, los más recientes primero. */
  async deliveries(
    access: TenantAccess,
    subscriptionId: string,
    page: number,
    size: number,
  ): Promise<PageResponse<Delivery>> {
    access.requireWrite();
    const { offset } = pageRequest(page, size);
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        const counted = await sql<{ total: string }>`
          SELECT (SELECT count(*) FROM webhook_deliveries d WHERE d.subscription_id = s.id) AS total
            FROM webhook_subscriptions s WHERE s.id = ${subscriptionId} AND s.tenant_id = ${access.tenantId}`.execute(
          trx,
        );
        const row = counted.rows[0];
        if (row === undefined) throw ApiException.notFound();
        const items = await sql<DeliverySqlRow>`
          SELECT ${DELIVERY_COLUMNS}
            FROM webhook_deliveries WHERE subscription_id = ${subscriptionId} AND tenant_id = ${access.tenantId}
           ORDER BY occurred_at DESC, id LIMIT ${size} OFFSET ${offset}`.execute(trx);
        return { items: items.rows.map(deliveryOf), page, size, total: Number(row.total) };
      });
  }

  /**
   * Anota un aviso de prueba para la suscripción. Sale como los demás (firmado, por la cola de avisos) pero se intenta
   * una sola vez y no cuenta para apagar la suscripción. Mientras uno esté en camino no se admite otro: nadie puede
   * usar esto para lanzar peticiones en ráfaga contra una dirección.
   */
  async requestTest(access: TenantAccess, subscriptionId: string): Promise<Delivery> {
    access.requireWrite();
    return this.db.transaction().execute(async (trx) => {
      // La fila bloqueada serializa las peticiones de prueba de la suscripción.
      const status = await this.lockedStatus(trx, access, subscriptionId);
      this.requireEnabled();
      if (status !== 'ACTIVE') {
        throw conflict('WEBHOOK_SUBSCRIPTION_DISABLED', 'La suscripción está desactivada; actívela antes de probarla');
      }
      const pending = await sql<{ pending: boolean }>`
        SELECT EXISTS (SELECT 1 FROM webhook_deliveries
         WHERE subscription_id = ${subscriptionId} AND event_type = ${TEST_EVENT}
           AND status IN ('PENDING', 'SENDING')) AS pending`.execute(trx);
      if (pending.rows[0]?.pending === true) {
        throw conflict(
          'WEBHOOK_TEST_PENDING',
          'Ya hay un aviso de prueba en camino a esta dirección; espere a que termine',
        );
      }
      // Como los demás avisos, sale cuando el planificador lo devuelve a la cola, en un instante.
      const inserted = await sql<DeliverySqlRow>`
        INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id, event_type, next_attempt_at)
        VALUES (${access.tenantId}, ${subscriptionId}, ${randomUUID()}, ${TEST_EVENT}, now())
        RETURNING ${DELIVERY_COLUMNS}`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_TEST_REQUESTED', 'WEBHOOK', subscriptionId, {});
      return deliveryOf(inserted.rows[0] as DeliverySqlRow);
    });
  }

  /** Vuelve a poner en marcha un aviso que agotó sus intentos. Sale con el identificador de siempre. */
  async retry(access: TenantAccess, deliveryId: string): Promise<void> {
    access.requireWrite();
    await this.db.transaction().execute(async (trx) => {
      // El aviso de otra empresa se trata igual que uno inexistente.
      const found = await sql<{ status: string; event_type: string; subscription_status: string }>`
        SELECT d.status, d.event_type, s.status AS subscription_status
          FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id = d.subscription_id
         WHERE d.id = ${deliveryId} AND d.tenant_id = ${access.tenantId} FOR UPDATE OF d`.execute(trx);
      const target = found.rows[0];
      if (target === undefined) throw ApiException.notFound();
      this.requireEnabled();
      if (target.event_type === TEST_EVENT) {
        throw conflict('WEBHOOK_DELIVERY_NOT_RETRYABLE', 'Un aviso de prueba no se reintenta: envíe otro');
      }
      if (target.status !== 'FAILED') {
        throw conflict(
          'WEBHOOK_DELIVERY_NOT_RETRYABLE',
          'Solo se reintenta un aviso que falló; este está pendiente o ya se entregó',
        );
      }
      if (target.subscription_status !== 'ACTIVE') {
        throw conflict(
          'WEBHOOK_SUBSCRIPTION_DISABLED',
          'La suscripción está desactivada; actívela antes de reintentar sus avisos',
        );
      }
      await sql`
        UPDATE webhook_deliveries
           SET status = 'PENDING', attempt_count = 0, retry_after = NULL, sending_since = NULL, next_attempt_at = now()
         WHERE id = ${deliveryId}`.execute(trx);
      await this.audit.recordFor(trx, access, 'WEBHOOK_DELIVERY_RETRIED', 'WEBHOOK_DELIVERY', deliveryId, {});
    });
  }

  private encrypt(tenantId: string, subscriptionId: string, secret: string): Buffer {
    return this.cipher.encrypt(Buffer.from(secret, 'utf8'), webhookSecretContext(tenantId, subscriptionId));
  }

  /** Estado de la suscripción, con su fila bloqueada. La de otra empresa se trata como inexistente. */
  private async lockedStatus(trx: Transaction<DB>, access: TenantAccess, id: string): Promise<string> {
    // NO KEY: no detiene a quien, mientras tanto, anota un aviso de esta suscripción.
    const result = await sql<{ status: string }>`
      SELECT status FROM webhook_subscriptions WHERE id = ${id} AND tenant_id = ${access.tenantId}
         FOR NO KEY UPDATE`.execute(trx);
    const row = result.rows[0];
    if (row === undefined) throw ApiException.notFound();
    return row.status;
  }

  private requireEnabled(): void {
    if (!this.config.enabled) {
      throw conflict('WEBHOOKS_DISABLED', 'Los avisos a otros sistemas no están habilitados en esta instalación');
    }
  }

  /** La dirección, si se admite y su servidor es público. */
  private async allowed(url: string): Promise<string> {
    try {
      await this.urls.vet(this.urls.parse(url));
      return url;
    } catch (error) {
      if (error instanceof WebhookUrlException) throw new ApiException(422, 'WEBHOOK_URL_NOT_ALLOWED', error.message);
      throw error;
    }
  }
}

function joined(eventTypes: readonly string[]): string {
  return [...new Set(eventTypes)].join(',');
}

function blankToNull(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const stripped = strip(text);
  return stripped === '' ? null : stripped;
}
