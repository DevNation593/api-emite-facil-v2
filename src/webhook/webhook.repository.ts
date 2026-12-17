import { type Kysely, sql } from 'kysely';
import type { DB } from '../database/schema.js';
import type { DocumentFacts } from './webhook-body.js';
import { DISABLED_BY_FAILURES } from './webhook-subscription.service.js';

/*
 * Avisos pendientes y enviados. Como en las entregas por correo, cada cambio de
 * estado es una sola sentencia: reservar un aviso para enviarlo es atómico, así que dos procesos nunca envían el
 * mismo a la vez.
 */

/** Aviso reservado para enviar ahora. El número de intento identifica esta reserva. */
export interface Claim {
  subscriptionId: string;
  eventId: string;
  eventType: string;
  documentState: string | null;
  /** En UTC sin fracción. */
  occurredAt: string;
  attemptCount: number;
}

/** A dónde va un aviso y con qué se firma. El secreto anterior solo viene mientras no ha caducado. */
export interface Target {
  url: string;
  status: string;
  secret: Buffer;
  previousSecret: Buffer | null;
}

/** Espacio de los candados consultivos de este módulo, para no chocar con otros: "WEBK" (0x5745424B). */
const TENANT_LOCK_SPACE = 0x5745424b;

const seconds = (ms: number) => ms / 1000;
const utcSeconds = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`);

export class WebhookRepository {
  /**
   * Avisos del comprobante que se pueden intentar ahora: pendientes cuya espera ya pasó, o con un envío que se quedó a
   * medias.
   */
  async pending(db: Kysely<DB>, tenantId: string, documentId: string, leaseMs: number): Promise<string[]> {
    const result = await sql<{ id: string }>`
      SELECT id FROM webhook_deliveries
      WHERE tenant_id = ${tenantId} AND document_id = ${documentId}
       AND ((status = 'PENDING' AND (retry_after IS NULL OR retry_after <= now()))
        OR (status = 'SENDING'
         AND sending_since < now() - make_interval(secs => CAST(${seconds(leaseMs)} AS double precision))))
      ORDER BY occurred_at, id`.execute(db);
    return result.rows.map((row) => row.id);
  }

  /** Avisos de prueba de la suscripción que se pueden intentar ahora, con el mismo criterio que `pending`. */
  async pendingTests(db: Kysely<DB>, tenantId: string, subscriptionId: string, leaseMs: number): Promise<string[]> {
    const result = await sql<{ id: string }>`
      SELECT id FROM webhook_deliveries
      WHERE tenant_id = ${tenantId} AND subscription_id = ${subscriptionId} AND document_id IS NULL
       AND ((status = 'PENDING' AND (retry_after IS NULL OR retry_after <= now()))
        OR (status = 'SENDING'
         AND sending_since < now() - make_interval(secs => CAST(${seconds(leaseMs)} AS double precision))))
      ORDER BY occurred_at, id`.execute(db);
    return result.rows.map((row) => row.id);
  }

  /**
   * Deja vencidos los avisos que no se llegaron a empezar: al encolarlos, el planificador los había aplazado a su red
   * de seguridad (minutos). No toca los que otro proceso haya reservado o reprogramado mientras tanto.
   */
  async makeDue(db: Kysely<DB>, deliveryIds: readonly string[], leaseMs: number): Promise<void> {
    await sql`
      UPDATE webhook_deliveries SET next_attempt_at = now()
      WHERE id = ANY(CAST(${deliveryIds} AS uuid[]))
       AND ((status = 'PENDING' AND (retry_after IS NULL OR retry_after <= now()))
        OR (status = 'SENDING'
         AND sending_since < now() - make_interval(secs => CAST(${seconds(leaseMs)} AS double precision))))`.execute(db);
  }

  /**
   * Reserva el aviso para enviarlo. null si otro proceso se adelantó, si aún no ha pasado la espera de su reintento o
   * si su empresa ya tiene `maxPerTenant` envíos en curso: entonces el aviso se reprograma a `busyDelayMs`, sin gastar
   * un intento, y quien lo iba a enviar queda libre para otra empresa. Queda programado al vencer el plazo de envío: si
   * este proceso muere antes de anotar el resultado, se retoma entonces.
   *
   * Las reservas de una misma empresa se hacen de una en una (candado de transacción por empresa) y la cuenta de envíos
   * en curso es una sentencia aparte, posterior al candado: así ve lo que otro proceso acaba de reservar. El envío, que
   * es lo lento, ocurre después, fuera de la transacción.
   */
  claim(
    db: Kysely<DB>,
    deliveryId: string,
    leaseMs: number,
    maxPerTenant: number,
    busyDelayMs: number,
  ): Promise<Claim | null> {
    const lease = seconds(leaseMs);
    return db.transaction().execute(async (trx) => {
      const tenant = (
        await sql<{ tenant_id: string }>`
        SELECT tenant_id FROM webhook_deliveries WHERE id = ${deliveryId}`.execute(trx)
      ).rows[0]?.tenant_id;
      if (tenant === undefined) return null;
      await sql`SELECT pg_advisory_xact_lock(${TENANT_LOCK_SPACE}, hashtext(CAST(${tenant} AS text)))`.execute(trx);
      const inFlight = await sql<{ n: string }>`
        SELECT count(*) AS n FROM webhook_deliveries
         WHERE tenant_id = ${tenant} AND status = 'SENDING' AND id <> ${deliveryId}
           AND sending_since >= now() - make_interval(secs => CAST(${lease} AS double precision))`.execute(trx);
      if (Number(inFlight.rows[0]?.n ?? 0) >= maxPerTenant) {
        await sql`
          UPDATE webhook_deliveries
             SET next_attempt_at = now() + make_interval(secs => CAST(${seconds(busyDelayMs)} AS double precision))
           WHERE id = ${deliveryId} AND status = 'PENDING'`.execute(trx);
        return null;
      }
      const claimed = await sql<{
        subscription_id: string;
        event_id: string;
        event_type: string;
        document_state: string | null;
        occurred: string;
        attempt_count: number;
      }>`
        UPDATE webhook_deliveries
        SET status = 'SENDING', sending_since = now(), attempt_count = attempt_count + 1,
         next_attempt_at = now() + make_interval(secs => CAST(${lease} AS double precision))
        WHERE id = ${deliveryId} AND ((status = 'PENDING' AND (retry_after IS NULL OR retry_after <= now()))
         OR (status = 'SENDING'
          AND sending_since < now() - make_interval(secs => CAST(${lease} AS double precision))))
        RETURNING subscription_id, event_id, event_type, document_state, ${utcSeconds('occurred_at')} AS occurred,
          attempt_count`.execute(trx);
      const row = claimed.rows[0];
      if (row === undefined) return null;
      return {
        subscriptionId: row.subscription_id,
        eventId: row.event_id,
        eventType: row.event_type,
        documentState: row.document_state,
        occurredAt: row.occurred,
        attemptCount: row.attempt_count,
      };
    });
  }

  /** Anota que el receptor aceptó el aviso. Vale aunque otro intento lo haya tomado después: ya llegó. */
  async markSent(db: Kysely<DB>, deliveryId: string, status: number): Promise<void> {
    await sql`
      UPDATE webhook_deliveries
      SET status = 'SENT', sent_at = now(), last_status = ${status}, last_error = NULL, next_attempt_at = NULL,
       retry_after = NULL, sending_since = NULL
      WHERE id = ${deliveryId} AND status <> 'SENT'`.execute(db);
  }

  /**
   * Anota un fallo temporal del intento indicado y la espera antes del siguiente. No hace nada si ese intento ya no es
   * el vigente: otro proceso tomó el aviso y su resultado manda.
   */
  async markRetry(
    db: Kysely<DB>,
    deliveryId: string,
    attempt: number,
    delayMs: number,
    status: number | null,
    error: string,
  ): Promise<void> {
    const delay = seconds(delayMs);
    await sql`
      UPDATE webhook_deliveries
      SET status = 'PENDING', sending_since = NULL, last_status = ${status}, last_error = ${error},
       retry_after = now() + make_interval(secs => CAST(${delay} AS double precision)),
       next_attempt_at = now() + make_interval(secs => CAST(${delay} AS double precision))
      WHERE id = ${deliveryId} AND status = 'SENDING' AND attempt_count = ${attempt}`.execute(db);
  }

  /** Anota un fallo definitivo del intento indicado, con la misma salvedad que `markRetry`. */
  async markFailed(
    db: Kysely<DB>,
    deliveryId: string,
    attempt: number,
    status: number | null,
    error: string,
  ): Promise<void> {
    await sql`
      UPDATE webhook_deliveries
      SET status = 'FAILED', sending_since = NULL, next_attempt_at = NULL, retry_after = NULL,
       last_status = ${status}, last_error = ${error}
      WHERE id = ${deliveryId} AND status = 'SENDING' AND attempt_count = ${attempt}`.execute(db);
  }

  async target(db: Kysely<DB>, tenantId: string, subscriptionId: string): Promise<Target | null> {
    const result = await sql<{ url: string; status: string; secret: Buffer; previous_secret: Buffer | null }>`
      SELECT url, status, secret,
             CASE WHEN previous_secret_expires_at > now() THEN previous_secret END AS previous_secret
        FROM webhook_subscriptions WHERE tenant_id = ${tenantId} AND id = ${subscriptionId}`.execute(db);
    const row = result.rows[0];
    return row === undefined
      ? null
      : { url: row.url, status: row.status, secret: row.secret, previousSecret: row.previous_secret };
  }

  /** Lo que el aviso cuenta del comprobante: identificadores y autorización, nada del cliente. */
  async document(db: Kysely<DB>, tenantId: string, documentId: string): Promise<DocumentFacts | null> {
    const result = await sql<{
      document_type: string;
      establishment_code: string;
      emission_point_code: string;
      sequence: number;
      access_key: string;
      authorization_number: string | null;
      authorized: string | null;
    }>`
      SELECT document_type, establishment_code, emission_point_code, sequence, access_key,
             authorization_number, ${utcSeconds('authorized_at')} AS authorized
        FROM fiscal_documents WHERE tenant_id = ${tenantId} AND id = ${documentId}`.execute(db);
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      documentType: row.document_type,
      establishmentCode: row.establishment_code,
      emissionPointCode: row.emission_point_code,
      sequence: Number(row.sequence),
      accessKey: row.access_key,
      authorizationNumber: row.authorization_number,
      authorizedAt: row.authorized,
    };
  }

  /** Un envío correcto borra la cuenta de fallos seguidos y desde cuándo falla. */
  async recordSuccess(db: Kysely<DB>, subscriptionId: string): Promise<void> {
    await sql`
      UPDATE webhook_subscriptions SET consecutive_failures = 0, failing_since = NULL
       WHERE id = ${subscriptionId} AND (consecutive_failures > 0 OR failing_since IS NOT NULL)`.execute(db);
  }

  /**
   * Suma un fallo a la suscripción. La apaga si con él llega al tope de fallos seguidos y además lleva fallando más del
   * tiempo indicado: muchos comprobantes durante una caída corta no bastan. Devuelve si quedó apagada por este fallo.
   */
  async recordFailure(
    db: Kysely<DB>,
    subscriptionId: string,
    disableAfter: number,
    failingForMs: number,
  ): Promise<boolean> {
    const result = await sql<{ give_up: boolean }>`
      WITH tired AS (
       SELECT id, consecutive_failures + 1 >= ${disableAfter}
              AND failing_since < now() - make_interval(secs => CAST(${seconds(failingForMs)} AS double precision))
              AS give_up
         FROM webhook_subscriptions WHERE id = ${subscriptionId} AND status = 'ACTIVE' FOR NO KEY UPDATE
      )
      UPDATE webhook_subscriptions s
         SET consecutive_failures = s.consecutive_failures + 1,
             failing_since = coalesce(s.failing_since, now()),
             status = CASE WHEN tired.give_up THEN 'DISABLED' ELSE s.status END,
             disabled_reason = CASE WHEN tired.give_up THEN ${DISABLED_BY_FAILURES} ELSE s.disabled_reason END
        FROM tired WHERE s.id = tired.id
      RETURNING coalesce(tired.give_up, false) AS give_up`.execute(db);
    return result.rows[0]?.give_up ?? false;
  }
}
