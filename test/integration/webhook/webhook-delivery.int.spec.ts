import { Logger } from '@nestjs/common';
import {
  SECRET_CIPHER,
  SecretCipherException,
  type AesGcmSecretCipher,
} from '../../../src/certificate/secret-cipher.js';
import { APP_CONFIG, type AppConfig } from '../../../src/config/app-config.js';
import { DeliveryService } from '../../../src/delivery/delivery.service.js';
import { retryDelayMs } from '../../../src/orchestration/retry-policy.js';
import { utcSeconds } from '../../../src/webhook/webhook-body.js';
import { WebhookDeliveryService } from '../../../src/webhook/webhook-delivery.service.js';
import { WebhookRepository } from '../../../src/webhook/webhook.repository.js';
import { WebhookSender } from '../../../src/webhook/webhook-sender.js';
import { signWebhook, webhookKey } from '../../../src/webhook/webhook-signer.js';
import { type Resolver, WebhookUrlPolicy } from '../../../src/webhook/webhook-url-policy.js';
import { deliveryTestEnv } from '../../support/delivery-scenario.js';
import { bearer, type BillingScenario, invoiceJson, issueInvoice } from '../../support/scenario.js';
import { ScriptedSmtp } from '../../support/scripted-smtp.js';
import { errorMsg, notAuthorized, returned } from '../../support/sri-soap-samples.js';
import { Reply } from '../../support/sri-stub.js';
import { reply } from '../../support/webhook-receiver-stub.js';
import {
  ALL_EVENTS,
  eventType,
  json,
  signedWith,
  WebhookHarness,
  type Subscribed,
} from '../../support/webhook-scenario.js';

// Traducción de webhook/WebhookDeliveryIT.java, más lo que añade el plan de E6: un nombre que pasa a resolver a una
// dirección local no recibe conexión, el cuerpo es el del golden y ningún registro lleva la dirección.
let h: WebhookHarness;
let smtp: ScriptedSmtp;
let s: BillingScenario;

