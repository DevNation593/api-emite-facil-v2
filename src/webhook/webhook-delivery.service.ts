import { Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { AesGcmSecretCipher } from '../certificate/secret-cipher.js';
import type { DB } from '../database/schema.js';
import { retryDelayMs } from '../orchestration/retry-policy.js';
import { documentEventBody, type DocumentFacts, testEventBody } from './webhook-body.js';
import type { WebhookConfig } from './webhook-config.js';
import type { Claim, Target, WebhookRepository } from './webhook.repository.js';
import { delivered, type SendResult, type WebhookSender } from './webhook-sender.js';
import { signWebhook, webhookKey } from './webhook-signer.js';
import { webhookSecretContext } from './webhook-subscription.service.js';
import { type ParsedWebhookUrl, WebhookUrlException, type WebhookUrlPolicy } from './webhook-url-policy.js';

/*
 * Envía los avisos pendientes de un comprobante. Cada aviso se reserva antes
 * de enviarse, de modo que dos procesos no envían el mismo, y el envío se hace fuera de toda transacción. Si el
 * proceso muere después de que el receptor lo aceptó y antes de anotarlo, el aviso se repite al vencer el plazo de
 * envío, con el mismo identificador: entrega al menos una vez.
 *
 * Ni la dirección ni el secreto de una suscripción se escriben en el registro ni en el error que se guarda con el
 * aviso: de una excepción solo sale su tipo.
 */

const DISABLED = 'La suscripción está desactivada';
const NOT_SIGNED = 'No se pudo firmar el aviso';

/** Lo que el servicio necesita del cifrador: descifrar el secreto con su contexto. */
export type SecretDecrypter = Pick<AesGcmSecretCipher, 'decrypt'>;

/** El nombre de la clase de lo lanzado, lo único que se registra de un fallo imprevisto. */
function typeName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    private readonly db: Kysely<DB>,
    private readonly repository: WebhookRepository,
    private readonly sender: WebhookSender,
    private readonly urls: WebhookUrlPolicy,
    private readonly cipher: SecretDecrypter,
    private readonly config: WebhookConfig,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Intenta los avisos pendientes del comprobante y devuelve cuántos se entregaron. Con `deadline` (epoch ms) deja de
   * empezar envíos cuando ya no cabe uno; los que no empieza quedan vencidos para la siguiente vuelta.
   */
  async process(tenantId: string, documentId: string, deadline = Infinity): Promise<number> {
    if (!this.config.enabled) return 0;
    const pending = await this.repository.pending(this.db, tenantId, documentId, this.config.sendLeaseMs);
    return this.each(pending, deadline, (deliveryId, claim) => this.attempt(tenantId, documentId, deliveryId, claim));
  }

  /**
   * Intenta los avisos de prueba pendientes de la suscripción y devuelve cuántos se entregaron. Cada uno se intenta una
   * vez y su resultado no cuenta para la suscripción: es para probar ahora, no para insistir. `deadline`, como en
   * `process`.
   */
  async processTests(tenantId: string, subscriptionId: string, deadline = Infinity): Promise<number> {
    if (!this.config.enabled) return 0;
    const pending = await this.repository.pendingTests(this.db, tenantId, subscriptionId, this.config.sendLeaseMs);
    return this.each(pending, deadline, (deliveryId, claim) => this.attemptTest(tenantId, deliveryId, claim));
  }

  /** Reserva e intenta cada aviso, uno a uno, mientras quepa un envío completo antes del plazo. */
  private async each(
    pending: readonly string[],
    deadline: number,
    attempt: (deliveryId: string, claim: Claim) => Promise<boolean>,
  ): Promise<number> {
    let sent = 0;
    for (const [index, deliveryId] of pending.entries()) {
      if (deadline - Date.now() < this.config.totalTimeoutMs) {
        await this.repository.makeDue(this.db, pending.slice(index), this.config.sendLeaseMs);
        break;
      }
      const claim = await this.claim(deliveryId);
      if (claim !== null && (await attempt(deliveryId, claim))) sent++;
    }
    return sent;
  }

  private claim(deliveryId: string): Promise<Claim | null> {
    return this.repository.claim(
      this.db,
      deliveryId,
      this.config.sendLeaseMs,
      this.config.maxConcurrentPerTenant,
      this.config.busyDelayMs,
    );
  }

  private async attemptTest(tenantId: string, deliveryId: string, claim: Claim): Promise<boolean> {
    const attempt = claim.attemptCount;
    const target = await this.repository.target(this.db, tenantId, claim.subscriptionId);
    if (target === null) return false;
    if (target.status !== 'ACTIVE') {
      await this.repository.markFailed(this.db, deliveryId, attempt, null, DISABLED);
      return false;
    }
    let url: ParsedWebhookUrl;
    let address: string;
    try {
      url = this.urls.parse(target.url);
      address = await this.urls.vet(url);
    } catch (error) {
      if (!(error instanceof WebhookUrlException)) throw error;
      await this.repository.markFailed(this.db, deliveryId, attempt, null, error.message);
      return false;
    }
    const body = testEventBody(tenantId, { ...claim, subscriptionId: claim.subscriptionId });
    let headers: Array<[string, string]>;
    try {
      headers = this.headers(tenantId, claim, target, body);
    } catch (error) {
      this.logger.error(
        `No se pudo firmar el aviso de prueba ${deliveryId} de la suscripción ${claim.subscriptionId}: ${typeName(error)}`,
      );
      await this.repository.markFailed(this.db, deliveryId, attempt, null, NOT_SIGNED);
      return false;
    }
    let result: SendResult;
    try {
      result = await this.sender.send(url, address, headers, body);
    } catch (error) {
      // Como en los demás avisos: solo el tipo, que el mensaje podría llevar la dirección.
      this.logger.error(
        `Fallo inesperado al enviar el aviso de prueba ${deliveryId} de la suscripción ${claim.subscriptionId}: ${typeName(error)}`,
      );
      await this.repository.markFailed(this.db, deliveryId, attempt, null, `Fallo inesperado: ${typeName(error)}`);
      return false;
    }
    if (delivered(result)) {
      await this.repository.markSent(this.db, deliveryId, result.status);
      return true;
    }
    await this.repository.markFailed(
      this.db,
      deliveryId,
      attempt,
      result.status === 0 ? null : result.status,
      result.error ?? `El receptor respondió ${result.status}`,
    );
    return false;
  }

  private async attempt(tenantId: string, documentId: string, deliveryId: string, claim: Claim): Promise<boolean> {
    const attempt = claim.attemptCount;
    if (attempt > this.config.retryMaxAttempts) {
      await this.repository.markFailed(this.db, deliveryId, attempt, null, 'Se agotaron los intentos de envío');
      return false;
    }
    const target = await this.repository.target(this.db, tenantId, claim.subscriptionId);
    const document = await this.repository.document(this.db, tenantId, documentId);
    // La suscripción se borró mientras tanto, y el aviso con ella.
    if (target === null || document === null) return false;
    if (target.status !== 'ACTIVE') {
      await this.repository.markFailed(this.db, deliveryId, attempt, null, DISABLED);
      return false;
    }
    let url: ParsedWebhookUrl;
    let address: string;
    try {
      url = this.urls.parse(target.url);
      address = await this.urls.vet(url);
    } catch (error) {
      if (!(error instanceof WebhookUrlException)) throw error;
      // La dirección se comprueba en cada envío: pudo dejar de ser pública después de registrarla. No se conecta, pero
      // se reintenta: una resolución de nombres averiada un rato no cuesta avisos.
      return this.failed(deliveryId, claim, null, error.message);
    }
    const body = this.body(tenantId, documentId, claim, document);
    let headers: Array<[string, string]>;
    try {
      headers = this.headers(tenantId, claim, target, body);
    } catch (error) {
      this.logger.error(
        `No se pudo firmar el aviso ${deliveryId} de la suscripción ${claim.subscriptionId}: ${typeName(error)}`,
      );
      return this.ourFault(deliveryId, claim, NOT_SIGNED);
    }
    let result: SendResult;
    try {
      result = await this.sender.send(url, address, headers, body);
    } catch (error) {
      // Un fallo imprevisto no puede dejar el aviso "enviando". Solo el tipo va al aviso y al registro: el mensaje
      // podría llevar la dirección.
      this.logger.error(
        `Fallo inesperado al enviar el aviso ${deliveryId} de la suscripción ${claim.subscriptionId}: ${typeName(error)}`,
      );
      return this.ourFault(deliveryId, claim, `Fallo inesperado: ${typeName(error)}`);
    }
    if (delivered(result)) {
      await this.repository.markSent(this.db, deliveryId, result.status);
      await this.repository.recordSuccess(this.db, claim.subscriptionId);
      return true;
    }
    return this.failed(
      deliveryId,
      claim,
      result.status === 0 ? null : result.status,
      result.error ?? `El receptor respondió ${result.status}`,
    );
  }

  /** Un fallo del receptor (o de su dirección): cuenta en la suscripción. Devuelve siempre false. */
  private async failed(deliveryId: string, claim: Claim, status: number | null, error: string): Promise<false> {
    const disabled = await this.repository.recordFailure(
      this.db,
      claim.subscriptionId,
      this.config.disableAfterFailures,
      this.config.disableAfterFailingForMs,
    );
    if (disabled) {
      this.logger.warn(
        `La suscripción ${claim.subscriptionId} se desactivó: ${this.config.disableAfterFailures} intentos fallidos ` +
          `seguidos durante más de ${this.config.disableAfterFailingForMs} ms`,
      );
    }
    await this.retryOrGiveUp(deliveryId, claim, status, error, disabled);
    return false;
  }

  /** Un fallo nuestro (no se pudo firmar, algo imprevisto): se reintenta sin cargárselo al receptor. */
  private async ourFault(deliveryId: string, claim: Claim, error: string): Promise<false> {
    await this.retryOrGiveUp(deliveryId, claim, null, error, false);
    return false;
  }

  private async retryOrGiveUp(
    deliveryId: string,
    claim: Claim,
    status: number | null,
    error: string,
    giveUp: boolean,
  ): Promise<void> {
    if (giveUp || claim.attemptCount >= this.config.retryMaxAttempts) {
      await this.repository.markFailed(this.db, deliveryId, claim.attemptCount, status, error);
      return;
    }
    const delay = retryDelayMs(
      claim.attemptCount,
      this.config.retryBackoffMs,
      this.config.retryMaxBackoffMs,
      this.random(),
    );
    await this.repository.markRetry(this.db, deliveryId, claim.attemptCount, delay, status, error);
  }

  private body(tenantId: string, documentId: string, claim: Claim, facts: DocumentFacts): Buffer {
    return documentEventBody(tenantId, documentId, { ...claim, documentState: claim.documentState ?? '' }, facts);
  }

  private headers(tenantId: string, claim: Claim, target: Target, body: Buffer): Array<[string, string]> {
    const id = claim.eventId;
    const now = Math.floor(Date.now() / 1000);
    const context = webhookSecretContext(tenantId, claim.subscriptionId);
    let signature = signWebhook(this.key(target.secret, context), id, now, body);
    if (target.previousSecret !== null) {
      // Recién rotado: firma también el anterior, para que el receptor cambie sin perder avisos.
      signature += ` ${signWebhook(this.key(target.previousSecret, context), id, now, body)}`;
    }
    return [
      ['Content-Type', 'application/json'],
      ['webhook-id', id],
      ['webhook-timestamp', String(now)],
      ['webhook-signature', signature],
    ];
  }

  private key(encrypted: Buffer, context: Buffer): Buffer {
    return webhookKey(this.cipher.decrypt(encrypted, context).toString('utf8'));
  }
}
