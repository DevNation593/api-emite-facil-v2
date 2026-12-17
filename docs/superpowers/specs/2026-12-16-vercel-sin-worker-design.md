# Procesamiento sin worker continuo, para desplegar solo en Vercel

## Intención

La API se despliega solo en Vercel, como funciones serverless. Hoy el trabajo en segundo plano (publicar el outbox,
firmar, transmitir al SRI, consultar la autorización, archivar, enviar correos y avisos, tareas periódicas) lo hace
un worker que necesita un proceso siempre encendido. En Vercel ese worker vive dentro de la función, se congela entre
peticiones y los comprobantes no llegan al SRI: se quedan sin autorizar.

El dueño del proyecto no quiere un host aparte para el worker. Ya resolvió lo mismo en `hcx-care-api` (DevNation593)
con un *tick* interno protegido por secreto, que Supabase llama cada minuto con `pg_cron` + `pg_net`, y un intento de
avance en la misma petición que emite. Este diseño trae ese patrón aquí.

## Objetivos

- Con la API solo en Vercel, un comprobante emitido llega a `AUTHORIZED` (o a su estado final) sin intervención, en
  segundos en el caso normal y, tras un fallo del SRI, con los reintentos de siempre (espera creciente, hasta
  `SRI_RETRY_MAX`).
- Lo mismo para entregas por correo, avisos (webhooks), archivo del comprobante autorizado y tareas periódicas
  (purga de la cuenta, purga de avisos, integridad, traslado al bucket, objetos huérfanos).
- Se conservan todas las garantías actuales: no emitir dos veces, no reenviar al SRI sin consultar antes la
  autorización, llamadas al SRI fuera de toda transacción, auditoría y estados igual que hoy.
- La respuesta de los `POST` que emiten, reintentan o piden entregas no cambia (mismo código y cuerpo): los casos
  golden y `contracts/openapi.yaml` de esas rutas quedan igual.
- El modo actual (worker continuo con RabbitMQ, `EINVOICE_WORKER_ENABLED=true`) sigue funcionando sin cambios, para
  quien despliegue en contenedor.
- Funciona en el plan Hobby de Vercel: la frecuencia no depende del cron de Vercel.

## No objetivos

- Quitar RabbitMQ ni su código: en Vercel simplemente no se usa.
- Cambiar la máquina de estados del comprobante, la política de reintentos o los mensajes del SRI.
- Usar Vercel Queues o Vercel Workflows.
- Reprocesar a mano mensajes de las colas de mensajes muertos de RabbitMQ.

## Anti-objetivos (fallaría aunque funcione)

- Dos ticks, o un tick y un intento en línea, avanzando a la vez el mismo comprobante de forma que se emita o se
  envíe dos veces.
- Una transacción abierta mientras se espera al SRI, al SMTP, al bucket o a un webhook.
- El secreto del tick, o cualquier otro secreto, en logs, respuestas, auditoría u outbox.
- Un tick que se corta a mitad de una llamada al SRI sin dejar el comprobante recuperable.

## Enfoques considerados

- **A. Tick con secreto llamado por `pg_cron` de Supabase + intento en segundo plano con `waitUntil` (elegido).**
  Mismo patrón que `hcx-care-api`, ya probado por el dueño en Vercel. Funciona en Hobby. La respuesta de emisión no
  cambia porque el intento corre después de responder.
- **B. Igual que A, pero el intento al emitir espera dentro de la petición** (como `hcx-care-api`, hasta 15 s). La
  respuesta podría traer ya `AUTHORIZED`, pero cambia el comportamiento observable del `POST` (contrato y golden) y el
  usuario espera más. Descartado por el dueño.
- **C. Cron de Vercel en lugar de `pg_cron`.** En Hobby el cron clásico corre una vez al día y las *Schedules* cada
  15 minutos como mucho: los reintentos y consultas tras un timeout del SRI se retrasarían demasiado. Descartado.
- **D. Worker en un host continuo (Railway, Render, Fly.io…).** No requiere código, pero el dueño no quiere otro
  servicio. Descartado; sigue siendo posible con el modo actual.

## Cómo funciona hoy (lo que se reutiliza)