beforeAll(async () => {
  smtp = await ScriptedSmtp.start();
  h = await WebhookHarness.start(deliveryTestEnv(smtp));
}, 300_000);
afterAll(async () => {
  await h?.stop();
  await smtp?.close();
});
beforeEach(async () => {
  s = await h.scenario();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const config = () => h.testApp.app.get<symbol, AppConfig>(APP_CONFIG).webhooks;
const process = (document: string, service: WebhookDeliveryService = h.webhooks) => service.process(s.tenant, document);
const subscribe = (...types: string[]) => h.subscribe(s, ...types);
const invoice = (state = 'AUTHORIZED') => h.invoiceIn(s, state);
/** El servicio de la aplicación con otra política de direcciones u otro cifrador. */
const serviceWith = (urls: WebhookUrlPolicy, cipher?: Pick<AesGcmSecretCipher, 'decrypt'>) =>
  new WebhookDeliveryService(
    h.kysely,
    h.testApp.app.get(WebhookRepository),
    h.testApp.app.get(WebhookSender),
    urls,
    cipher ?? h.testApp.app.get<symbol, AesGcmSecretCipher>(SECRET_CIPHER),
    config(),
  );
const now = () => Math.floor(Date.now() / 1000);
const dbTrue = async (query: string, params: unknown[]) => (await h.db.query(query, params)).rows[0].ok as boolean;

it('anAuthorizedInvoiceAnnouncesItsReceptionAndItsAuthorization', async () => {
  const subscribed = await subscribe(...ALL_EVENTS);
  const document = await invoice();

  expect(await process(document)).toBe(2);

  const received = h.receiver.received(subscribed.name);
  expect(received.map(eventType).sort()).toEqual(['document.authorized', 'document.received']);
  const key = await h.key(document);
  for (const request of received) {
    const body = json(request);
    expect(request.method).toBe('POST');
    expect(request.target.endsWith(`?ficha=ficha-${subscribed.name}`)).toBe(true);
    expect(request.headers['content-type']).toBe('application/json');
    expect(signedWith(request, subscribed.secret)).toBe(true);
    expect(request.headers['webhook-signature']).not.toContain(' ');
    expect(request.headers['webhook-id']).toBe(body.eventId);
    const timestamp = Number(request.headers['webhook-timestamp']);
    expect(timestamp).toBeGreaterThanOrEqual(now() - 60);
    expect(timestamp).toBeLessThanOrEqual(now() + 5);
    expect(body.tenantId).toBe(s.tenant);
    expect(body.document).toMatchObject({ id: document, accessKey: key, documentType: '01' });
    expect(body.document.number).toMatch(/^001-001-\d{9}$/);
    const occurred = Date.parse(body.occurredAt as string);
    expect(occurred).toBeGreaterThan(Date.now() - 60_000);
    expect(occurred).toBeLessThan(Date.now() + 5_000);
    // Solo identificadores y estado: ni el cliente, ni su correo, ni importes.
    for (const forbidden of ['1712345678', '23.00', '23,00', '@', 'customer', 'total']) {
      expect(request.body.toString('utf8')).not.toContain(forbidden);
    }
  }
  const reception = received.find((r) => eventType(r) === 'document.received')!;
  const authorization = received.find((r) => eventType(r) === 'document.authorized')!;
  expect(json(reception).document.state).toBe('RECEIVED');
  // El aviso de recepción no adelanta la autorización aunque salga después de ella.
  expect(json(reception).document.authorizationNumber).toBeNull();
  expect(json(authorization).document.state).toBe('AUTHORIZED');
  expect(json(authorization).document.authorizationNumber).toBe(key);
  expect(json(authorization).document.authorizedAt).toEqual(expect.stringMatching(/Z$/));
  expect(reception.headers['webhook-id']).not.toBe(authorization.headers['webhook-id']);
  for (const row of await h.notifications(document)) {
    expect(row).toMatchObject({ status: 'SENT', last_status: 200, attempt_count: 1, next_attempt_at: null });
  }
});

it('el cuerpo es el del golden con los datos del comprobante', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  await process(document);

  const [request] = h.receiver.received(subscribed.name);
  const facts = (
    await h.db.query(
      `SELECT d.access_key, d.authorization_number, d.authorized_at, d.sequence, w.event_id, w.occurred_at
         FROM fiscal_documents d JOIN webhook_deliveries w ON w.document_id = d.id WHERE d.id = $1`,
      [document],
    )
  ).rows[0];
  const expected = JSON.stringify({
    eventId: facts.event_id,
    eventType: 'document.authorized',
    occurredAt: utcSeconds(facts.occurred_at as Date),
    tenantId: s.tenant,
    document: {
      id: document,
      documentType: '01',
      number: `001-001-${String(facts.sequence).padStart(9, '0')}`,
      accessKey: facts.access_key,
      state: 'AUTHORIZED',
      authorizationNumber: facts.authorization_number,
      authorizedAt: utcSeconds(facts.authorized_at as Date),
    },
  });
  expect(request!.body.toString('utf8')).toBe(expected);
});

it('aRejectedDocumentSaysWhichRejectionItWas', async () => {
  const subscribed = await subscribe('document.rejected');
  const rejected = await issueInvoice(h.http, s.owner, invoiceJson(s, '2', '23.00'));
  const rejectedKey = await h.key(rejected);
  h.sri.onReception(rejectedKey, Reply.xml(returned(rejectedKey, errorMsg('35', 'DOCUMENTO INVÁLIDO'))));
  await h.advanceTo(s, rejected, 'RETURNED');
  const notAuth = await issueInvoice(h.http, s.owner, invoiceJson(s, '2', '23.00'));
  const notAuthKey = await h.key(notAuth);
  h.sri.onAuthorization(
    notAuthKey,
    Reply.xml(notAuthorized(notAuthKey, 'NO AUTORIZADO', errorMsg('39', 'FIRMA INVALIDA'))),
  );
  await h.advanceTo(s, notAuth, 'NOT_AUTHORIZED');

  await process(rejected);
  await process(notAuth);

  const received = h.receiver.received(subscribed.name);
  expect(new Set(received.map(eventType))).toEqual(new Set(['document.rejected']));
  expect(received.map((r) => String(json(r).document.state)).sort((a, b) => a.localeCompare(b))).toEqual([
    'NOT_AUTHORIZED',
    'RETURNED',
  ]);
  // Los motivos del SRI no viajan en el aviso.
  for (const request of received) {
    expect(request.body.toString('utf8')).not.toContain('INVÁLIDO');
    expect(request.body.toString('utf8')).not.toContain('FIRMA');
  }
});

it('anEmailedInvoiceAnnouncesItsDelivery', async () => {
  const subscribed = await subscribe('document.delivered');
  await h.db.query('UPDATE customers SET email = $1 WHERE id = $2', [
    `c-${crypto.randomUUID()}@cliente.test`,
    s.customer,
  ]);
  const document = await invoice();
  expect(await h.notifications(document)).toEqual([]);
  const deliveries = h.testApp.app.get(DeliveryService);

  expect(await deliveries.process(s.tenant, document)).toBe(1);
  await process(document);

  const received = h.receiver.received(subscribed.name);
  expect(received).toHaveLength(1);
  expect(eventType(received[0]!)).toBe('document.delivered');
  expect(json(received[0]!).document.state).toBe('AUTHORIZED');
  expect(received[0]!.body.toString('utf8')).not.toContain('@cliente.test');
  // Procesar otra vez las entregas no vuelve a anunciar un correo que ya salió.
  await deliveries.process(s.tenant, document);
  expect(await h.notifications(document)).toHaveLength(1);
});

it('eachSubscriptionGetsOnlyItsEventsAndWithoutSubscriptionsNothingIsRecorded', async () => {
  const before = await invoice();
  expect(await h.notifications(before)).toEqual([]);

  const onlyAuthorized = await subscribe('document.authorized');
  const everything = await subscribe(...ALL_EVENTS);
  const document = await invoice();
  await process(document);

  expect(h.receiver.received(onlyAuthorized.name).map(eventType)).toEqual(['document.authorized']);
  expect(h.receiver.received(everything.name)).toHaveLength(2);
  // El mismo evento lleva el mismo identificador a todas las suscripciones.
  const authorizedId = h.receiver.received(onlyAuthorized.name)[0]!.headers['webhook-id'];
  expect(h.receiver.received(everything.name).map((r) => r.headers['webhook-id'])).toContain(authorizedId);
  // Nada de lo anterior a la suscripción se envía después.
  expect(await process(before)).toBe(0);
});

it('aFailedAttemptIsRetriedLaterWithTheSameIdentifier', async () => {
  const subscribed = await subscribe('document.authorized');
  h.receiver.on(subscribed.name, reply.status(500), reply.status(200));
  const document = await invoice();

  expect(await process(document)).toBe(0);

  const failed = await h.notification(document, 'document.authorized');
  expect(failed).toMatchObject({ status: 'PENDING', attempt_count: 1, last_status: 500 });
  expect(failed.last_error).toContain('500');
  expect(
    await dbTrue(
      `SELECT retry_after BETWEEN now() + interval '10 seconds' AND now() + interval '2 minutes'
          AND next_attempt_at = retry_after AS ok FROM webhook_deliveries WHERE id = $1`,
      [failed.id],
    ),
  ).toBe(true);
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 1 });
  // Antes de que pase la espera no se insiste.
  expect(await process(document)).toBe(0);
  expect(h.receiver.received(subscribed.name)).toHaveLength(1);

  await h.makeDue(document);
  expect(await process(document)).toBe(1);

  const received = h.receiver.received(subscribed.name);
  expect(received).toHaveLength(2);
  expect(received[1]!.headers['webhook-id']).toBe(received[0]!.headers['webhook-id']);
  expect(received[1]!.body.equals(received[0]!.body)).toBe(true);
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'SENT', attempt_count: 2 });
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 0 });
});

