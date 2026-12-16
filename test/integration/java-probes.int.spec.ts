import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { type Kysely, sql } from 'kysely';
import {
  type ProbeCase,
  type ProbeResult,
  runProbes,
  runScenario,
  SEEDED_ARTIFACTS,
  SEEDED_ATTEMPTS,
  SEEDED_CERTIFICATE,
  METRICS_TOKEN,
  type ScenarioHooks,
  sendRaw,
} from '../../tools/java-probe/probe.mjs';
import { DATABASE } from '../../src/database/database.module.js';
import type { DB } from '../../src/database/schema.js';
import { startStack, type StackHandle } from '../support/containers.js';
import { startTestApp, type TestApp } from '../support/test-app.js';

/*
 * Repite contra NestJS las peticiones con que tools/java-probe sondeó la API Java y exige la misma
 * respuesta: estado, Content-Type, Allow y cuerpo con sus propiedades en el mismo orden. Si un caso
 * difiere, se corrige NestJS, no el golden. Cada juego de casos corre sobre una base nueva, como
 * contra Java: el RUC del escenario es único en la plataforma.
 */
function replay(
  casesName: 'e2' | 'e3' | 'e4' | 'e5' | 'e6',
  env: Record<string, string>,
  hooksFor?: (testApp: TestApp) => ScenarioHooks,
  pending: (name: string) => boolean = () => false,
): void {
  const cases = JSON.parse(
    readFileSync(new URL(`../../tools/java-probe/cases/${casesName}.json`, import.meta.url), 'utf8'),
  ) as ProbeCase[];
  const golden = JSON.parse(
    readFileSync(new URL(`../golden/http/${casesName}.json`, import.meta.url), 'utf8'),
  ) as { results: ProbeResult[] };

  describe(`casos de ${casesName}`, () => {
    let stack: StackHandle;
    let testApp: TestApp;
    let results: ProbeResult[];

    beforeAll(async () => {
      stack = await startStack();
      testApp = await startTestApp(stack, env);
      await testApp.app.listen(0, '127.0.0.1');
      const { port } = testApp.app.getHttpServer().address() as AddressInfo;
      const send = (request: Parameters<typeof sendRaw>[1]) => sendRaw(`http://127.0.0.1:${port}`, request);
      results = await runProbes(send, cases, await runScenario(send, hooksFor?.(testApp)));
    }, 600_000);
    afterAll(async () => {
      await testApp?.close();
      await stack?.stop();
    });

    it('el golden y los casos son los mismos', () => {
      expect(golden.results.map((r) => r.name)).toEqual(cases.map((c) => c.name));
    });

    const matches = (i: number) => {
      const expected = golden.results[i]!;
      const actual = results[i]!;
      expect({ ...actual, body: JSON.stringify(actual.body) }).toEqual({
        ...expected,
        body: JSON.stringify(expected.body),
      });
    };
    const indexed = golden.results.map((expected, i) => [expected.name, i] as const);
    it.each(indexed.filter(([name]) => !pending(name)))('%s', (_name, i) => matches(i));
    // Lo que una tarea posterior de la etapa aún no hizo: falla hasta entonces, y avisa cuando deja de fallar.
    const later = indexed.filter(([name]) => pending(name));
    if (later.length > 0) it.fails.each(later)('%s (pendiente)', (_name, i) => matches(i));
  });
}

replay('e2', {});

// Como tools/java-probe/run.mjs con Java: sin estos topes, los casos de E3 (casi todos POST de un
// mismo usuario) recibirían 429. La factura del escenario se autoriza en la base de NestJS, igual que
// el sondeo la autoriza por SQL en la de Java.
replay(
  'e3',
  { EINVOICE_RATE_LIMIT_REQUESTS: '1000000', EINVOICE_RATE_LIMIT_WRITES: '1000000' },
  (testApp) => ({
    async authorize(documentId) {
      await testApp.app
        .get<symbol, Kysely<DB>>(DATABASE)
        .updateTable('fiscal_documents')
        .set({ state: 'AUTHORIZED' })
        .where('id', '=', documentId)
        .execute();
    },
  }),
);

