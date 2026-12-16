# E6 Webhooks y operación — Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Portar con el comportamiento de Java los avisos a los sistemas de las empresas (suscripciones, secreto, prueba, envío firmado, reintentos, apagado automático, reparto justo entre empresas, historial, reintento manual y purga), la activación de producción de un emisor, la verificación periódica de integridad de los artefactos y las métricas de operación en `/actuator/prometheus`, y cerrar las 60 rutas con la prueba del contrato.

**Architecture:** Módulo nuevo `webhook` con las mismas piezas que Java: política de direcciones, firma, emisor HTTP sobre sockets, suscripciones, registro de avisos, repositorio, servicio de envío, consumidor, recogida de atrasados y purga. El `WebhookRecorder` real sustituye a `NoWebhooks` en `OrchestrationModule` (que pasa a importar `WebhookModule`). La activación de producción vive en `compliance`, en un módulo propio para no crear ciclos con `tenancy`. Las métricas de operación y la verificación de integridad se registran en el `Registry` de `MetricsModule`; el endpoint Prometheus tiene su propia puerta (ficha de métricas) antes de la autenticación de la API.

**Tech Stack:** Lo de E5. Sin dependencias nuevas de producción: `node:net` y `node:tls` para el emisor, `node:dns` para resolver, `node:crypto` para HMAC, `prom-client` (ya está) y `yaml` (ya está, para la prueba del contrato).

**Spec:** [docs/superpowers/specs/2026-10-29-api-nestjs-design.md](../specs/2026-10-29-api-nestjs-design.md)

**Rama:** `feat/e6-webhooks-operacion`, sobre `origin/dev` (`b8eadda`, con E5 y los arreglos de Vercel ya mezclados). Entra por pull request a `dev`.

## Global Constraints

- Referencia de comportamiento: `D:/Proyectos Personales/backend-emite-facil` (repo `DevNation593/api-emite-facil`, commit `ca53bca`, solo lectura). Ante cualquier duda manda el código Java; las rutas Java son relativas a `src/main/java/com/example/einvoice/`.
- Las reglas de `AGENTS.md` aplican: textos y commits en español, identificadores en inglés, imports con extensión `.js`, y P0/P1 de revisión.
- Mismos textos de error, `errorCode`, estados HTTP, cabeceras, nombres de propiedades y su orden que Java; los `null` se serializan. Las fechas `OffsetDateTime` con `offsetDateTimeJson`, las `Instant` con `isoInstant` (`src/common/java-time.ts`).
- `tenantId` solo sale de `TenantAccess` en la API y del mensaje en el worker; toda consulta filtra por él. Una suscripción, un aviso o un emisor de otra empresa responde igual que uno inexistente (404).
- El secreto de una suscripción se cifra con `AesGcmSecretCipher` y el contexto `webhook|<tenantId>|<subscriptionId>` (UUID en minúsculas, como los devuelve PostgreSQL), igual que `WebhookSubscriptionService.secretContext`. El secreto en claro solo sale en la respuesta de crear y de rotar.
- Ni el secreto ni la dirección de una suscripción van a logs, auditoría, `outbox`, RabbitMQ, métricas ni a `last_error`. De una excepción imprevista solo se registra y se guarda su tipo.
- Los avisos se envían siempre fuera de transacción; cada cambio de estado de un aviso es una sola sentencia SQL (las de `WebhookRepository.java`, literales). Dos procesos nunca envían el mismo aviso a la vez.
- El emisor se conecta a la IP que devolvió `vet` (nunca vuelve a resolver), no sigue redirecciones, lee solo la línea de estado (512 bytes como mucho) y el plazo `total-timeout` cubre el intento entero.
- `EINVOICE_WEBHOOKS_ENABLED` es `false` por defecto: no se anota, encola ni envía nada, y las rutas que lo exigen responden `409 WEBHOOKS_DISABLED`.
- Las métricas no nombran empresas, personas ni comprobantes: sus etiquetas son estados y colas. Sin `EINVOICE_METRICS_TOKEN` `/actuator/prometheus` responde 404 a todos y no se recalcula nada.
- Dentro de una transacción no se pide otra conexión al pool: se pasa `trx`.
- Sin migraciones nuevas: `webhook_subscriptions`, `webhook_deliveries`, `artifact_integrity` y `taxpayers.production_enabled_at` ya existen.
- Las pruebas de integración necesitan Docker y van sin otras suites en paralelo.
- Fuera de alcance (pasan al plan de E7): `authorizedAt` del SRI con año > 9999, el plazo del worker de `inspectPkcs12` bajo carga, el aviso moderado de `node-forge` y las respuestas del SRI de más de 2 MiB.

## Review Focus

- Un receptor que acepta la conexión y responde a cuentagotas, que manda una línea de estado infinita, que contesta `302` a otra dirección o que presenta un certificado de otro nombre: el intento termina en `total-timeout`, no se sigue nada y el aviso queda en reintento con el texto de Java, nunca en `SENDING` para siempre (Task 3).
- Un nombre que resolvía a una IP pública cuando se registró y ahora resuelve a `127.0.0.1`, `169.254.169.254` o `::ffff:10.0.0.1`: no se conecta y el aviso se reintenta (Tasks 2 y 5).
- Dos réplicas del worker reservan a la vez avisos de una misma empresa con `max-concurrent-per-tenant=2`: nunca hay más de dos en `SENDING` vigentes de esa empresa y los que esperan no gastan intento (Task 5).
- Una cola que aún no existe en RabbitMQ o un broker caído al recalcular las métricas: se publica la lectura anterior, el canal de la aplicación sigue abierto y la API no se entera (Task 10).
- Dos peticiones simultáneas de activación de producción, o de aviso de prueba, sobre el mismo emisor o suscripción: un solo evento de auditoría y un solo aviso de prueba (Tasks 4 y 8).

