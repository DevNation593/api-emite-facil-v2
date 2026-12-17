# Procesamiento sin worker continuo (solo Vercel) — plan de implementación

> **Para agentes:** SUB-SKILL OBLIGATORIA: usar superpowers:subagent-driven-development o superpowers:executing-plans
> para ejecutar este plan tarea por tarea. Los pasos usan casillas (`- [ ]`).

**Objetivo:** que la API desplegada solo en Vercel lleve cada comprobante hasta su estado final ante el SRI, y haga
entregas, avisos y tareas periódicas, sin worker continuo ni RabbitMQ.

**Arquitectura:** un despachador en proceso reclama eventos del `outbox` con `SKIP LOCKED` y llama directamente a los
manejadores que hoy consumen RabbitMQ. Lo ponen en marcha un tick interno con secreto, que Supabase llama cada minuto
con `pg_cron`, y un trabajo en segundo plano (`waitUntil`) tras cada petición que escribe en el outbox. Las tareas
periódicas se reclaman en una tabla nueva. El modo con worker y RabbitMQ queda igual.

**Tecnología:** Node 24, TypeScript 6, NestJS 12 (ESM), Kysely + pg, ioredis, Vitest + Testcontainers,
`@vercel/functions` (nueva).

**Spec:** `docs/superpowers/specs/2026-12-16-vercel-sin-worker-design.md`

## Restricciones globales

- Documentación, comentarios, mensajes y commits en español; identificadores en inglés. Commits `tipo(ámbito): …`.
  Sin línea de coautor.
- Imports relativos con extensión `.js` (ESM).
- Ninguna transacción abierta durante una llamada al SRI, SMTP, bucket o webhook.
- El secreto del tick no aparece en logs, respuestas, auditoría ni outbox.
- Las respuestas de los `POST` de emisión, reintento, entrega y aviso de prueba no cambian: `npm test` (golden) pasa sin
  tocar `test/golden/`.
- Valores fijados por el spec: presupuesto del tick 45 000 ms (`EINVOICE_TICK_BUDGET_MS`), intento en segundo plano
  50 000 ms (`EINVOICE_INLINE_BUDGET_MS`), secreto `EINVOICE_TICK_SECRET` de al menos 32 caracteres, 10 intentos
  fallidos por minuto y cliente, 30 llamadas válidas por minuto, `maxDuration` de 60 s, `DB_POOL_SIZE` 1 por defecto con
  `VERCEL=1`, ruta `POST /api/v1/internal/tick`, migración `V23`.
- Modo tick = secreto válido (`EINVOICE_TICK_SECRET`). En Vercel va con `EINVOICE_WORKER_ENABLED=false`; los dos a la
  vez se permiten (el reclamo con `SKIP LOCKED` evita trabajo doble). Sin secreto, todo funciona como hoy.

## Puntos de revisión

1. Vercel corta la función a mitad de una llamada al SRI: el comprobante queda en `SENDING`; al vencer el plazo de envío,
   el siguiente tick debe consultar la autorización y no reenviar a recepción. Prueba en la tarea 5.
2. Un intento en segundo plano y un tick a la vez sobre el mismo comprobante: una sola recepción en el SRI simulado.
   Prueba en la tarea 7.
3. Cabecera `Authorization` rara (`bearer` en minúsculas, sin esquema, secreto de otra longitud): 401, sin excepción
   de `timingSafeEqual` por longitudes distintas. Prueba en la tarea 6.
4. Un evento del outbox cuyo documento ya no existe (`ApiException`) no detiene el resto del lote. Prueba en la tarea 4.
5. `EINVOICE_WORKER_ENABLED=true` sin `RABBITMQ_URL`: la app no arranca, con un mensaje que nombra la variable. Prueba
   en la tarea 1.

---

### Tarea 1: Configuración del modo tick, RabbitMQ opcional y conexiones en Vercel