it('afterTheLastAttemptTheNotificationFails', async () => {
  const subscribed = await subscribe('document.authorized');
  h.receiver.on(subscribed.name, reply.status(503));
  const document = await invoice();
  await h.db.query('UPDATE webhook_deliveries SET attempt_count = $1 WHERE document_id = $2', [
    config().retryMaxAttempts - 1,
    document,
  ]);

  await process(document);

  expect(await h.notification(document, 'document.authorized')).toMatchObject({
    status: 'FAILED',
    attempt_count: config().retryMaxAttempts,
    last_status: 503,
    next_attempt_at: null,
  });
  expect(await process(document)).toBe(0);
  expect(h.receiver.received(subscribed.name)).toHaveLength(1);
});

it('theRetriesOfANotificationSpanAboutADay', () => {
  // Lo que se le dice al integrador: un receptor caído una noche entera no pierde avisos.
  let total = 0;
  for (let attempt = 1; attempt < config().retryMaxAttempts; attempt++) {
    total += retryDelayMs(attempt, config().retryBackoffMs, config().retryMaxBackoffMs, 0.5);
  }

  expect(total).toBeGreaterThanOrEqual(20 * 3_600_000);
  expect(total).toBeLessThanOrEqual(30 * 3_600_000);
});

it('afterRotatingBothSecretsSignUntilTheOldOneExpires', async () => {
  const subscribed = await subscribe('document.authorized');
  const rotated = (
    await h.http
      .post(`/api/v1/webhooks/subscriptions/${subscribed.id}/secret`)
      .set('Authorization', bearer(s.owner))
      .expect(200)
  ).body.secret as string;
  await process(await invoice());

  const during = h.receiver.received(subscribed.name)[0]!;
  expect(during.headers['webhook-signature']!.split(' ')).toHaveLength(2);
  expect(signedWith(during, rotated)).toBe(true);
  expect(signedWith(during, subscribed.secret)).toBe(true);
  // La del secreto vigente va primero.
  expect(during.headers['webhook-signature']!.split(' ')[0]).toBe(
    signWebhook(
      webhookKey(rotated),
      during.headers['webhook-id']!,
      Number(during.headers['webhook-timestamp']),
      during.body,
    ),
  );

  await h.db.query(
    "UPDATE webhook_subscriptions SET previous_secret_expires_at = now() - interval '1 minute' WHERE id = $1",
    [subscribed.id],
  );
  await process(await invoice());

  const after = h.receiver.received(subscribed.name)[1]!;
  expect(after.headers['webhook-signature']).not.toContain(' ');
  expect(signedWith(after, rotated)).toBe(true);
  expect(signedWith(after, subscribed.secret)).toBe(false);
});