---

### Task 1: Sondeo de las rutas de E6 en la API Java

**Files:**
- Create: `tools/java-probe/make-cases-e6.mjs`, `tools/java-probe/cases/e6.json` (generado), `test/golden/http/e6.json` (generado)
- Modify: `tools/java-probe/probe.mjs`, `tools/java-probe/probe.d.mts`, `tools/java-probe/run.mjs`, `tools/java-probe/README.md`

**Interfaces:**
- Consumes: `runScenario(send, hooks)`, `runProbes`, `normalize`, `SEEDED_ATTEMPTS`, `SEEDED_ARTIFACTS`, `SEEDED_DELIVERIES` (E4 y E5).
- Produces: `SEEDED_WEBHOOK_DELIVERIES: Array<{ eventType; documentState; status; attemptCount; lastStatus: number | null; lastError: string | null; occurredAt; sentAt; nextAttemptAt }>` (una `SENT` con microsegundos, una `FAILED` de comprobante, una `FAILED` de `webhook.test`, una `PENDING`, una `SENDING`), exportada por `probe.mjs`.
- Produces: `hooks.seedWebhookDeliveries(subscriptionId: string, documentId: string): Promise<void>` y `hooks.seedProductionEvidence(taxpayerId: string): Promise<void>` (certificado vigente y un comprobante `AUTHORIZED` en ambiente `1`). Con ellos, el escenario añade `subscriptionId` (suscripción con los avisos sembrados), `disabledSubscriptionId`, `readyTaxpayerId` (con evidencia) y `bareTaxpayerId` (sin nada).
- Produces: `normalize` sustituye `whsec_<44 base64>` por `whsec_<secret>` y los UUID de suscripciones y avisos creados durante el sondeo por marcadores estables, como ya hace con los de comprobantes.
- Produces: `run.mjs --cases e6` arranca Java con `EINVOICE_WEBHOOKS_ENABLED=true`, sin los interruptores de desarrollo, y `EINVOICE_METRICS_TOKEN=ficha-de-metricas-solo-para-pruebas`. El caso de Prometheus guarda del cuerpo solo las líneas `# HELP einvoice_*`, `# TYPE einvoice_*` y el nombre con etiquetas de cada muestra `einvoice_*` (sin el valor).

Casos (como mínimo):
- `POST /webhooks/subscriptions`: válida con `https://93.184.216.34/x`; sin cuerpo, `{}`, `null`, `[]`, JSON ilegible, `text/plain`; `url` ausente, `""`, `" "`, número, de 2048 y 2049 caracteres; las siete direcciones de `WebhookStrictPolicyIT`; `http://`, `ftp://`, con usuario, con fragmento, con puerto 0 y 65536, acabada en punto, con tilde, con espacio, con `_` en el nombre, IPv6 global y documentación; `eventTypes` ausente, `[]`, 9 elementos, `[null]`, `["document.other"]`, `["DOCUMENT.RECEIVED"]`, repetidos, no lista; `description` de 200 y 201, `" "`; propiedad desconocida; la undécima suscripción (`WEBHOOK_LIMIT_REACHED`); roles `BILLER` y `AUDITOR`; API key; sin autenticación; `Accept` con `q` inválido y `application/json;charset=UTF-8`.
- `GET /webhooks/subscriptions` (orden, `previousSecretExpiresAt` antes y después de rotar), `PUT` (los mismos errores de validación más `enabled` ausente, `"true"`, `1`; apagar con una dirección que ya no se admite; encender), `DELETE`, `POST .../secret`, `POST .../test` (activa, apagada, con una prueba pendiente), cada una con id mal formado, desconocido, ajeno, `BILLER`, sin autenticación, barra final y método no admitido (405 con `Allow`).
- `GET /webhooks/subscriptions/{id}/deliveries` con lo sembrado (orden, fechas, nulos), `page`/`size` por defecto, negativos, `size=101`, texto; `POST /webhooks/deliveries/{id}/retry` sobre cada estado sembrado, uno de prueba, el de una suscripción apagada, uno ajeno, con cuerpo ilegible.
- `GET /taxpayers/{id}/production-readiness` de `readyTaxpayerId` y `bareTaxpayerId` con cada rol; `POST .../production-activation` sin cuerpo, `{}`, `{"sriProductionAuthorized":false}`, `"yes"`, `1`, `null`, propiedad desconocida, sin evidencia, con evidencia (y repetida), como `ADMIN`, ajeno.
- `GET /actuator/prometheus` sin cabecera, con `Bearer` incorrecto, con un token de usuario, con la ficha (estado, `content-type`, `www-authenticate` y las líneas `einvoice_*`).

- [ ] **Step 1: Escribir los casos y generar**

Run: `node tools/java-probe/make-cases-e6.mjs && node tools/java-probe/run.mjs --java-repo "D:/Proyectos Personales/backend-emite-facil" --cases e6`
Expected: código 0; `test/golden/http/e6.json` tiene un resultado por caso y ningún 5xx ni 429.

