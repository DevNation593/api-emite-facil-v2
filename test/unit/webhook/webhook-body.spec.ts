import { readFileSync } from 'node:fs';
import { documentEventBody, testEventBody, utcSeconds } from '../../../src/webhook/webhook-body.js';

// Los cuerpos de los avisos, byte a byte, contra los que escribió el JsonMapper de Java (familia `bodies` de
// test/golden/webhooks.json).
interface BodyCase {
  name: string;
  tenantId: string;
  documentId?: string;
  claim: { occurredAt: string; subscriptionId: string; eventId: string; eventType: string; documentState?: string };
  facts?: {
    documentType: string;
    establishmentCode: string;
    emissionPointCode: string;
    sequence: number;
    accessKey: string;
    authorizationNumber: string | null;
    authorizedAt: string | null;
  };
  body: string;
}
const { bodies } = JSON.parse(readFileSync(new URL('../../golden/webhooks.json', import.meta.url), 'utf8')) as {
  bodies: BodyCase[];
};

it('hay casos de comprobante y de prueba', () => {
  expect(bodies.filter((c) => c.facts !== undefined).length).toBeGreaterThanOrEqual(4);
  expect(bodies.some((c) => c.facts === undefined)).toBe(true);
});

it.each(bodies.map((c) => [c.name, c] as const))('%s', (_name, c) => {
  const occurredAt = utcSeconds(new Date(c.claim.occurredAt));
  const body =
    c.facts === undefined
      ? testEventBody(c.tenantId, { ...c.claim, occurredAt })
      : documentEventBody(
          c.tenantId,
          c.documentId!,
          { ...c.claim, documentState: c.claim.documentState!, occurredAt },
          {
            ...c.facts,
            authorizedAt: c.facts.authorizedAt === null ? null : utcSeconds(new Date(c.facts.authorizedAt)),
          },
        );
  expect(body.toString('utf8')).toBe(c.body);
});

it('utcSeconds descarta la fracción sin redondear', () => {
  expect(utcSeconds(new Date('2026-01-15T10:20:30.999Z'))).toBe('2026-01-15T10:20:30Z');
});