- Toda la persistencia del trabajo ya está en PostgreSQL. RabbitMQ solo reparte avisos de "hay algo que hacer":
  - `outbox_events` (eventos sin `dispatched_at`), que el `OutboxRelay` publica.
  - `fiscal_documents.next_attempt_at`, `deliveries.next_attempt_at` y `webhook_deliveries.next_attempt_at`, que los
    planificadores de vencidos (`DueDocumentScheduler`, `DueDeliveryScheduler`, `DueWebhookScheduler`) convierten en
    eventos del outbox.
- Cada tipo de evento tiene ya su red de seguridad en la base: la emisión, el reintento manual, la autorización, la
  entrega y los avisos (también el de prueba) dejan programado su siguiente intento (`REDELIVERY_LEASE_MS`, 5 min, o
  `now()`). Un evento que se pierde solo retrasa el trabajo; no lo pierde.
- Los manejadores son idempotentes y aceptan llamadas concurrentes: `DocumentPipeline.advance` (cola
  `document.issue`), `DeliveryService.process` (cola `document.deliver`), `WebhookDeliveryService.process` y
  `processTests` (cola `webhook.deliver`). `routingKey()` en `src/orchestration/messaging.ts` decide a cuál va cada
  tipo de evento.
- `DocumentPipeline.advance` se detiene en `RECEIVED` cuando `SRI_AUTHORIZATION_DELAY` > 0: la consulta de
  autorización queda programada para dentro de ese plazo (3 s por defecto).

## Diseño

### 1. Despachador en proceso

Una pieza nueva, por ejemplo `InProcessDispatcher` en `src/orchestration/`, que hace en el mismo proceso lo que hoy
hacen `OutboxRelay` + RabbitMQ + los tres consumidores:

- **Reclamar** un lote de eventos pendientes en una transacción corta:
  `UPDATE outbox_events SET dispatched_at = now() WHERE id IN (SELECT … WHERE dispatched_at IS NULL ORDER BY created_at
  LIMIT n FOR UPDATE SKIP LOCKED) RETURNING …`. Queda marcado como despachado antes de ejecutar el trabajo, igual que
  un mensaje que el broker ya confirmó.
- **Ejecutar** fuera de esa transacción el manejador que corresponde según `routingKey()`. Varios eventos del mismo
  agregado y la misma cola en el lote se ejecutan una sola vez.
- **Si un manejador falla**, se registra (con el id del evento como correlación, como hace `QueueConsumer`) y se
  sigue. No se reintenta en el momento: la red de seguridad de la base lo retoma. Una `ApiException` (documento
  inexistente) se descarta igual que hoy.
- Respeta un **plazo** (`deadline`): no empieza un manejador si no queda tiempo para su llamada externa más larga.
  Para los comprobantes ese mínimo es `SRI_CONNECT_TIMEOUT + SRI_READ_TIMEOUT`.
- Los eventos que reclamó y no alcanzó a ejecutar no se pierden: su agregado ya tiene programado el siguiente
  intento (red de seguridad).

### 2. Tick

`POST /api/v1/internal/tick`, una sola pasada acotada por tiempo:

1. Planificadores de vencidos (documentos, entregas, avisos), como el latido actual (`WorkerSchedule.tick`) pero sin
   publicar en RabbitMQ.
2. Despachador en proceso hasta agotar el presupuesto o no quedar eventos.
3. Tareas periódicas vencidas (ver 4), con lo que quede de presupuesto.

Responde 200 con un resumen sin datos sensibles (eventos despachados, comprobantes avanzados, tareas ejecutadas,
tiempo usado).

Seguridad, como en `hcx-care-api`:

- Fuera de la autenticación de usuarios y API keys; autenticada por `EINVOICE_TICK_SECRET` en `Authorization:
  Bearer`, comparado en tiempo constante.
- Sin la variable, o con menos de 32 caracteres, la ruta no existe (404) y el arranque deja un aviso sin el valor.
- Secreto ausente o incorrecto: 401, y los intentos fallidos se limitan por cliente (10 por minuto) con el limitador
  existente sobre Redis. Las llamadas válidas tienen su propio tope (30 por minuto).
- Presupuesto del tick: 45 s por defecto (`EINVOICE_TICK_BUDGET_MS`). La función necesita `maxDuration` de 60 s en
  Vercel (nota del 2026-12-17: al menos 90 s; un envío incierto puede encadenar dos llamadas al SRI, ver doc 13).
  Dos ticks a la vez son seguros (`SKIP LOCKED` en todo lo que se reclama).