**Archivos:**
- Modificar: `src/config/app-config.ts`, `src/infrastructure/rabbit.module.ts`, `src/database/database.module.ts`,
  `src/observability/health.controller.ts`
- Pruebas: `test/unit/config/app-config.spec.ts`, `test/unit/database/database-module.spec.ts` (crear si no existe)

**Interfaces:**
- Produce en `AppConfig`:
  - `rabbit: RabbitUrlParts | null` (el tipo que hoy devuelve `parseRabbitUrl`);
  - `tick: { secret: string | null; budgetMs: number; inlineBudgetMs: number }`;
  - `database.searchPathFromRole: boolean`.
- Produce `tickMode(config: AppConfig): boolean` en `src/config/app-config.ts`: `config.tick.secret !== null`.

- [ ] **Paso 1: Pruebas que fallan** en `app-config.spec.ts`:
  - `RABBITMQ_URL ausente con EINVOICE_WORKER_ENABLED=false` → `config.rabbit === null`.
  - `RABBITMQ_URL ausente con worker activo` → `toThrow(/RABBITMQ_URL/)`.
  - `EINVOICE_TICK_SECRET` de 31 caracteres → `config.tick.secret === null`; de 32 → el valor.
  - Por defecto `tick.budgetMs === 45_000` y `tick.inlineBudgetMs === 50_000`.
  - `VERCEL=1` sin `DB_POOL_SIZE` → `database.poolSize === 1`; con `DB_POOL_SIZE=4` → 4; sin `VERCEL` → 5.
  - Modo tick con `SRI_CONNECT_TIMEOUT=10s` y `SRI_READ_TIMEOUT=60s` → `toThrow(/EINVOICE_TICK_BUDGET_MS/)`; con `5s` y
    `20s` → no lanza.
  - `EINVOICE_DB_SEARCH_PATH_FROM_ROLE=true` → `database.searchPathFromRole === true`; por defecto `false`.
- [ ] **Paso 2:** `npx vitest run test/unit/config/app-config.spec.ts` → FALLA.
- [ ] **Paso 3: Implementar** en `loadConfig`. `RABBITMQ_URL` solo es obligatoria con el worker activo. La validación
  del modo tick exige `sri.connectTimeoutMs + sri.readTimeoutMs < tick.budgetMs` y nombra las tres variables en el
  mensaje. Un secreto corto no lanza: lo avisa el módulo del tick (tarea 6).
- [ ] **Paso 4: Pruebas que fallan para la base:** `createDatabase` con `schema: 'einvoice'` y `searchPathFromRole:
  true` no registra el manejador `connect`; sin la opción sí (`pool.listenerCount('connect')`). Para poder comprobarlo,
  exportar `createPool(config): pg.Pool` y hacer que `createDatabase` lo use.
- [ ] **Paso 5: Implementar** la opción en `database.module.ts`. En `RabbitConnection`, con `config.rabbit === null`,
  `ensureOpen()` y `channel()` lanzan `new Error('RabbitMQ no está configurado (RABBITMQ_URL)')`. En la sonda de salud,
  el componente `rabbit` no se incluye cuando `config.rabbit === null`.
- [ ] **Paso 6:** `npm run typecheck && npx vitest run test/unit/config test/unit/database` → PASA.
- [ ] **Paso 7: Commit** `feat(config): modo tick, RabbitMQ opcional sin worker y conexiones para Vercel`.

### Tarea 2: Migración V23 y reclamo de tareas periódicas

**Archivos:**
- Crear: `db/migration/V23__scheduled_task_runs.sql`, `src/orchestration/scheduled-task-runs.ts`
- Modificar: `src/database/schema.ts` (tipo de la tabla, como el resto)
- Pruebas: `test/integration/orchestration/scheduled-task-runs.int.spec.ts`

**Interfaces:**
- Tabla: `scheduled_task_runs (name varchar(60) PRIMARY KEY, last_completed_at timestamptz, claimed_until timestamptz,
  cursor text)`.