it('aDisabledOrDeletedSubscriptionReceivesNothing', async () => {
  const disabled = await subscribe(...ALL_EVENTS);
  const deleted = await subscribe(...ALL_EVENTS);
  const pending = await invoice();
  expect(await h.notifications(pending)).toHaveLength(4);
  await h.http
    .put(`/api/v1/webhooks/subscriptions/${disabled.id}`)
    .set('Authorization', bearer(s.owner))
    .send({ url: h.receiver.url(disabled.name), eventTypes: ['document.authorized'], enabled: false })
    .expect(200);
  await h.http.delete(`/api/v1/webhooks/subscriptions/${deleted.id}`).set('Authorization', bearer(s.owner)).expect(204);

  expect(await process(pending)).toBe(0);

  expect(h.receiver.received(disabled.name)).toEqual([]);
  expect(h.receiver.received(deleted.name)).toEqual([]);
  // Los de la borrada se fueron con ella; los de la apagada quedan como fallidos, sin reintento.
  const rows = await h.notifications(pending);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row).toMatchObject({ status: 'FAILED', subscription_id: disabled.id, next_attempt_at: null });
    expect(row.last_error).toContain('desactivada');
  }
  // Y lo que pase después ni se anota.
  expect(await h.notifications(await invoice())).toEqual([]);
});

