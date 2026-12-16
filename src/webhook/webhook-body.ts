/*
 * El cuerpo de los avisos, como WebhookDeliveryService.body de Java: identificadores y estado, nada del cliente ni de
 * importes. Las propiedades van en el orden de Java y los instantes en UTC sin fracción (`2026-01-15T10:20:30Z`).
 */

/** Lo que el aviso anuncia: el evento y el estado del comprobante en ese momento. */
export interface EventFacts {
  eventId: string;
  eventType: string;
  /** En UTC sin fracción. */
  occurredAt: string;
}

/** Lo que el aviso cuenta del comprobante. */
export interface DocumentFacts {
  documentType: string;
  establishmentCode: string;
  emissionPointCode: string;
  sequence: number;
  accessKey: string;
  authorizationNumber: string | null;
  /** En UTC sin fracción, o null. */
  authorizedAt: string | null;
}

/** Un instante en UTC sin fracción, truncado (no redondeado), como `withNano(0)` e ISO_OFFSET_DATE_TIME. */
export function utcSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** El aviso de un comprobante. Es el mismo en cada reintento. */
export function documentEventBody(
  tenantId: string,
  documentId: string,
  event: EventFacts & { documentState: string },
  facts: DocumentFacts,
): Buffer {
  const authorized = event.documentState === 'AUTHORIZED';
  return Buffer.from(
    JSON.stringify({
      eventId: event.eventId,
      eventType: event.eventType,
      occurredAt: event.occurredAt,
      tenantId,
      document: {
        id: documentId,
        documentType: facts.documentType,
        number: `${facts.establishmentCode}-${facts.emissionPointCode}-${String(facts.sequence).padStart(9, '0')}`,
        accessKey: facts.accessKey,
        // El estado que se anuncia, no el de ahora: el comprobante pudo avanzar antes de que el aviso saliera.
        state: event.documentState,
        authorizationNumber: authorized ? facts.authorizationNumber : null,
        authorizedAt: authorized ? facts.authorizedAt : null,
      },
    }),
    'utf8',
  );
}

/** El aviso de prueba: sin comprobante, con la suscripción a la que va. */
export function testEventBody(tenantId: string, event: EventFacts & { subscriptionId: string }): Buffer {
  return Buffer.from(
    JSON.stringify({
      eventId: event.eventId,
      eventType: event.eventType,
      occurredAt: event.occurredAt,
      tenantId,
      subscriptionId: event.subscriptionId,
    }),
    'utf8',
  );
}