- Produce `class ScheduledTaskRuns`, construido con `(db: Kysely<DB>)`:
  - `claim(name: string, intervalMs: number, leaseMs: number): Promise<{ cursor: string | null } | null>`. Inserta la
    fila si falta (`ON CONFLICT DO NOTHING`). La reclama con un único `UPDATE … RETURNING` si no está reclamada (o venció
    su `claimed_until`) y además tiene `cursor` pendiente, nunca se completó o `last_completed_at <= now() - intervalo`.
    Fija `claimed_until = now() + lease`.
  - `finish(name: string, cursor: string | null): Promise<void>`. Con `null` marca la pasada como completa
    (`last_completed_at = now()`, `cursor = null`); con un valor, guarda el cursor sin completar. En ambos casos libera
    `claimed_until`.

- [ ] **Paso 1: Pruebas que fallan** (Testcontainers, `startStack`):
  - el primer `claim('t', 60_000, 10_000)` devuelve `{ cursor: null }` y el segundo, inmediato, `null`;
  - tras `finish('t', null)`, otro `claim` devuelve `null` hasta que se cumple el intervalo (adelantar
    `last_completed_at` con SQL);
  - tras `finish('t', 'k1')`, el siguiente `claim` devuelve `{ cursor: 'k1' }` aunque no se haya cumplido el intervalo;
  - dos `claim` concurrentes (`Promise.all`) → exactamente uno no nulo;
  - un reclamo con `claimed_until` vencido se puede volver a reclamar.
- [ ] **Paso 2:** `npx vitest run --project integration test/integration/orchestration/scheduled-task-runs.int.spec.ts` → FALLA.
- [ ] **Paso 3: Implementar** la migración (comentario de cabecera en español, como las demás) y la clase.
- [ ] **Paso 4:** misma orden → PASA; además `test/integration/database/migrations.int.spec.ts` y
  `schema-codegen.int.spec.ts` → PASAN.
- [ ] **Paso 5: Commit** `feat(orchestration): V23 y reclamo atómico de las tareas periódicas`.

### Tarea 3: Tareas periódicas con plazo y cursor

**Archivos:**
- Crear: `src/orchestration/periodic-task.ts`
- Modificar: `src/storage/orphan-objects.ts`, `src/webhook/webhook-history-purge.ts`
- Pruebas: `test/unit/storage/orphan-objects.spec.ts` (o la prueba existente de huérfanos),
  `test/integration/webhook/webhook-history-purge.int.spec.ts` (ampliar la existente si la hay)

**Interfaces:**
- Produce en `periodic-task.ts`:
  ```ts
  export interface PeriodicTask {
    name: string;
    intervalMs: number;
    /** Trabaja hasta terminar o hasta `deadline` (epoch ms). Devuelve null si terminó, o el cursor para seguir. */
    run(deadline: number, cursor: string | null): Promise<string | null>;
  }
  ```
- Produce `OrphanObjects.sweepUntil(now: Date, deadline: number, after: string | null): Promise<{ deleted: number;
  next: string | null }>`. Recorre páginas desde `after` y para entre páginas al pasar `deadline`. `sweep(now)` pasa a
  ser `sweepUntil(now, Infinity, null)`.
- Produce `WebhookHistoryPurge.purge(deadline = Infinity): Promise<number>`, que corta entre lotes al pasar `deadline`.

- [ ] **Paso 1: Pruebas que fallan:**
  - huérfanos con `InMemoryObjectStore` (`test/support/in-memory-object-store.ts`) y `pageSize` 2: con un `deadline` ya
    vencido tras la primera página, `next` es la última clave de esa página; una segunda llamada con ese `after` borra
    los restantes y devuelve `next: null`;
  - purga: con `deadline` ya vencido hace un único lote y para.