it('aSubscriptionThatOnlyFailsDisablesItselfAndASuccessStartsTheCountAgain', async () => {
  const failing = await subscribe('document.authorized');
  h.receiver.on(failing.name, reply.status(500));
  // Lleva días fallando, no un rato.
  await h.db.query(
    "UPDATE webhook_subscriptions SET consecutive_failures = 99, failing_since = now() - interval '4 days' WHERE id = $1",
    [failing.id],
  );
  const document = await invoice();

  await process(document);

  expect(await h.subscription(failing.id)).toMatchObject({
    status: 'DISABLED',
    disabled_reason: 'TOO_MANY_FAILURES',
    consecutive_failures: 100,
  });
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'FAILED' });
  expect(await h.notifications(await invoice())).toEqual([]);

  const recovering = await subscribe('document.authorized');
  await h.db.query('UPDATE webhook_subscriptions SET consecutive_failures = 42 WHERE id = $1', [recovering.id]);
  await process(await invoice());
  expect(await h.subscription(recovering.id)).toMatchObject({ status: 'ACTIVE', consecutive_failures: 0 });
});

it('aShortOutageOnABusyCompanyDoesNotSwitchTheSubscriptionOff', async () => {
  const subscribed = await subscribe('document.authorized');
  h.receiver.on(subscribed.name, reply.status(503), reply.status(503), reply.status(200));
  await process(await invoice());
  // El primer fallo marca desde cuándo falla.
  expect(
    await dbTrue("SELECT failing_since > now() - interval '1 minute' AS ok FROM webhook_subscriptions WHERE id = $1", [
      subscribed.id,
    ]),
  ).toBe(true);

  // Muchos comprobantes en pocos minutos: cientos de intentos fallidos, pero el receptor lleva caído un rato.
  await h.db.query('UPDATE webhook_subscriptions SET consecutive_failures = 500 WHERE id = $1', [subscribed.id]);
  await process(await invoice());

  expect(await h.subscription(subscribed.id)).toMatchObject({ status: 'ACTIVE', consecutive_failures: 501 });
  // Vuelve: la cuenta y la marca se borran.
  await process(await invoice());
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 0, failing_since: null });
});

it('aFaultOfOursIsRetriedWithoutBlamingTheReceiver', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  // Un worker con la clave maestra equivocada no puede descifrar el secreto para firmar.
  const wrongKey = {
    decrypt: (): Buffer => {
      throw new SecretCipherException('clave equivocada');
    },
  };
  const broken = serviceWith(new WebhookUrlPolicy(true, true), wrongKey);

  expect(await process(document, broken)).toBe(0);

  expect(h.receiver.received(subscribed.name)).toEqual([]);
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'PENDING', attempt_count: 1 });
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 0, status: 'ACTIVE' });
  // Corregida la clave, sale.
  await h.makeDue(document);
  expect(await process(document)).toBe(1);
});

it('processingTheSameDocumentAgainDoesNotRepeatWhatWasSent', async () => {
  const subscribed = await subscribe(...ALL_EVENTS);
  const document = await invoice();

  expect(await process(document)).toBe(2);
  expect(await process(document)).toBe(0);
  // Ni con la empresa equivocada.
  expect(await h.webhooks.process(crypto.randomUUID(), document)).toBe(0);

  expect(h.receiver.received(subscribed.name)).toHaveLength(2);
});

it('aSendLeftHalfwayIsTakenUpAgainOnlyAfterItsLease', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  // Otro proceso lo reservó hace un momento y aún no anotó el resultado.
  await h.db.query(
    "UPDATE webhook_deliveries SET status = 'SENDING', sending_since = now(), attempt_count = 1 WHERE document_id = $1",
    [document],
  );

  expect(await process(document)).toBe(0);
  expect(h.receiver.received(subscribed.name)).toEqual([]);

  // Pasado el plazo se da por abandonado: sale otra vez, con el mismo identificador.
  await h.db.query(
    "UPDATE webhook_deliveries SET sending_since = now() - interval '3 minutes' WHERE document_id = $1",
    [document],
  );
  expect(await process(document)).toBe(1);
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'SENT', attempt_count: 2 });
});