- [ ] **Step 2: Comprobar que E4 y E5 no cambian**

Run: lo mismo con `--skip-build --cases e4` y `--cases e5`; comparar `results` con los golden actuales y restaurar los archivos.
Expected: `results` idénticos.

- [ ] **Step 3: Commit**

```bash
git add tools test/golden/http
git commit -m "test(tools): sondeo HTTP de la API Java para fijar respuestas de E6"
```

---

### Task 2: Configuración, política de direcciones y firma de los avisos

**Files:**
- Create: `src/webhook/webhook-config.ts`, `src/webhook/webhook-url-policy.ts`, `src/webhook/webhook-signer.ts`, `tools/golden-generator/src/golden/WebhookCases.java`, `test/golden/webhooks.json` (generado)
- Modify: `src/config/app-config.ts`, `tools/golden-generator/run.mjs`, `tools/golden-generator/src/golden/GoldenGenerator.java`, `tools/golden-generator/README.md`, `.env.example`
- Test: `test/golden/webhooks.spec.ts`, `test/unit/webhook/webhook-config.spec.ts`, `test/unit/webhook/webhook-url-policy.spec.ts`, `test/unit/webhook/webhook-signer.spec.ts`, `test/unit/config/app-config.spec.ts`

**Interfaces:**
- Produces: `interface WebhookConfig { enabled; allowInsecureHttp; allowPrivateAddresses: boolean; maxSubscriptions; retryBackoffMs; retryMaxBackoffMs; retryMaxAttempts; sendLeaseMs; connectTimeoutMs; totalTimeoutMs; disableAfterFailures; disableAfterFailingForMs; secretOverlapMs; historyRetentionMs; purgeIntervalMs; maxConcurrentPerTenant; busyDelayMs: number }` y `createWebhookConfig(input: WebhookConfig): WebhookConfig` con las comprobaciones y mensajes de `WebhookProperties.java` (incluido `send-lease debe ser mayor que total-timeout`).
- Produces: `AppConfig.webhooks: WebhookConfig`. Variables: `EINVOICE_WEBHOOKS_ENABLED`, `EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP`, `EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES` (booleanos como el conversor de Spring, igual que `DELIVERY_EMAIL_ENABLED`) y los nombres relajados `EINVOICE_WEBHOOKS_MAX_SUBSCRIPTIONS` (10), `_RETRY_BACKOFF` (30s), `_RETRY_MAX_BACKOFF` (6h), `_RETRY_MAX_ATTEMPTS` (14), `_SEND_LEASE` (2m), `_CONNECT_TIMEOUT` (5s), `_TOTAL_TIMEOUT` (10s), `_DISABLE_AFTER_FAILURES` (100), `_DISABLE_AFTER_FAILING_FOR` (3d), `_SECRET_OVERLAP` (24h), `_HISTORY_RETENTION` (90d), `_PURGE_INTERVAL_MS` (3600000), `_MAX_CONCURRENT_PER_TENANT` (2), `_BUSY_DELAY` (5s); duraciones con `parseDuration` (`src/config/durations.ts`).
- Produces: `class WebhookUrlException extends Error { readonly temporary: boolean }`; `interface ParsedWebhookUrl { scheme: 'http' | 'https'; host: string; port: number; rawPath: string; rawQuery: string | null }`; `type Resolver = (host: string) => Promise<string[]>`; `class WebhookUrlPolicy { constructor(allowInsecureHttp: boolean, allowPrivateAddresses: boolean, resolver?: Resolver); parse(url: string | null): ParsedWebhookUrl; vet(url: ParsedWebhookUrl): Promise<string>; static isPublic(address: string): boolean }`. `MAX_URL_LENGTH = 2048`. El resolvedor por defecto es `dns.promises.lookup(host, { all: true, verbatim: true })`; un literal IP no consulta DNS. `parse` reproduce `java.net.URI` en lo que la política mira (servidor nulo con `_`, `userInfo`, fragmento, puerto); las reglas exactas las fija el golden.
- Produces: `newWebhookSecret(): string` (`whsec_` + Base64 de 32 bytes aleatorios), `webhookKey(secret: string): Buffer` (lanza `Error('El secreto no tiene el formato esperado')`) y `signWebhook(key: Buffer, id: string, timestampSeconds: number, body: Buffer): string` (`v1,<base64>`), como `WebhookSigner.java`.

Familia `webhooks` del generador: `urls` (al menos 120: las de `WebhookUrlPolicyTest`, las del Task 1, IDN, `%` mal formado, mayúsculas en el esquema, `[` sin cerrar, puerto vacío, ruta vacía con consulta) con el resultado de `parse` (servidor, puerto, ruta y consulta crudas o el mensaje); `addresses` (IPv4 e IPv6 de cada rango de `isPublicV4` e `isPublic`, sus bordes, y mapeadas `::ffff:`) con `isPublic`; `signatures` (clave, id, tiempo y cuerpo fijos, incluido cuerpo vacío y no ASCII); `bodies` (el cuerpo de un aviso de comprobante autorizado, devuelto, sin autorización y de prueba, escritos con el `JsonMapper` de la aplicación y fechas con y sin nanosegundos).

- [ ] **Step 1: Añadir la familia `webhooks` y generarla**

Run: `node tools/golden-generator/run.mjs --java-repo "D:/Proyectos Personales/backend-emite-facil" --only webhooks`
Expected: código 0; solo aparece `webhooks.json`.