- [ ] **Paso 2:** ejecutar → FALLA.
- [ ] **Paso 3: Implementar.** `sweep` y `purge()` sin argumentos se comportan como antes, y las pruebas existentes
  siguen igual.
- [ ] **Paso 4:** `npx vitest run test/unit/storage` y la prueba de integración de la purga → PASAN.
- [ ] **Paso 5: Commit** `feat(storage): la limpieza del bucket y la purga de avisos paran a tiempo y siguen después`.

### Tarea 4: Despachador en proceso

**Archivos:**
- Crear: `src/orchestration/in-process-dispatcher.ts`
- Modificar: `src/orchestration/orchestration.module.ts` (proveedor; los manejadores se inyectan desde
  `DeliveryModule` y `WebhookModule`)
- Pruebas: `test/unit/orchestration/in-process-dispatcher.spec.ts`,
  `test/integration/orchestration/in-process-dispatcher.int.spec.ts`

**Interfaces:**
- Consume: `routingKey()`, `ISSUE_ROUTING_KEY`, `DELIVER_ROUTING_KEY` y `WEBHOOK_ROUTING_KEY` (`messaging.ts`);
  `DocumentPipeline.advance(tenantId, documentId)`; `DeliveryService.process(tenantId, documentId)`;
  `WebhookDeliveryService.process` y `processTests` (con `WEBHOOK_TEST`, como en `WebhookWorker`).
- Produce:
  ```ts
  export interface ClaimedEvent { id: string; tenantId: string; aggregateId: string; eventType: string }
  export type EventHandlers = Record<string, (event: ClaimedEvent) => Promise<void>>; // por routing key
  export class InProcessDispatcher {
    constructor(db: Kysely<DB>, handlers: EventHandlers, minStartMs: number);
    /** Reclama (marca dispatched_at) hasta `limit` eventos pendientes, solo de ese agregado si se indica. */
    claim(limit: number, aggregateId?: string): Promise<ClaimedEvent[]>;
    /** Ejecuta los reclamados, uno por (routing key, agregado), sin empezar ninguno con menos de minStartMs. */
    run(events: ClaimedEvent[], deadline: number): Promise<number>;
    /** claim + run por lotes de 50 hasta no quedar eventos o tiempo. Devuelve cuántos manejadores ejecutó. */
    dispatchPending(deadline: number, aggregateId?: string): Promise<number>;
  }
  ```
  `minStartMs` es `sri.connectTimeoutMs + sri.readTimeoutMs`.

- [ ] **Paso 1: Pruebas unitarias que fallan** (`run` con manejadores falsos):
  - `DOCUMENT_RESERVED` y `DOCUMENT_DUE` del mismo agregado → un único `advance`;
  - `DOCUMENT_AUTHORIZED` → manejador de entrega; `WEBHOOK_…` → manejador de avisos;
  - un manejador que lanza `ApiException.notFound()` y otro que lanza `Error` no impiden ejecutar el tercero (punto de
    revisión 4); el resultado cuenta solo los que terminaron bien;
  - con `deadline - Date.now() < minStartMs` no ejecuta ninguno.
- [ ] **Paso 2:** ejecutar → FALLA.
- [ ] **Paso 3: Implementar.** El reclamo es una sola sentencia: `UPDATE outbox_events SET dispatched_at = now() WHERE
  id IN (SELECT id … WHERE dispatched_at IS NULL [AND aggregate_id = $] ORDER BY created_at LIMIT $ FOR UPDATE SKIP
  LOCKED) RETURNING …`. Cada manejador corre dentro de `runWithContext({ correlationId: event.id, documentId })`, como
  `QueueConsumer`. Los errores se registran con `describeError`, sin el cuerpo del evento.
- [ ] **Paso 4: Prueba de integración que falla:** con tres eventos pendientes (dos de un agregado A y uno de B), dos
  `claim(10)` concurrentes devuelven conjuntos disjuntos cuya unión son los tres; `claim(10, A)` solo devuelve los de A.