it('anAddressThatIsNoLongerPublicIsNotContacted', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  // Como en producción: el receptor (local) ya no pasa la comprobación.
  const strict = serviceWith(new WebhookUrlPolicy(true, false));

  expect(await process(document, strict)).toBe(0);

  expect(h.receiver.received(subscribed.name)).toEqual([]);
  // No se conecta, pero tampoco se da por perdido: una resolución de nombres averiada un rato no cuesta avisos.
  const row = await h.notification(document, 'document.authorized');
  expect(row).toMatchObject({ status: 'PENDING', attempt_count: 1, last_status: null });
  expect(row.retry_after).not.toBeNull();
  expect(row.last_error).toContain('público');
  expect(row.last_error).not.toContain('127.0.0.1');
  expect(row.last_error).not.toContain(subscribed.name);
  expect(await h.subscription(subscribed.id)).toMatchObject({ consecutive_failures: 1 });
});

it('un nombre que resolvía a una dirección pública y ahora resuelve a 127.0.0.1 no recibe conexión', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  await h.db.query('UPDATE webhook_subscriptions SET url = $1 WHERE id = $2', [
    h.receiver.url(subscribed.name).replace('127.0.0.1', 'receptor.example'),
    subscribed.id,
  ]);
  const rebound = serviceWith(new WebhookUrlPolicy(true, false, async () => ['127.0.0.1']));

  expect(await process(document, rebound)).toBe(0);

  expect(await h.receiver.requests()).not.toContainEqual(expect.objectContaining({ name: subscribed.name }));
  const row = await h.notification(document, 'document.authorized');
  expect(row).toMatchObject({ status: 'PENDING', attempt_count: 1 });
  expect(row.retry_after).not.toBeNull();
});

it('aNameThatDoesNotResolveRightNowIsTriedAgainLater', async () => {
  const subscribed = await subscribe('document.authorized');
  const document = await invoice();
  const offline: Resolver = async (host) => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  };
  await h.db.query('UPDATE webhook_subscriptions SET url = $1 WHERE id = $2', [
    h.receiver.url(subscribed.name).replace('127.0.0.1', 'receptor.example'),
    subscribed.id,
  ]);

  expect(await process(document, serviceWith(new WebhookUrlPolicy(true, true, offline)))).toBe(0);

  expect(h.receiver.received(subscribed.name)).toEqual([]);
  expect(await h.notification(document, 'document.authorized')).toMatchObject({ status: 'PENDING', attempt_count: 1 });
});

it('neitherTheSecretNorTheAddressLeaveTheSubscriptionsTable', async () => {
  const subscribed = await subscribe(...ALL_EVENTS);
  h.receiver.on(subscribed.name, reply.status(500));
  const document = await invoice();
  await process(document);

  const texts = async (query: string) =>
    (await h.db.query(query, [s.tenant])).rows.map((row: { t: string | null }) => row.t ?? '').join(' ');
  const elsewhere = [
    await texts('SELECT payload::text AS t FROM outbox_events WHERE tenant_id = $1'),
    await texts('SELECT metadata::text AS t FROM audit_events WHERE tenant_id = $1'),
    await texts('SELECT last_error AS t FROM webhook_deliveries WHERE tenant_id = $1'),
  ].join(' ');
  for (const forbidden of [subscribed.secret, subscribed.secret.slice(6), subscribed.name, 'ficha-', '127.0.0.1']) {
    expect(elsewhere).not.toContain(forbidden);
  }
});

it('ningún registro del envío lleva la dirección', async () => {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  const failing: Subscribed = await subscribe('document.authorized');
  h.receiver.on(failing.name, reply.status(500));
  await h.db.query(
    "UPDATE webhook_subscriptions SET consecutive_failures = 99, failing_since = now() - interval '4 days' WHERE id = $1",
    [failing.id],
  );
  const document = await invoice();
  const broken = serviceWith(new WebhookUrlPolicy(true, true), {
    decrypt: () => {
      throw new SecretCipherException(`clave equivocada para ${h.receiver.url(failing.name)}`);
    },
  });

  await process(document, broken);
  await h.makeDue(document);
  await process(document);

  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toContain(failing.name);
    expect(line).not.toContain('ficha-');
    expect(line).not.toContain('127.0.0.1');
  }
});