- [ ] **Step 2: Escribir las pruebas que fallan**

`webhooks.spec.ts`: cada caso de `urls`, `addresses` y `signatures` da lo mismo que Java. Unitarias: las de `WebhookUrlPolicyTest.java` y `WebhookSignerTest.java` traducidas; `vet` con un resolvedor que devuelve `['93.184.216.34', '10.0.0.1']` rechaza; que lanza `ENOTFOUND` da `temporary = true`; con `allowPrivateAddresses` devuelve la primera. `webhook-config.spec.ts`: cada mensaje de error de `WebhookProperties`. `app-config.spec.ts`: valores por defecto y un `EINVOICE_WEBHOOKS_ENABLED=quizá` que detiene el arranque.

- [ ] **Step 3: Ejecutar y comprobar que fallan**

Run: `npx vitest run test/golden/webhooks.spec.ts test/unit/webhook test/unit/config/app-config.spec.ts`
Expected: FAIL.

- [ ] **Step 4: Implementar**

- [ ] **Step 5: Ejecutar las pruebas del Step 3, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src test tools .env.example
git commit -m "feat(webhook): configuración, política de direcciones y firma de los avisos como Java"
```

---

### Task 3: Emisor HTTP de los avisos

**Files:**
- Create: `src/webhook/webhook-sender.ts`, `test/support/webhook-receiver-stub.ts`
- Test: `test/unit/webhook/webhook-sender.spec.ts`

**Interfaces:**
- Consumes: `ParsedWebhookUrl` (Task 2).
- Produces: `interface SendResult { status: number; error: string | null }`, `delivered(result: SendResult): boolean` (2xx) y `class WebhookSender { constructor(connectTimeoutMs: number, totalTimeoutMs: number, tlsOptions?: tls.ConnectionOptions); send(url: ParsedWebhookUrl, address: string, headers: ReadonlyArray<[string, string]>, body: Buffer): Promise<SendResult> }`. Nunca rechaza por un fallo de red: lo devuelve con los textos de `WebhookSender.java` (`El receptor no respondió a tiempo`, `No se pudo establecer una conexión segura con el receptor (certificado o TLS)`, `No se pudo conectar con el receptor`, `El receptor respondió algo que no es HTTP`).
- Produces: la cabecera de la petición byte a byte como `head()` de Java (`POST`, `Host` con puerto solo si no es el de defecto, `User-Agent: einvoice-webhooks/1`, `Accept: */*`, `Connection: close`, `Content-Length`, y luego las cabeceras dadas en orden).
- Produces: `WebhookReceiverStub` (port de `support/WebhookReceiverStub.java`): servidor HTTP local que guarda cada petición (cabeceras y cuerpo), responde con el estado que se le programe por petición, puede tardar o colgarse, y `requests(): Promise<ReceivedWebhook[]>`.

TLS con `tls.connect({ socket, servername, ...tlsOptions })` sobre el socket ya conectado a `address`; `servername` solo si el servidor no es un literal IP (`IP_LITERAL` de Java), y la identidad del certificado se comprueba contra el nombre de la URL. Un solo temporizador de `totalTimeoutMs` destruye el socket; la línea de estado se lee byte a byte hasta `\n` o 512 bytes y se compara con `HTTP/1\.[01] ([1-5][0-9]{2})(?: .*)?`.

- [ ] **Step 1: Escribir las pruebas que fallan**

Las de `WebhookSenderTest.java` traducidas (con un servidor `net` y uno `tls` locales con el certificado de prueba), más: un receptor que manda un byte por segundo termina en `totalTimeoutMs` (+250 ms) con `El receptor no respondió a tiempo`; una línea de estado de 10 000 bytes sin `\n` da `algo que no es HTTP` sin leer más de 512; `302` con `Location` da `{ status: 302 }` y no hay segunda conexión; certificado de otro nombre da el texto de TLS; el puerto cerrado da `No se pudo conectar`; la petición escrita es igual a la esperada byte a byte.

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run test/unit/webhook/webhook-sender.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar la prueba del Step 2, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test
git commit -m "feat(webhook): envío por socket a la dirección comprobada, sin redirecciones y con plazo total"
```

---

### Task 4: Suscripciones

**Files:**
- Create: `src/webhook/webhook-subscription.service.ts`, `src/webhook/webhook.controller.ts`, `src/webhook/webhook.dto.ts`, `src/webhook/webhook.module.ts`
- Modify: `src/app.module.ts`, `src/common/error-codes.ts` (falta `WEBHOOK_TEST_PENDING`)
- Test: `test/integration/webhook/webhook-subscription-api.int.spec.ts`, `test/integration/webhook/webhook-strict-policy.int.spec.ts`, `test/integration/webhook/webhooks-disabled.int.spec.ts`

**Interfaces:**
- Consumes: `WebhookConfig`, `WebhookUrlPolicy`, `newWebhookSecret` (Task 2); `AesGcmSecretCipher` (`SECRET_CIPHER`), `AuditLog.recordFor`, `TenantAccess.requireWrite`, `pageRequest`.
- Produces: `webhookSecretContext(tenantId: string, subscriptionId: string): Buffer`, `WEBHOOK_EVENT_TYPES`, `TEST_EVENT = 'webhook.test'`, `DISABLED_MANUALLY = 'MANUAL'`, `DISABLED_BY_FAILURES = 'TOO_MANY_FAILURES'`.
- Produces: `class WebhookSubscriptionService` con `create(access, url, eventTypes, description)`, `list(access)`, `update(access, id, url, eventTypes, description, enabled)`, `delete(access, id)`, `rotate(access, id)`, `deliveries(access, subscriptionId, page, size)`, `requestTest(access, subscriptionId)` y `retry(access, deliveryId)`, con las vistas `Subscription`, `Created`, `RotatedSecret` y `Delivery` (mismas propiedades y orden que los `record` de Java) y el SQL de `WebhookSubscriptionService.java`. La dirección se comprueba (`parse` + `vet`) antes de abrir la transacción.
- Produces: `WebhookController` en `/webhooks` con las ocho rutas de `WebhookController.java` y sus estados (`201`, `204`, `202`); DTO con las restricciones de los `record` y el patrón `document\.(received|authorized|rejected|delivered)`; `retry` y `test` en `BODYLESS_ROUTES`.
- Produces: `WebhookModule` (importa `DatabaseModule`, `BillingModule`, `CertificateModule`, `ComplianceModule`, `TenancyModule`) que exporta lo que usan las Tasks 5 a 7.

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `WebhookSubscriptionApiIT` (todas), `WebhookStrictPolicyIT` y la parte de API de `WebhooksDisabledIT`. Además: el secreto guardado se descifra con el contexto de la suscripción y no con el de otra; ningún evento de `audit_events` contiene la dirección ni `whsec_`; dos `POST .../test` simultáneos dejan un aviso de prueba y un `409 WEBHOOK_TEST_PENDING`; dos altas simultáneas con 9 existentes dejan 10, no 11; el `vet` no retiene conexión (con un resolvedor lento de 2 s y un pool de 1, otra petición responde mientras tanto, como `theAddressIsLookedUpOutsideAnyTransaction`).

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run --project integration test/integration/webhook`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, añadir `'e6'` a `casesName` y a la lista de `test/integration/java-probes.int.spec.ts` y comparar con `test/golden/http/e6.json` (los casos de producción y Prometheus fallan hasta las Tasks 8 y 10: se marcan con `it.fails` y se desmarcan allí), `npm test`, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test
git commit -m "feat(webhook): suscripciones con secreto cifrado, rotación, prueba y auditoría"
```

---

### Task 5: Registro y envío de los avisos

**Files:**
- Create: `src/webhook/sql-webhook-recorder.ts`, `src/webhook/webhook.repository.ts`, `src/webhook/webhook-delivery.service.ts`
- Modify: `src/orchestration/orchestration.module.ts`, `src/orchestration/webhook-recorder.ts` (fuera `NoWebhooks`), `src/webhook/webhook.module.ts`
- Test: `test/integration/webhook/webhook-delivery.int.spec.ts`, `test/integration/webhook/webhook-fairness.int.spec.ts`, `test/integration/webhook/webhooks-disabled.int.spec.ts`, `test/support/webhook-scenario.ts`

**Interfaces:**
- Consumes: `WebhookRecorder` y `WEBHOOK_RECORDER` (E4); `WebhookSender`, `delivered` (Task 3); `WebhookUrlPolicy`, `webhookKey`, `signWebhook` (Task 2); `webhookSecretContext`, `TEST_EVENT`, `DISABLED_BY_FAILURES` (Task 4); `retryDelayMs`; `offsetDateTimeJson`.
- Produces: `SqlWebhookRecorder implements WebhookRecorder` (SQL de `WebhookRecorder.java`, exige `trx.isTransaction`), provisto como `WEBHOOK_RECORDER` por `WebhookModule`; `OrchestrationModule` y `DeliveryModule` lo reciben de ahí.
- Produces: `class WebhookRepository` con `pending(db, tenantId, documentId, leaseMs)`, `pendingTests(db, tenantId, subscriptionId, leaseMs)`, `claim(db, deliveryId, leaseMs, maxPerTenant, busyDelayMs): Promise<Claim | null>` (transacción propia; `pg_advisory_xact_lock(1464156747, hashtext(tenant))`, el espacio `0x5745424B` de Java), `markSent`, `markRetry`, `markFailed`, `target`, `document`, `recordSuccess`, `recordFailure(db, subscriptionId, disableAfter, failingForMs): Promise<boolean>`.
- Produces: `class WebhookDeliveryService { process(tenantId, documentId): Promise<number>; processTests(tenantId, subscriptionId): Promise<number> }` con las ramas de `WebhookDeliveryService.java` (los dos tipos de fallo, `ourFault`, prueba que se intenta una vez). El cuerpo y las cabeceras son los del golden `bodies` (Task 2); con secreto anterior vigente, la firma lleva las dos separadas por un espacio. `occurredAt` y `authorizedAt` en UTC sin fracción (`2026-01-01T00:00:00Z`).

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `WebhookDeliveryIT` (todas, con `WebhookReceiverStub` y un resolvedor de prueba), `WebhookFairnessIT` y la parte de registro y envío de `WebhooksDisabledIT`. Además: un nombre que resolvía a público y pasa a `127.0.0.1` no recibe conexión y el aviso queda `PENDING` con `retry_after`; el cuerpo recibido es igual byte a byte al del golden `bodies` con los mismos datos; ningún log del envío contiene la dirección (capturar la salida del logger).

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run --project integration test/integration/webhook/webhook-delivery.int.spec.ts test/integration/webhook/webhook-fairness.int.spec.ts test/integration/webhook/webhooks-disabled.int.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, las de `test/integration/orchestration` y `test/integration/delivery` (siguen pasando con el registro real), `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test
git commit -m "feat(webhook): avisos anotados con el cambio de estado y enviados con reserva, reintentos y reparto por empresa"
```

---

### Task 6: Consumidor, atrasados y purga del historial

**Files:**
- Create: `src/webhook/webhook-worker.ts`, `src/webhook/due-webhook-scheduler.ts`, `src/webhook/webhook-history-purge.ts`
- Modify: `src/orchestration/worker-schedule.ts`, `src/orchestration/worker.module.ts`
- Test: `test/integration/webhook/due-webhook-scheduler.int.spec.ts`, `test/integration/webhook/webhook-routing.int.spec.ts`, `test/integration/webhook/webhook-history-purge.int.spec.ts`, `test/unit/orchestration/worker-schedule.spec.ts`

**Interfaces:**
- Consumes: `QueueConsumer`, `WEBHOOK_QUEUE`, `REDELIVERY_LEASE_MS`, `OutboxWriter.write`, `FixedDelayScheduler` (E4/E5); `WebhookDeliveryService` (Task 5).
- Produces: `WEBHOOK_DUE = 'WEBHOOK_DUE'`, `WEBHOOK_TEST = 'WEBHOOK_TEST'`; `class DueWebhookScheduler { enqueueDue(): Promise<number> }` (lote de 100, un evento por comprobante o por suscripción de prueba, identificadores `documentId` o `subscriptionId`); `class WebhookWorker extends QueueConsumer` (con `WEBHOOK_TEST` llama a `processTests` con el agregado como suscripción); `class WebhookHistoryPurge { purge(): Promise<number> }` (lotes de 1000 hasta que uno salga corto).
- Produces: `WorkerSchedule` recibe `DueWebhookScheduler` y lo llama entre las entregas y el relay en su propio `try` (`No se pudieron encolar los avisos vencidos: …`); `WorkerModule` registra `WebhookWorker` y la tarea `webhook-purge` con `initialDelayMs` e `intervalMs` = `purgeIntervalMs`.

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `DueWebhookSchedulerIT`, `WebhookRoutingIT`, `WebhookHistoryPurgeIT`, la parte de cola de `WebhookTestIT` (`aDueTestGoesBackToTheQueueAsATestEvent`) y `WorkerScheduleTest` (un fallo del planificador de avisos no impide el relay).

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run test/unit/orchestration/worker-schedule.spec.ts && npx vitest run --project integration test/integration/webhook`
Expected: FAIL en las nuevas.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test
git commit -m "feat(webhook): consumidor de avisos, recogida de vencidos y purga del historial"
```

---

### Task 7: Historial, reintento y prueba de punta a punta

**Files:**
- Test: `test/integration/webhook/webhook-delivery-api.int.spec.ts`, `test/integration/webhook/webhook-test.int.spec.ts`, `test/integration/java-probes.int.spec.ts`

**Interfaces:**
- Consumes: todo lo de las Tasks 4 a 6, con el worker encendido (`startTestApp(stack, { EINVOICE_WORKER_ENABLED: 'true', EINVOICE_WEBHOOKS_ENABLED: 'true', EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP: 'true', EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES: 'true' })`, como `AbstractWebhookIT`).

- [ ] **Step 1: Escribir las pruebas**

Traducir `WebhookDeliveryApiIT` y `WebhookTestIT` (todas): el aviso de prueba llega firmado y sin comprobante, se intenta una vez, no cuenta para la suscripción; un aviso reintentado sale con el mismo `webhook-id`. Los casos de webhooks de `e6.json` en `java-probes.int.spec.ts` pasan todos.

- [ ] **Step 2: Ejecutar, corregir lo que difiera y volver a ejecutar**

Run: `npx vitest run --project integration test/integration/webhook test/integration/java-probes.int.spec.ts`
Expected: PASS; si una diferencia con Java no se puede eliminar, se anota en `docs/route-inventory.md` ("Diferencias") con su motivo.

- [ ] **Step 3: Commit**

```bash
git add src test docs
git commit -m "test(webhook): historial, reintento y aviso de prueba como Java"
```

---

### Task 8: Activación de producción

**Files:**
- Create: `src/compliance/production-activation.ts`, `src/compliance/production-activation.controller.ts`, `src/compliance/production-activation.module.ts`
- Modify: `src/app.module.ts`, `src/taxpayer/taxpayer.service.ts`
- Test: `test/integration/compliance/production-activation.int.spec.ts`

**Interfaces:**
- Consumes: `AuditLog.recordFor`, `TenantAccess.requireOwner`, `SriConfig` (`config.sri`, `enabled('2')`), `isoInstant`.
- Produces: `interface Readiness { certificateValidUntil: string | null; authorizedTestDocuments: number; transmissionOpen: boolean; activatedAt: string | null; missing: string[] }` (orden de propiedades de Java; fechas con `isoInstant`), `class ProductionActivation { readiness(access, taxpayerId); activate(access, taxpayerId, sriProductionAuthorized: boolean) }` con el SQL, los `FieldError` y los textos de `ProductionActivation.java`.
- Produces: `ProductionActivationController` en `/taxpayers/:id` con `GET production-readiness` y `POST production-activation` (cuerpo obligatorio con `sriProductionAuthorized` opcional, como el `record` de Java; lo que admita como booleano lo fija el golden).
- Produces: `TaxpayerService` escribe `productionEnabledAt` con `isoInstant` en vez de `toISOString` (pendiente de E2).

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `ProductionActivationIT` (todas, incluidas `theDatabaseRefusesProductionWithoutActivation` y `aProductionDocumentOfANonActivatedTaxpayerIsNotTransmitted`). Además: dos activaciones simultáneas con evidencia dejan un solo `TAXPAYER_PRODUCTION_ENABLED`; un `productionEnabledAt` con microsegundos sale como lo escribe Jackson (golden de E2 y E6).

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run --project integration test/integration/compliance`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, los casos de producción de `e6.json` en `java-probes.int.spec.ts`, los de `e2.json` (emisores), `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test
git commit -m "feat(compliance): preparación y activación de producción de un emisor"
```

---

### Task 9: Verificación de integridad de los artefactos

**Files:**
- Create: `src/storage/artifact-integrity-verifier.ts`
- Modify: `src/storage/storage.module.ts`, `src/orchestration/worker.module.ts`, `src/config/app-config.ts`, `.env.example`
- Test: `test/integration/storage/artifact-integrity.int.spec.ts`, `test/unit/config/app-config.spec.ts`

**Interfaces:**
- Consumes: `METRICS_REGISTRY`, `FixedDelayScheduler`.
- Produces: `AppConfig.integrity: { batchSize: number; intervalMs: number; initialDelayMs: number }` (`EINVOICE_INTEGRITY_BATCH_SIZE` 2000, `EINVOICE_INTEGRITY_INTERVAL_MS` 900000, `EINVOICE_INTEGRITY_INITIAL_DELAY_MS` 60000).
- Produces: `class ArtifactIntegrityVerifier { constructor(db, registry: Registry); verifyNext(limit: number): Promise<{ checked: number; corrupt: number }> }` con el SQL de `ArtifactIntegrityVerifier.java` (la huella se calcula en la base) y los gauges `einvoice_artifacts_unverified` y `einvoice_artifacts_unverified_oldest_seconds` registrados en toda instancia; el log de un artefacto alterado lleva solo `artefacto`, `documento` y `tipo`.
- Produces: tarea `artifact-integrity` en `WorkerModule` (solo worker), con su propio `try` y los mensajes de `IntegritySchedule.java`.

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `ArtifactIntegrityIT` (todas). `aLongPassCannotHoldUpTheRestOfTheScheduledWork`: con una pasada que tarda 3 s (consulta con `pg_sleep` inyectada), el latido del worker sigue corriendo a su ritmo.

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run --project integration test/integration/storage/artifact-integrity.int.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, `npm test`, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test .env.example
git commit -m "feat(storage): verificación periódica de la huella de los artefactos"
```

---

### Task 10: Métricas de operación y endpoint Prometheus

**Files:**
- Create: `src/observability/operational-metrics.ts`, `src/observability/prometheus.controller.ts`, `src/observability/metrics-token.middleware.ts`
- Modify: `src/observability/metrics.ts`, `src/bootstrap.ts` (orden de middlewares), `src/identity/authentication.middleware.ts` (deja pasar `/actuator/prometheus`, que guarda su propia puerta), `src/config/app-config.ts`, `src/observability/logging.ts`, `.env.example`
- Test: `test/integration/observability/operational-metrics.int.spec.ts`, `test/integration/observability/metrics-over-http.int.spec.ts`, `test/unit/observability/logging.spec.ts`

**Interfaces:**
- Consumes: `METRICS_REGISTRY`, `RabbitConnection`, la lista de colas de `messaging.ts`, `config.metricsToken`, `FixedDelayScheduler`.
- Produces: `AppConfig.metricsRefreshIntervalMs` (`EINVOICE_METRICS_REFRESH_INTERVAL_MS`, 30000).
- Produces: `class OperationalMetrics { constructor(db, rabbit: RabbitConnection, registry: Registry); refresh(): Promise<void> }` con los gauges, etiquetas, descripciones y consultas de `OperationalMetrics.java` (nombres Prometheus: `einvoice_documents`, `einvoice_documents_oldest_seconds`, `einvoice_deliveries`, `einvoice_webhooks`, `einvoice_webhooks_disabled`, `einvoice_queue_messages`, `einvoice_outbox_pending`, `einvoice_outbox_oldest_seconds`, `einvoice_certificates_expiring`, `einvoice_artifacts_corrupt`). Una lectura de la base a medias no sustituye a la anterior; el tamaño de las colas se lee en un canal propio y desechable (`checkQueue` cierra el canal si la cola no existe: entonces vale 0).
- Produces: tarea `operational-metrics` en toda instancia (no solo worker), registrada solo si hay ficha.
- Produces: `metricsTokenMiddleware` para `GET /actuator/prometheus`, antes de la autenticación de la API: sin ficha, 404 sin cuerpo; ficha distinta, 401 con `WWW-Authenticate: Bearer`; comparación en tiempo constante (`crypto.timingSafeEqual` sobre longitudes iguales). `PrometheusController` responde `registry.metrics()` con el `Content-Type` del golden.
- Produces: en `logging.ts`, `censor` deja de copiar cada elemento y conserva el prototipo (pendiente de E6).

- [ ] **Step 1: Escribir las pruebas que fallan**

Traducir `OperationalMetricsIT` (todas, incluida `everyAlertRuleNamesAMetricThatExists` sobre `infra/observability/prometheus-alerts.yml`), `MetricsAbsentOverHttpIT` y de `MetricsOverHttpIT` las que no dependen de mover la ruta base (NestJS no tiene `management.endpoints.web.base-path`: se anota en "Diferencias"). Además: las líneas `# HELP`/`# TYPE einvoice_*` y los nombres con etiquetas son los del golden de la Task 1 (sin comparar valores); con RabbitMQ parado, `refresh` conserva los tamaños de cola anteriores y una petición a la API después responde; una cola borrada da 0 y la siguiente publicación del relay funciona. `logging.spec.ts`: `censor` de un `Error` con `cause` conserva `instanceof Error`.

- [ ] **Step 2: Ejecutar y comprobar que fallan**

Run: `npx vitest run test/unit/observability && npx vitest run --project integration test/integration/observability`
Expected: FAIL.

- [ ] **Step 3: Implementar**

- [ ] **Step 4: Ejecutar las pruebas del Step 2, los casos de Prometheus de `e6.json`, `npm test`, `npm run lint && npm run typecheck`**

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src test .env.example docs
git commit -m "feat(observability): métricas de operación en /actuator/prometheus con ficha propia"
```

---

### Task 11: Contrato, bitácora inmutable y rutas completas

**Files:**
- Create: `test/integration/openapi-contract.int.spec.ts`, `test/integration/compliance/audit-immutability.int.spec.ts`
- Modify: `docs/route-inventory.md`

**Interfaces:**
- Consumes: la aplicación completa (`createApp`), `contracts/openapi.yaml`, `test/golden/http/e2.json` a `e6.json`.

`openapi-contract.int.spec.ts` traduce `OpenApiContractIT`: (1) las rutas que NestJS sirve bajo `/api/v1` (leídas del `RoutesResolver`/`HttpAdapter` de la app, con `{param}` normalizado) son exactamente las del contrato; (2) toda operación no pública declara `401` y solo `/auth/*` tiene `security: []`; (3) ninguna operación que exige persona (los manejadores con un parámetro `@CurrentUser()` de `src/identity/current-user.guard.ts`; se leen con `Reflect.getMetadata(ROUTE_ARGS_METADATA, …)` de `@nestjs/common/constants`) anuncia `apiKey`. Además, lo que pide el spec: cada respuesta JSON 2xx de los golden `e2`–`e6` valida contra el esquema de su operación (validador mínimo sobre `yaml`: tipos, `required`, `properties`, `items`, `nullable`/`type: [.., 'null']`, `$ref`, `enum`, `format: uuid|date-time`), y cada error contra `ProblemDetail` con sus propiedades en el orden de Spring.

- [ ] **Step 1: Escribir las pruebas**

`audit-immutability.int.spec.ts` traduce `AuditImmutabilityIT`: las seis sentencias fallan con `solo inserción` y los recuentos no cambian.

- [ ] **Step 2: Ejecutar, corregir lo que difiera y volver a ejecutar**

Run: `npx vitest run --project integration test/integration/openapi-contract.int.spec.ts test/integration/compliance`
Expected: PASS; una discrepancia del contrato con Java (no con NestJS) se anota en "Diferencias" y el contrato no se toca.

- [ ] **Step 3: Actualizar `docs/route-inventory.md`**

Las 10 rutas de E6 pasan a portadas: 60 de 60.

- [ ] **Step 4: Commit**

```bash
git add test docs
git commit -m "test(contract): las 60 rutas y sus respuestas cumplen openapi.yaml y la bitácora solo crece"
```

---

### Task 12: Datos de Java y documentación

**Files:**
- Modify: `test/integration/identity/java-compat.int.spec.ts`, `README.md`, `docs/05-electronic-document-flow.md`, `docs/09-error-handling.md`, `docs/10-security.md`, `docs/11-api-specification.md`, `docs/15-produccion.md`, `docs/DEVELOPMENT.md` donde describan Java

**Interfaces:**
- Consumes: todo lo anterior.

En `java-compat.int.spec.ts`, sobre la base que creó Java: una suscripción creada por Java se lista, su secreto se descifra y firma un aviso que un receptor verifica con el secreto que Java entregó (si el dump no tiene ninguna, se regenera el dump con una, con `tools/` como en E1); un emisor de Java consulta su preparación para producción.

Documentación: webhooks, activación de producción, integridad y métricas descritos para NestJS; variables nuevas en `docs/DEVELOPMENT.md` y `.env.example`; README con el estado E6; en "Diferencias" de `docs/route-inventory.md` lo que E6 deje distinto de Java (métricas de JVM y `http_server_requests` que Micrometer añade y NestJS no, ruta base de los puntos de operación fija).

- [ ] **Step 1: Escribir las pruebas de datos de Java y ejecutarlas**

Run: `npx vitest run --project integration test/integration/identity/java-compat.int.spec.ts`
Expected: PASS.

- [ ] **Step 2: Actualizar la documentación**

- [ ] **Step 3: Ejecutar toda la suite**

Run: `npm run lint && npm run typecheck && npm test && npm run build && npm run test:integration && npm audit --omit=dev --audit-level=high`
Expected: todo pasa.

- [ ] **Step 4: Commit**

```bash
git add test README.md docs .env.example
git commit -m "test(e6): datos de Java con avisos y producción y documentación de la etapa"
```