// E4: retry e intentos ante el SRI. Mismos topes que E3; el escenario necesita además sembrar intentos, cambiar
// estados y añadir miembros, como tools/java-probe/run.mjs lo hace por SQL en la base de Java. Sin worker ni SRI
// habilitado, como corrió Java: los comprobantes se quedan donde el escenario los deja.
function e4Hooks(
  testApp: TestApp,
): Required<Omit<ScenarioHooks, 'seedArtifacts' | 'seedDeliveries' | 'seedWebhookDeliveries' | 'seedCertificate'>> {
    const db = () => testApp.app.get<symbol, Kysely<DB>>(DATABASE);
    return {
      async authorize(documentId) {
        await db().updateTable('fiscal_documents').set({ state: 'AUTHORIZED' }).where('id', '=', documentId).execute();
      },
      async setState(documentId, state) {
        await db().updateTable('fiscal_documents').set({ state }).where('id', '=', documentId).execute();
      },
      async addMember(tenantId, email, role) {
        await sql`INSERT INTO memberships (user_id, tenant_id, role)
          SELECT id, ${tenantId}, ${role} FROM users WHERE email = ${email}`.execute(db());
      },
      async seedAttempts(documentId) {
        const owner = await sql<{ tenant_id: string }>`SELECT tenant_id FROM fiscal_documents WHERE id = ${documentId}`.execute(
          db(),
        );
        const tenantId = owner.rows[0]!.tenant_id;
        for (const attempt of SEEDED_ATTEMPTS) {
          // El instante sembrado ya trae sus decimales: se inserta como texto, sin pasar por Date.
          const inserted = await sql<{ id: string }>`
            INSERT INTO sri_attempts (tenant_id, document_id, operation, environment, started_at, completed_at,
              outcome, sri_status, http_status, error_detail, response)
            VALUES (${tenantId}, ${documentId}, ${attempt.operation}, ${attempt.environment},
              ${attempt.startedAt}::timestamptz, ${attempt.completedAt}::timestamptz, ${attempt.outcome},
              ${attempt.sriStatus}, ${attempt.httpStatus}, ${attempt.errorDetail},
              ${attempt.response === null ? null : Buffer.from(attempt.response, 'utf8')})
            RETURNING id`.execute(db());
          for (const [index, message] of attempt.messages.entries()) {
            await sql`
              INSERT INTO sri_messages (attempt_id, position, identifier, message, additional_info, type)
              VALUES (${inserted.rows[0]!.id}, ${index + 1}, ${message.identifier}, ${message.message},
                ${message.additionalInfo}, ${message.type})`.execute(db());
          }
        }
      },
    };
}

const HIGH_LIMITS = { EINVOICE_RATE_LIMIT_REQUESTS: '1000000', EINVOICE_RATE_LIMIT_WRITES: '1000000' };

replay('e4', HIGH_LIMITS, e4Hooks);

// E5: artefactos y entregas, con el correo habilitado hacia un puerto que no atiende y sin worker: se puede pedir
// una entrega y nadie la envía, como corrió Java.
replay(
  'e5',
  { ...HIGH_LIMITS, DELIVERY_EMAIL_ENABLED: 'true', DELIVERY_EMAIL_FROM: 'facturas@example.test', SPRING_MAIL_PORT: '9' },
  (testApp) => {
    const db = () => testApp.app.get<symbol, Kysely<DB>>(DATABASE);
    return {
      ...e4Hooks(testApp),
      async seedArtifacts(documentId) {
        for (const { kind, content } of SEEDED_ARTIFACTS) {
          const bytes = Buffer.from(content, 'utf8');
          await sql`INSERT INTO document_artifacts (tenant_id, document_id, kind, sha256, content)
            SELECT tenant_id, id, ${kind}, ${createHash('sha256').update(bytes).digest('hex')}, ${bytes}
            FROM fiscal_documents WHERE id = ${documentId}`.execute(db());
        }
      },
      async seedDeliveries(documentId, deliveries) {
        for (const delivery of deliveries) {
          await sql`INSERT INTO deliveries (tenant_id, document_id, channel, recipient, status, attempt_count, last_error,
              created_at, sent_at, requested_by)
            SELECT tenant_id, id, 'EMAIL', ${delivery.recipient}, ${delivery.status}, ${delivery.attemptCount},
              ${delivery.lastError}, ${delivery.createdAt}::timestamptz, ${delivery.sentAt}::timestamptz,
              CASE WHEN ${delivery.requestedBy === 'owner'} THEN created_by END
            FROM fiscal_documents WHERE id = ${documentId}`.execute(db());
        }
      },
    };
  },
);

