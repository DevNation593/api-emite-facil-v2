import { type Kysely, sql, type Transaction } from 'kysely';
import { Histogram, type Registry } from 'prom-client';
import { isoInstant } from '../common/date-time.js';
import type { DB } from '../database/schema.js';
import { sriResponseKey } from '../storage/object-keys.js';
import { lockObjectKey } from '../storage/object-lock.js';
import type { ObjectStore } from '../storage/object-store.js';
import { readVerified, sha256Hex } from '../storage/stored-file.js';
import { codeOf, type SriEnvironment } from './sri-environment.js';
import type { AuthorizationResult, ReceptionResult, SriMessage } from './sri-results.js';

/*
 * Bitácora de las llamadas al SRI. Un intento se abre antes de llamar y se
 * cierra con su resultado; mientras está abierto (outcome nulo) la llamada se considera en curso. La respuesta cruda
 * del SRI va al bucket y el intento guarda su huella; se sube antes de cerrar el intento, así que si el bucket falla
 * el intento sigue abierto y el envío se concilia después consultando la autorización, nunca reenviando a ciegas.
 */

type Db = Kysely<DB> | Transaction<DB>;

export type SriOperation = 'RECEPTION' | 'AUTHORIZATION';

export interface MessageView {
  identifier: string | null;
  message: string | null;
  additionalInfo: string | null;
  type: string | null;
}

export interface AttemptView {
  id: string;
  operation: string;
  outcome: string | null;
  sriStatus: string | null;
  httpStatus: number | null;
  /** Instante ISO 8601 en UTC. */
  startedAt: string;
  completedAt: string | null;
  messages: MessageView[];
}