La llama Supabase cada minuto con `pg_cron` + `pg_net`. El SQL (`cron.schedule` con `net.http_post`, `timeout_milliseconds`
55000) y cómo revisar `cron.job_run_details` y `net._http_response` se documentan en `docs/13-deployment.md`, como en
la guía de `hcx-care-api`. Vercel despliega solo `main` (confirmado por el dueño): hay un único trabajo de `pg_cron`,
contra la URL de producción, y `EINVOICE_TICK_SECRET` se define solo para el entorno *Production* de Vercel, de modo
que un despliegue de vista previa, si alguna vez existe, no tiene ruta de tick ni modo tick. A diferencia de esa guía, el secreto se guarda en Supabase Vault y la tarea lo lee de
`vault.decrypted_secrets`, para que no quede como texto en `cron.job`.

### 3. Intento en segundo plano tras la petición

Las peticiones que escriben en el outbox (emitir factura y notas, reintento manual, pedir una entrega, aviso de
prueba) siguen respondiendo exactamente igual. Después de confirmar su transacción, registran con `waitUntil`
(`@vercel/functions`) un trabajo que:

- despacha en proceso los eventos que esa petición escribió (por sus ids, con el mismo reclamo `SKIP LOCKED`: si el
  tick ya los tomó, no hace nada);
- para un comprobante, si queda en `RECEIVED` con la consulta programada para dentro de pocos segundos, espera hasta
  esa hora y vuelve a llamar a `advance`, mientras quepa en su presupuesto (50 s por defecto,
  `EINVOICE_INLINE_BUDGET_MS`, dentro del `maxDuration` de la función). Con los plazos del SRI de la sección 6 (5 s + 20 s)
  caben el envío, la espera de autorización y la consulta. La regla de no empezar una llamada sin tiempo para
  `connect + read` se aplica igual que en el tick.

Fuera de Vercel, o si `waitUntil` no está disponible, el trabajo se lanza sin esperar (y su error se registra). Si el
trabajo no termina, el tick lo retoma.

### 4. Tareas periódicas sin temporizadores

En modo tick no hay `FixedDelayScheduler`. Cada tarea periódica (purga de la cuenta, purga de avisos, integridad,
traslado al bucket, objetos huérfanos) guarda cuándo empezó su última pasada en una tabla nueva (migración `V23`,
por ejemplo `scheduled_task_runs (name PRIMARY KEY, last_started_at)`). El tick la reclama de forma atómica
(`UPDATE … WHERE last_started_at <= now() - intervalo RETURNING`, o `INSERT … ON CONFLICT` la primera vez) con el
mismo intervalo que usa hoy, y solo la ejecuta quien la reclamó.

No todas trabajan hoy por lotes acotados: `OrphanObjects.sweep` recorre el bucket entero desde el principio en cada
pasada y `WebhookHistoryPurge.purge` repite lotes hasta terminar. En modo tick cada tarea recibe el plazo del tick y
para al alcanzarlo; las que recorren algo largo guardan su cursor (por ejemplo el último objeto visto) en la misma
tabla y siguen desde ahí en la siguiente pasada. Solo cuando una pasada llega al final se cuenta como completa para
su intervalo.

### 5. Modos de despliegue

- `EINVOICE_WORKER_ENABLED=true` (por defecto): igual que hoy, con RabbitMQ y `FixedDelayScheduler`.
- `EINVOICE_WORKER_ENABLED=false` y `EINVOICE_TICK_SECRET` definido: modo Vercel. No se abre ninguna conexión a
  RabbitMQ ni se exige `RABBITMQ_URL`; la sonda de salud no depende de RabbitMQ; los `POST` registran el intento en
  segundo plano y existe la ruta del tick.
- `EINVOICE_WORKER_ENABLED=false` sin secreto: solo API, como hoy (otro proceso hace el trabajo).
- Los dos a la vez (worker y secreto) se permite: el reclamo con `SKIP LOCKED` evita trabajo doble.

### 6. Plazos del SRI en Vercel

`SRI_CONNECT_TIMEOUT` (10 s) + `SRI_READ_TIMEOUT` (60 s) no caben en un tick de 45 s. En Vercel se documentan valores
que sí caben (por ejemplo 5 s y 20 s). El plazo de envío en curso (`sendLeaseMs`) se deriva de ellos, así que se ajusta
solo. Al arrancar en modo tick, si `connect + read` no cabe en el presupuesto del tick, la aplicación se niega a
arrancar con un mensaje claro.