- [ ] **Paso 5:** `npx vitest run test/unit/orchestration` y la integración → PASAN.
- [ ] **Paso 6: Commit** `feat(orchestration): despachador del outbox en proceso, sin RabbitMQ`.

### Tarea 5: Servicio del tick

**Archivos:**
- Crear: `src/orchestration/tick.service.ts`, `src/orchestration/tick.module.ts`
- Modificar: `src/bootstrap.ts` (importar `TickModule.register(config)` junto a `WorkerModule.register`),
  `src/orchestration/worker.module.ts` (extraer a una función compartida la lista de tareas periódicas con sus
  intervalos, para no duplicarla)
- Pruebas: `test/integration/orchestration/tick.int.spec.ts`

**Interfaces:**
- Consume: `InProcessDispatcher` (tarea 4), `ScheduledTaskRuns` (tarea 2), `PeriodicTask` (tarea 3) y
  `DueDocumentScheduler`, `DueDeliveryScheduler` y `DueWebhookScheduler`, con su `enqueueDue()`.
- Produce:
  ```ts
  export interface TickSummary { dispatched: number; tasks: string[]; elapsedMs: number }
  export class TickService { tick(budgetMs: number): Promise<TickSummary> }
  export function periodicTasks(deps…, config: AppConfig): PeriodicTask[] // auth-purge, webhook-purge,
  //   artifact-integrity, file-relocation, orphan-objects; mismos intervalos que FixedDelayScheduler
  ```
  `TickModule.register(config)` no registra nada si `!tickMode(config)`.
- Orden de `tick`: planificadores de vencidos (un fallo de avisos no frena el resto, como `WorkerSchedule`), después
  `dispatchPending` hasta el plazo y, con lo que quede, cada tarea periódica que `claim` conceda, con lease igual al
  tiempo restante y `finish` con el cursor que devuelva.

- [ ] **Paso 1: Pruebas de integración que fallan.** La app de prueba se arranca con `startTestApp(stack, {
  ...sriTestEnv(sri), EINVOICE_WORKER_ENABLED: 'false', EINVOICE_TICK_SECRET: 'x'.repeat(32), SRI_CONNECT_TIMEOUT: '2s',
  SRI_READ_TIMEOUT: '5s', SRI_AUTHORIZATION_DELAY: '0s' })`, sin `RABBITMQ_URL`; si `startStack` la inyecta, quitarla
  para esta prueba.
  - Factura emitida + `tick` repetido hasta `AUTHORIZED` (`vi.waitFor`), con `RIDE_PDF` archivado. El SRI simulado
    recibe exactamente una recepción.
  - Con `Reply` de timeout en la primera recepción: el documento queda en `SENDING`; tras vencer su plazo (adelantar
    `next_attempt_at` y el intento con SQL), el siguiente tick hace una consulta de autorización y ninguna recepción
    nueva (punto de revisión 1).
  - Dos `tick(45_000)` concurrentes sobre una factura recién emitida → una sola recepción.
  - Una entrega por correo pendiente (con `deliveryTestEnv(smtp)`) se envía con un tick.
  - Dos ticks concurrentes ejecutan cada tarea periódica una sola vez (`summary.tasks` sin repetidos entre ambos).
- [ ] **Paso 2:** `npx vitest run --project integration test/integration/orchestration/tick.int.spec.ts` → FALLA.
- [ ] **Paso 3: Implementar** el servicio y el módulo.
- [ ] **Paso 4:** misma orden → PASA; `test/unit/orchestration/worker.module.spec.ts` sigue pasando.
- [ ] **Paso 5: Commit** `feat(orchestration): tick que procesa el outbox, los vencidos y las tareas periódicas`.

### Tarea 6: Ruta `POST /api/v1/internal/tick`