/** Instante en UTC con microsegundos, el texto que espera `isoInstant`. */
const utc = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`);

export class SriAttemptLog {
  private readonly calls: Histogram<'operation' | 'environment' | 'outcome'>;

  constructor(
    registry: Registry,
    private readonly objects: ObjectStore,
  ) {
    // Cuánto tardó el SRI y qué respondió, por operación y ambiente: sin datos del comprobante.
    this.calls = new Histogram({
      name: 'einvoice_sri_calls_seconds',
      help: 'Llamadas al SRI',
      labelNames: ['operation', 'environment', 'outcome'],
      registers: [registry],
    });
  }

  /** Abre un intento y devuelve su id. */
  async start(
    db: Db,
    tenantId: string,
    documentId: string,
    operation: SriOperation,
    environment: SriEnvironment,
  ): Promise<string> {
    const result = await sql<{ id: string }>`
      INSERT INTO sri_attempts (tenant_id, document_id, operation, environment)
      VALUES (${tenantId}, ${documentId}, ${operation}, ${codeOf(environment)}) RETURNING id`.execute(db);
    return result.rows[0]!.id;
  }

  /**
   * Cierra el intento con el resultado de la recepción. Devuelve false si ya estaba cerrado (otro proceso lo
   * dio por abandonado): en ese caso el resultado no debe aplicarse al documento.
   */
  completeReception(db: Db, attemptId: string, outcome: string, result: ReceptionResult): Promise<boolean> {
    return this.complete(db, attemptId, outcome, result, result.rawResponse);
  }

  /** Cierra el intento con el resultado de la autorización; la respuesta se guarda solo si se pide. */
  completeAuthorization(
    db: Db,
    attemptId: string,
    outcome: string,
    result: AuthorizationResult,
    keepResponse: boolean,
  ): Promise<boolean> {
    return this.complete(db, attemptId, outcome, result, keepResponse ? result.rawResponse : null);
  }

  /** La respuesta cruda del SRI en ese intento, si se conservó; null si no o si el intento es de otra empresa. */
  async response(db: Db, tenantId: string, attemptId: string): Promise<Buffer | null> {
    const row = (
      await sql<{ document_id: string; response: Buffer | null; response_sha256: string | null }>`
        SELECT document_id, response, response_sha256 FROM sri_attempts
         WHERE id = ${attemptId} AND tenant_id = ${tenantId}`.execute(db)
    ).rows[0];
    if (row === undefined) return null;
    if (row.response !== null) return row.response;
    if (row.response_sha256 === null) return null;
    return readVerified(
      this.objects,
      sriResponseKey(tenantId, row.document_id, attemptId, row.response_sha256),
      row.response_sha256,
      `intento=${attemptId} documento=${row.document_id}`,
    );
  }

  /**
   * Sube la respuesta del intento al bucket y devuelve su huella; null si el intento ya no está abierto (no sube nada).
   * Un fallo del bucket se lanza: el intento queda abierto.
   */
  private async storeResponse(db: Db, attemptId: string, response: Buffer): Promise<string | null> {
    const open = (
      await sql<{ tenant_id: string; document_id: string }>`
        SELECT tenant_id, document_id FROM sri_attempts WHERE id = ${attemptId} AND outcome IS NULL`.execute(db)
    ).rows[0];
    if (open === undefined) return null;
    const sha256 = sha256Hex(response);
    const key = sriResponseKey(open.tenant_id, open.document_id, attemptId, sha256);
    // En la transacción que cierra el intento: la limpieza de huérfanos no borra la clave hasta que se confirme.
    await lockObjectKey(db, key);
    await this.objects.put(key, response);
    return sha256;
  }

  private async complete(
    db: Db,
    attemptId: string,
    outcome: string,
    result: { sriStatus: string | null; httpStatus: number | null; errorDetail: string | null; messages: SriMessage[] },
    response: Buffer | null,
  ): Promise<boolean> {
    const responseSha256 = response === null ? null : await this.storeResponse(db, attemptId, response);
    if (response !== null && responseSha256 === null) return false;
    const closed = await sql<{ operation: string; environment: string; seconds: string }>`
      UPDATE sri_attempts
      SET outcome = ${outcome}, sri_status = ${result.sriStatus}, http_status = ${result.httpStatus},
       error_detail = ${result.errorDetail}, response_sha256 = ${responseSha256}, completed_at = clock_timestamp()
      WHERE id = ${attemptId} AND outcome IS NULL
      RETURNING operation, environment, extract(epoch FROM (completed_at - started_at)) AS seconds`.execute(db);
    const row = closed.rows[0];
    if (row === undefined) return false;
    this.calls
      .labels({ operation: row.operation, environment: row.environment, outcome })
      .observe(Math.max(0, Number(row.seconds)));
    for (const [index, message] of result.messages.entries()) {
      await sql`
        INSERT INTO sri_messages (attempt_id, position, identifier, message, additional_info, type)
        VALUES (${attemptId}, ${index + 1}, ${message.identifier}, ${message.message}, ${message.additionalInfo},
         ${message.type})`.execute(db);
    }
    return true;
  }

  /** Si hay un envío a la recepción abierto hace menos del plazo dado: sigue en curso. */
  async sendInFlight(db: Db, documentId: string, leaseMs: number): Promise<boolean> {
    const result = await sql<{ count: string }>`
      SELECT count(*) AS count FROM sri_attempts
      WHERE document_id = ${documentId} AND operation = 'RECEPTION' AND outcome IS NULL
       AND started_at > now() - make_interval(secs => CAST(${leaseMs / 1000} AS double precision))`.execute(db);
    return Number(result.rows[0]!.count) > 0;
  }

  /** Da por abandonados los envíos a la recepción que quedaron abiertos. */
  abandonSends(db: Db, documentId: string): Promise<number> {
    return this.abandon(db, documentId, 'RECEPTION');
  }

  /** Si hay una consulta de autorización abierta hace menos del plazo dado: sigue en curso. */
  async queryInFlight(db: Db, documentId: string, leaseMs: number): Promise<boolean> {
    const result = await sql<{ count: string }>`
      SELECT count(*) AS count FROM sri_attempts
      WHERE document_id = ${documentId} AND operation = 'AUTHORIZATION' AND outcome IS NULL
       AND started_at > now() - make_interval(secs => CAST(${leaseMs / 1000} AS double precision))`.execute(db);
    return Number(result.rows[0]!.count) > 0;
  }

  /** Da por abandonadas las consultas de autorización que quedaron abiertas. */
  abandonQueries(db: Db, documentId: string): Promise<number> {
    return this.abandon(db, documentId, 'AUTHORIZATION');
  }

  private async abandon(db: Db, documentId: string, operation: SriOperation): Promise<number> {
    const result = await sql`
      UPDATE sri_attempts SET outcome = 'ABANDONED', completed_at = clock_timestamp()
      WHERE document_id = ${documentId} AND operation = ${operation} AND outcome IS NULL`.execute(db);
    return Number(result.numAffectedRows ?? 0);
  }

  /**
   * Cuánto hace que terminó el último intento del documento, por el reloj de la base; nulo si no hay intentos o
   * el último sigue abierto (un proceso que murió a mitad: no hay resultado del que esperar).
   */
  async sinceLastResultMs(db: Db, documentId: string): Promise<number | null> {
    const result = await sql<{ ms: string | null }>`
      SELECT extract(epoch FROM (clock_timestamp() - completed_at)) * 1000 AS ms FROM sri_attempts
      WHERE document_id = ${documentId} ORDER BY started_at DESC, id LIMIT 1`.execute(db);
    const ms = result.rows[0]?.ms ?? null;
    return ms === null ? null : Number(ms);
  }

  /** Intentos del documento con sus mensajes, el más reciente primero. Nunca la respuesta cruda. */
  async list(db: Db, tenantId: string, documentId: string): Promise<AttemptView[]> {
    const attempts = await sql<{
      id: string;
      operation: string;
      outcome: string | null;
      sri_status: string | null;
      http_status: number | null;
      started_at: string;
      completed_at: string | null;
    }>`
      SELECT id, operation, outcome, sri_status, http_status, ${utc('started_at')} AS started_at,
       ${utc('completed_at')} AS completed_at
      FROM sri_attempts
      WHERE tenant_id = ${tenantId} AND document_id = ${documentId} ORDER BY started_at DESC, id`.execute(db);
    const messages = await sql<{
      attempt_id: string;
      identifier: string | null;
      message: string | null;
      additional_info: string | null;
      type: string | null;
    }>`
      SELECT m.attempt_id, m.identifier, m.message, m.additional_info, m.type
      FROM sri_messages m JOIN sri_attempts a ON a.id = m.attempt_id
      WHERE a.tenant_id = ${tenantId} AND a.document_id = ${documentId} ORDER BY m.attempt_id, m.position`.execute(db);
    return attempts.rows.map((attempt) => ({
      id: attempt.id,
      operation: attempt.operation,
      outcome: attempt.outcome,
      sriStatus: attempt.sri_status,
      httpStatus: attempt.http_status,
      startedAt: isoInstant(attempt.started_at),
      completedAt: attempt.completed_at === null ? null : isoInstant(attempt.completed_at),
      messages: messages.rows
        .filter((message) => message.attempt_id === attempt.id)
        .map((message) => ({
          identifier: message.identifier,
          message: message.message,
          additionalInfo: message.additional_info,
          type: message.type,
        })),
    }));
  }
}