// E6: avisos encendidos sin los interruptores de desarrollo y con la ficha de métricas, como corrió Java. Sin worker
// nadie envía los avisos sembrados. La activación de producción (Task 8) y /actuator/prometheus (Task 10) aún no están.
const E6_LATER = /^(preparación|activación|emisor tras activar|prometheus)/;
// Sin autenticación, de otra empresa o desconocido ya responden como Java: 401 antes de la ruta, 404 sin ella.
const E6_ALREADY = / (sin autenticación|de otra empresa|desconocido)$/;
replay(
  'e6',
  { ...HIGH_LIMITS, EINVOICE_WEBHOOKS_ENABLED: 'true', EINVOICE_METRICS_TOKEN: METRICS_TOKEN },
  (testApp) => {
    const db = () => testApp.app.get<symbol, Kysely<DB>>(DATABASE);
    return {
      ...e4Hooks(testApp),
      async seedWebhookDeliveries(subscriptionId, documentId, deliveries) {
        const ids: string[] = [];
        for (const delivery of deliveries) {
          const test = delivery.documentState === null;
          const inserted = await sql<{ id: string }>`INSERT INTO webhook_deliveries (tenant_id, subscription_id, event_id,
              event_type, document_id, document_state, status, attempt_count, last_status, last_error, occurred_at, sent_at,
              next_attempt_at, sending_since)
            SELECT tenant_id, id, gen_random_uuid(), ${delivery.eventType}, ${test ? null : documentId},
              ${delivery.documentState}, ${delivery.status}::text, ${delivery.attemptCount}, ${delivery.lastStatus},
              ${delivery.lastError}, ${delivery.occurredAt}::timestamptz, ${delivery.sentAt}::timestamptz,
              ${delivery.nextAttemptAt}::timestamptz,
              CASE WHEN ${delivery.status}::text = 'SENDING' THEN ${delivery.occurredAt}::timestamptz END
            FROM webhook_subscriptions WHERE id = ${subscriptionId} RETURNING id`.execute(db());
          ids.push(inserted.rows[0]!.id);
        }
        return ids;
      },
      async seedCertificate(taxpayerId) {
        await sql`INSERT INTO certificates (id, tenant_id, taxpayer_id, subject, issuer, serial_number, valid_from, valid_to,
            fingerprint_sha256, encrypted_p12, encrypted_password, status, created_by)
          SELECT gen_random_uuid(), t.tenant_id, t.id, 'CN=Sondeo', 'CN=Sondeo', '01',
            ${SEEDED_CERTIFICATE.validFrom}::timestamptz, ${SEEDED_CERTIFICATE.validTo}::timestamptz,
            repeat('ab', 32), decode('00', 'hex'), decode('00', 'hex'), 'ACTIVE',
            (SELECT user_id FROM memberships m WHERE m.tenant_id = t.tenant_id AND m.role = 'OWNER' LIMIT 1)
            FROM taxpayers t WHERE t.id = ${taxpayerId}`.execute(db());
      },
    };
  },
  (name) => E6_LATER.test(name) && !E6_ALREADY.test(name),
);