**Archivos:**
- Crear: `src/orchestration/tick.controller.ts`, `src/orchestration/tick-guard.ts`
- Modificar: `src/orchestration/tick.module.ts` (controlador), `src/identity/authentication.middleware.ts` (la ruta no
  pasa por la autenticación de usuarios), `contracts/openapi.yaml` (ruta marcada `x-internal: true`),
  `docs/route-inventory.md`
- Pruebas: `test/integration/orchestration/tick-api.int.spec.ts`, `test/unit/orchestration/tick-guard.spec.ts`

**Interfaces:**
- Produce `matchesTickSecret(header: string | undefined, secret: string): boolean` (comparación en tiempo constante
  entre los SHA-256 de ambos valores, para que no importe la longitud) y `TickGuard`. El guard limita con Redis por IP
  de cliente (`clientAddress`): 10 fallos por minuto; superados, toda petición de esa IP recibe 429 hasta el final de la
  ventana, también con el secreto correcto; las válidas tienen su propio tope de 30 por minuto. Si Redis no responde,
  deja pasar a las válidas, igual que `AuthAttemptLimiter`.
- La ruta responde 200 con `TickSummary`. Sin modo tick, la ruta no existe (404 del router). Con secreto corto, el
  módulo registra al arrancar un aviso sin el valor.

- [ ] **Paso 1: Pruebas unitarias que fallan** de `matchesTickSecret`: `Bearer <secreto>` → true; `bearer <secreto>`
  → true; sin esquema, otro secreto de la misma longitud, otro de distinta longitud, `undefined` y `Bearer ` vacío →
  false, sin lanzar (punto de revisión 3).
- [ ] **Paso 2: Pruebas de integración que fallan:** sin secreto configurado → 404; secreto incorrecto → 401; correcto
  → 200 con `dispatched`, `tasks` y `elapsedMs`; 11 intentos incorrectos desde la misma `X-Forwarded-For` (`freshIp()`)
  → el último 429 y después también 429 con el secreto correcto; desde otra IP → 200.
- [ ] **Paso 3:** ejecutar → FALLA.
- [ ] **Paso 4: Implementar.** El middleware de autenticación deja pasar `POST /api/v1/internal/tick` solo en modo
  tick; la autenticación la hace el guard.
- [ ] **Paso 5:** ejecutar → PASA; `npm test` (golden y contrato) → PASA.
- [ ] **Paso 6: Commit** `feat(orchestration): ruta interna del tick protegida por secreto y con límite por cliente`.

### Tarea 7: Trabajo en segundo plano tras las peticiones

**Archivos:**
- Crear: `src/orchestration/background-work.ts`
- Modificar: `package.json` (dependencia `@vercel/functions`), `src/billing/invoice.controller.ts`,
  `src/notes/credit-note.controller.ts`, `src/notes/debit-note.controller.ts`,
  `src/orchestration/document-retry.controller.ts`, `src/delivery/delivery.controller.ts`,
  `src/webhook/webhook.controller.ts`, `src/orchestration/tick.module.ts`
- Pruebas: `test/unit/orchestration/background-work.spec.ts`,
  `test/integration/orchestration/background-work.int.spec.ts`

**Interfaces:**
- Produce `class BackgroundWork`, con un proveedor global para poder inyectarlo en todos esos controladores:
  - `after(aggregateId: string): void`. En modo tick lanza `advanceNow(aggregateId)` con `waitUntil` de
    `@vercel/functions`; fuera de Vercel, sin esperar y con su error registrado. Fuera del modo tick no hace nada.
  - `advanceNow(aggregateId: string, budgetMs = config.tick.inlineBudgetMs): Promise<void>`. Hace
    `dispatcher.dispatchPending(deadline, aggregateId)`. Si después el documento sigue en `RECEIVED` y su
    `next_attempt_at` cae antes de `deadline - minStartMs`, espera hasta esa hora y vuelve a despachar (los
    planificadores no hacen falta: llama directamente a `pipeline.advance`). Repite mientras quepa.