### 7. Conexiones a la base en Vercel

`hcx-care-api` documenta que, en Vercel, el pooler de Supabase en modo sesión (puerto 5432) agota sus clientes
(`EMAXCONNSESSION: max clients reached in session mode`) y da HTTP 500 en cualquier ruta con base. Aquí cada instancia
abre hasta `DB_POOL_SIZE` (5) conexiones y fija `search_path` por conexión (`src/database/database.module.ts`), lo
que exige modo sesión. Es la causa más probable del 500 observado en `POST /documents/{id}/deliveries` (pendiente de
confirmar con el log de Vercel).

- En Vercel (`VERCEL=1`), `DB_POOL_SIZE` vale 1 si no se define (nota del 2026-12-17: con el pooler 6543 se recomienda
  definir 3, ver doc 13).
- Para usar el pooler en modo transacción (puerto 6543) con `currentSchema`, el esquema no puede fijarse por
  conexión: se fija como valor por defecto del rol de la aplicación (`ALTER ROLE … IN DATABASE … SET search_path =
  einvoice, public, extensions`; `public` y `extensions` siguen al final para no esconder lo de Supabase). La base de
  Supabase es solo de este proyecto (confirmado por el dueño), así que cambiar el valor por defecto del rol no afecta a
  otra aplicación, aunque el rol sea `postgres`. La
  aplicación no emite `SET search_path` cuando lo indica una opción (por ejemplo `EINVOICE_DB_SEARCH_PATH_FROM_ROLE`).
  Se documenta el SQL de una sola vez en `docs/13-deployment.md`. Las migraciones siguen usando su propia URL en modo
  sesión (workflow `migraciones`).
- Hay que verificar que ninguna consulta dependa de estado de sesión: hoy solo hay bloqueos consultivos de
  transacción (`pg_advisory_xact_lock`), que funcionan en modo transacción.

### 8. Documentación y contrato

- `docs/13-deployment.md`: sección de Vercel (variables, `maxDuration`, `pg_cron`, plazos del SRI, conexiones) y la
  de Cloud Run marcada como alternativa con worker continuo. `docs/03-software-architecture.md`, `README.md`,
  `.env.example` y `docs/route-inventory.md` donde describan el worker.
- `contracts/openapi.yaml`: la ruta del tick, marcada como interna.

## Pruebas

- Unitarias: reparto por `routingKey`, eventos repetidos del mismo agregado, respeto del plazo, fallo de un manejador
  que no frena a los demás, configuración inválida (secreto corto, timeouts que no caben).
- Integración (Testcontainers, SRI simulado):
  - un comprobante emitido llega a `AUTHORIZED` solo con ticks, sin RabbitMQ;
  - el intento en segundo plano lo autoriza sin tick (con la espera de autorización);
  - dos ticks concurrentes no transmiten dos veces ni gastan intentos de más;
  - timeout del SRI: el siguiente tick consulta antes de reenviar;
  - entrega por correo y aviso despachados por el tick;
  - tareas periódicas: solo una de dos pasadas concurrentes ejecuta cada tarea;
  - la ruta: 404 sin secreto, 401 con secreto incorrecto, límite de intentos.
- Los golden no cambian.

## Lo que decidió el dueño

- Solo Vercel, sin host aparte para el worker.
- Enfoque A: tick llamado por `pg_cron` de Supabase e intento en segundo plano con la respuesta de emisión sin cambios.
- La base de Supabase es solo de este proyecto.
- Vercel despliega solo `main`.

## Decisiones del diseñador (revisables)

- Nombres de rutas, variables y tabla nuevos; presupuestos (45 s el tick, 25 s el intento en línea).
- Marcar los eventos como despachados al reclamarlos y apoyarse en la red de seguridad de la base para los fallos.
- Conservar el modo con RabbitMQ.
- Incluir el ajuste de conexiones a la base (sección 7) en este trabajo.

## Para el implementador

- Dónde se registra el intento en segundo plano (en cada controlador o en un interceptor común) y cómo se obtienen
  los ids de evento que escribió la petición.
- Cómo se declara `maxDuration` para el preset `nestjs` de Vercel (`vercel.json` o el panel).
- Cómo se comporta `waitUntil` de `@vercel/functions` fuera de Vercel (pruebas y desarrollo local).