- Los controladores llaman a `after(id)` justo antes de devolver su respuesta actual, sin cambiarla. En el aviso de
  prueba, el agregado es la suscripción.

- [ ] **Paso 1: Pruebas unitarias que fallan:** fuera del modo tick `after` no llama al despachador; en modo tick, un
  error de `advanceNow` se registra y no se propaga; `advanceNow` con un documento que queda en `RECEIVED` y
  `next_attempt_at` dentro del presupuesto llama dos veces al avance, y con `next_attempt_at` fuera, una sola.
- [ ] **Paso 2: Pruebas de integración que fallan** (mismo entorno que la tarea 5, con `SRI_AUTHORIZATION_DELAY: '1s'`):
  - una factura emitida llega a `AUTHORIZED` sin ningún tick y la respuesta del `POST` es idéntica a la de hoy (mismo
    código 202 y mismas claves);
  - con el tick y el trabajo en segundo plano a la vez sobre la misma factura → una sola recepción (punto de revisión 2);
  - una entrega pedida por `POST /documents/{id}/deliveries` se envía sin tick.
- [ ] **Paso 3:** ejecutar → FALLA.
- [ ] **Paso 4: Implementar.** Antes de usar `waitUntil`, leer el README de `@vercel/functions` en `node_modules` para
  confirmar su firma y su comportamiento fuera de Vercel; si fuera de Vercel lanza, envolverlo.
- [ ] **Paso 5:** ejecutar → PASA; `npm test` y `npm run test:integration` completo → PASAN.
- [ ] **Paso 6: Commit** `feat(orchestration): los comprobantes avanzan en segundo plano tras la petición en Vercel`.

### Tarea 8: Despliegue en Vercel y documentación

**Archivos:**
- Modificar: `vercel.json`, `test/unit/scripts/vercel-packaging.spec.ts`, `docs/13-deployment.md`,
  `docs/03-software-architecture.md`, `README.md`, `.env.example`, `docs/05-electronic-document-flow.md` (solo si
  describe el worker como única vía)

- [ ] **Paso 1: Prueba que falla** en `vercel-packaging.spec.ts`: `vercel.json` declara `maxDuration: 60` para la
  función de la API. Antes, confirmar en la documentación de Vercel la clave correcta para el preset `nestjs`. Si no
  puede declararse en `vercel.json`, quitar esta prueba y documentar el ajuste del panel.
- [ ] **Paso 2: Implementar** `vercel.json`.
- [ ] **Paso 3: Documentar** en `docs/13-deployment.md` una sección «Vercel (sin worker continuo)», con la de Cloud Run
  como alternativa con worker:
  - variables: `EINVOICE_WORKER_ENABLED=false`, `EINVOICE_TICK_SECRET` solo en el entorno *Production*, presupuestos,
    `SRI_CONNECT_TIMEOUT=5s` y `SRI_READ_TIMEOUT=20s`, `DB_POOL_SIZE`, `EINVOICE_DB_SEARCH_PATH_FROM_ROLE` y
    `RABBITMQ_URL` innecesaria;
  - `maxDuration`;
  - conexión al pooler en el puerto 6543 con `ALTER ROLE … IN DATABASE … SET search_path = einvoice, public,
    extensions`, y las migraciones siguen por el 5432;
  - `pg_cron` + `pg_net` cada minuto, con el secreto en Vault (`vault.create_secret` y lectura desde
    `vault.decrypted_secrets` dentro de la tarea), `timeout_milliseconds` 55 000, y cómo revisar
    `cron.job_run_details` y `net._http_response`.
- [ ] **Paso 4:** actualizar `docs/03`, `README.md` y `.env.example` donde describen el worker como única vía.
- [ ] **Paso 5:** `npm run lint && npm run typecheck && npm test` → PASA.
- [ ] **Paso 6: Commit** `docs(deploy): despliegue en Vercel sin worker continuo con tick desde Supabase`.
