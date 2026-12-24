# 13 — Docker, despliegue y operaciones

## Entornos
Local (`docker compose`), staging conectado a **SRI certificación**, producción conectada solo a **SRI producción**. Keys/secretos/colas/buckets distintos. No promover artefactos con certificados de prueba a producción.

## Servicios
`api` NestJS, `worker` NestJS (la misma imagen; en Vercel no existe: lo reemplaza el tick, ver «Vercel»), `web` Next.js, `postgres`, `rabbitmq`, `redis`, servidor S3 local (`adobe/s3mock`, ver abajo), reverse proxy TLS. En nube PostgreSQL administrado + S3 real + gestor de secretos/KMS; RabbitMQ administrado o dedicado.

## docker-compose.yml local
El archivo real es `infra/docker-compose.yml`: PostgreSQL 16, RabbitMQ 4 con su consola, Redis 7 y `adobe/s3mock` (fijado por digest, puerto 9090), que crea al arrancar el bucket `S3_BUCKET` y guarda los objetos en el volumen `s3data`. Sus credenciales salen de las mismas `DATABASE_URL`, `RABBITMQ_URL` y `REDIS_URL` del `.env` que lee la API (ver `.env.example`): cada contenedor arranca con `infra/connection-url.sh`, que saca de su URL el usuario, la contraseña y la base, así que no se repiten en otras variables. Los puertos son fijos (5432, 5672 y 6379) y las URL deben usarlos; la consola de RabbitMQ está en el 15672 o en `RABBITMQ_MANAGEMENT_PORT`. Todos se publican solo en `127.0.0.1`. Para operación reproducible, cambiar tags por digest. Ninguna imagen usa `latest`.

**Almacenamiento de objetos.** Decidido el 2026-12-16: los archivos (XML, RIDE, respuestas del SRI y `.p12` cifrados) van a un bucket compatible con S3 y la base guarda solo su huella. Un mismo cliente (`@aws-sdk/client-s3`) sirve para Google Cloud Storage, Supabase Storage, R2, AWS y el servidor local. En local se usa `adobe/s3mock` porque `minio/minio` dejó de poder descargarse el 2026-10-10; acepta cualquier credencial. En la nube:

- **Google Cloud Storage** por su API XML interoperable: `S3_ENDPOINT=https://storage.googleapis.com`, `S3_REGION=auto` y una clave HMAC de una cuenta de servicio con permiso de objetos solo sobre ese bucket, guardada en Secret Manager (`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`).
- El bucket debe ser **privado** (acceso uniforme y prevención de acceso público), con **versionado** y una **política de retención** acorde a la conservación exigida (doc 10); un bucket por entorno.
- La primera vez que arranca un worker (o, sin worker, que corre el tick) con esta versión, la tarea `file-relocation` traslada al bucket por lotes lo que se guardó en la base antes (`EINVOICE_RELOCATION_*`; la métrica `einvoice_files_pending_relocation` dice cuánto falta). Un archivo que no se puede comprobar (ya no corresponde a su huella) se registra con sus identificadores y queda pendiente: se vuelve a intentar en cada vuelta, pero no frena a los demás, y hay que resolverlo a mano antes de la segunda fase. Cuando valga 0 en todos los entornos, una migración posterior borrará las columnas de archivos de la base; esa migración se niega a correr si queda algo por trasladar.
- La tarea diaria `orphan-objects` (del worker o, sin él, del tick) borra los objetos bajo `tenants/` que ninguna fila referencia y tienen más de 7 días (`EINVOICE_ORPHANS_*`, nunca menos de una hora): son los de transacciones que se deshicieron después de subir el archivo. Cada borrado se hace con la clave bloqueada en PostgreSQL y volviendo a comprobar la base, igual que cada subida bloquea su clave hasta confirmar su fila: un reintento que vuelve a subir un objeto viejo no lo pierde.

No publicar puertos de PostgreSQL, Redis ni RabbitMQ en producción.

## Variables sensibles
`DATABASE_URL`, `RABBITMQ_URL`, `REDIS_URL`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `KMS_KEY_ID`, `SRI_ENABLED_ENVIRONMENTS`, `EINVOICE_JWT_SECRET`, `EINVOICE_WEB_URL`, `SMTP_*` / proveedor transaccional. Secretos por secret manager, nunca commit. La base de datos, RabbitMQ y Redis se configuran con una variable cada una: `DATABASE_URL` (`postgresql://usuario:contraseña@host:5432/einvoice`, con parámetros como `?sslmode=require` si hacen falta), `RABBITMQ_URL` (`amqp://usuario:contraseña@host:5672`, o `amqps://` con TLS; un vhost distinto de `/` va al final, codificado) y `REDIS_URL` (`redis://:contraseña@host:6379`, o `rediss://` con TLS); los caracteres especiales del usuario o la contraseña se escriben codificados (`%40` para la arroba). Una `DATABASE_URL` o una `RABBITMQ_URL` mal formada detiene el arranque. Si la base no es solo de esta aplicación, `?currentSchema=einvoice` al final de `DATABASE_URL` la lleva a su propio esquema: el migrador lo crea y migra ese, y no toca `public`. Es lo que hace falta en **Supabase**, que deja en `public` una función propia (`rls_auto_enable`) y publica ese esquema en su API; allí, además, el migrador y un despliegue con worker continuo (Cloud Run) usan el pooler en modo sesión (puerto 5432), porque el de modo transacción (6543) rompe el bloqueo de sesión del migrador y las sentencias preparadas; la API en Vercel va por el 6543 con `EINVOICE_DB_SEARCH_PATH_FROM_ROLE=true` (sección «Vercel»). La API lleva las cuentas y sus tokens: `EINVOICE_JWT_SECRET` (al menos 32 bytes aleatorios, `openssl rand -base64 48`) firma los tokens de acceso y `EINVOICE_WEB_URL` es la dirección de la web, a la que llevan los enlaces de los correos de la cuenta; sin ellas la aplicación no arranca. Esos correos salen por el SMTP de la entrega (`MAIL_*`) con el remitente `DELIVERY_EMAIL_FROM`, aunque la entrega de comprobantes esté apagada. El bucket se configura con `S3_BUCKET`, `S3_ACCESS_KEY_ID` y `S3_SECRET_ACCESS_KEY`, obligatorias (sin ellas la aplicación no arranca), `S3_ENDPOINT` (vacío para AWS; `https://storage.googleapis.com` para GCS; `http://localhost:9090` en local), `S3_REGION` (`auto` si no se define) y `S3_FORCE_PATH_STYLE` (`true` en local, `false` por defecto). Cada llamada al bucket tiene 5 s para conectar y 30 s para completarse, con hasta 3 intentos, y un plazo total de 105 s que incluye leer la respuesta entera (`src/storage/s3-object-store.ts`): un bucket que no responde hace fallar el paso del comprobante, que se reintenta, en vez de dejarlo esperando. También es obligatoria `EINVOICE_MASTER_KEY` (32 bytes en Base64; se puede generar con `openssl rand -base64 32`), que protege los certificados de firma guardados: perderla los deja irrecuperables y filtrarla los expone. `EINVOICE_PROVIDER_RUC` es opcional: si se define, cada comprobante lleva el campo adicional `RUC Proveedor` (ficha, Anexo 26). La aplicación web necesita sus propias variables (`API_BASE_URL`, `APP_BASE_URL`, `SESSION_SECRET` de al menos 32 caracteres; ver el `.env.example` de la web): sin ellas responde con error en cuanto se usa. `APP_BASE_URL` debe ser `https` en producción para que las cookies de sesión lleven `Secure`, y el navegador no llama a la API: la web lo hace por él. La web llama a la API por su dirección interna (`API_BASE_URL`), no a través del proxy de entrada: pone ella misma la IP del navegador en `X-Forwarded-For`, y si pasara por un proxy que reemplaza esa cabecera todos los ingresos compartirían un mismo cupo. El puerto interno de la API solo debe alcanzarlo la web y el proxy de entrada. Los sistemas externos (con API key) sí llaman a la API directamente, en su propia dirección pública detrás del proxy de entrada con TLS; en esa dirección el proxy debe reemplazar `X-Forwarded-For` o añadir su entrada al final (la API toma la IP contando desde la derecha, `EINVOICE_TRUSTED_PROXY_HOPS`, 1 por defecto), y conviene que publique solo `/api/v1/**` sin `/api/v1/auth/**`, que los sistemas externos no necesitan. El correo de entrega está apagado salvo `DELIVERY_EMAIL_ENABLED=true`; entonces son obligatorios `DELIVERY_EMAIL_FROM` (la dirección remitente, sin nombre) y un servidor SMTP (`MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`), o la aplicación no arranca. La conexión exige STARTTLS; `SMTP_STARTTLS=false` lo desactiva y solo debe usarse con un servidor de desarrollo local. El dominio remitente necesita SPF y DKIM configurados fuera de la aplicación. `SRI_ENABLED_ENVIRONMENTS` decide si se transmite al SRI: vacío no envía nada, `1` solo al ambiente de pruebas y `1,2` también a producción; en producción solo debe incluir `2` después de la certificación (doc 12). `EINVOICE_WORKER_ENABLED=false` deja una instancia solo como API; al menos una instancia debe quedar como worker, salvo que el procesamiento lo haga el tick (sección «Vercel»). Los tiempos ante el SRI se ajustan con `SRI_CONNECT_TIMEOUT` (10 s), `SRI_READ_TIMEOUT` (60 s), `SRI_AUTHORIZATION_DELAY` (3 s), `SRI_RETRY_BACKOFF` (15 s), `EINVOICE_SRI_RETRY_MAX_BACKOFF` (1 h) y `SRI_RETRY_MAX` (40 intentos). Las direcciones del SRI son las oficiales y solo se cambian para un SRI simulado: `EINVOICE_SRI_ALLOW_CUSTOM_ENDPOINTS=true` con `EINVOICE_SRI_TEST_RECEPTION`, `EINVOICE_SRI_TEST_AUTHORIZATION`, `EINVOICE_SRI_PRODUCTION_RECEPTION` y `EINVOICE_SRI_PRODUCTION_AUTHORIZATION`; sin esa opción, una dirección que no sea `https` de `celcer.sri.gob.ec` o `cel.sri.gob.ec` detiene el arranque. Nunca se activa en staging ni en producción.

`EINVOICE_WEBHOOKS_ENABLED` (por defecto `false`) enciende los avisos a sistemas de los clientes; debe valer lo mismo en la API y en el worker. El worker (o, sin worker, la función de Vercel que ejecuta el tick y el segundo plano) necesita entonces salida a internet por `https`, y conviene que esa salida no alcance la red interna (doc 10). `EINVOICE_WEBHOOKS_ALLOW_INSECURE_HTTP` y `EINVOICE_WEBHOOKS_ALLOW_PRIVATE_ADDRESSES` son solo para desarrollo. RabbitMQ gana la cola `webhook.deliver` y su cola de mensajes muertos, que se declaran solas. `EINVOICE_METRICS_TOKEN` (al menos 24 caracteres) abre las métricas de `/actuator/prometheus`; sin ella no existen. `EINVOICE_RATE_LIMIT_REQUESTS` y `EINVOICE_RATE_LIMIT_WRITES` cambian el cupo por usuario y minuto (1200 y 300); `EINVOICE_INVOICE_FINAL_CONSUMER_LIMIT` (50.00) es el monto máximo de un comprobante a consumidor final; `REDIS_TIMEOUT` (500ms) es cuánto se espera a Redis antes de seguir sin él. `DB_POOL_SIZE` (5) y `DB_POOL_MIN_IDLE` (1) son las conexiones a PostgreSQL de cada instancia, como máximo y en reposo; `EINVOICE_WORKER_CONSUMERS` (1) y `EINVOICE_WORKER_MAX_CONSUMERS` (4), los consumidores del worker por cola; `EINVOICE_WORKER_POLL_INTERVAL_MS` (2000), cada cuánto el worker publica el outbox y encola lo vencido. `MIGRATE_DB_USER` y `MIGRATE_DB_PASSWORD` permiten migrar con un usuario distinto del que opera (`infra/postgres/roles.sql`). En la web, `API_TIMEOUT_MS` (30000) es cuánto se espera a la API. `LOGGING_STRUCTURED_FORMAT_CONSOLE` pone los registros de la API en JSON (`logstash` o `ecs`); la imagen trae `logstash`, y definirla vacía vuelve al texto plano. La API escucha en `PORT` (8080 si no se define; `SERVER_PORT`, si existe, gana).

## Imágenes
El `Dockerfile` de este repositorio y el de [la web](https://github.com/DevNation593/client-factura-facil) construyen `einvoice-api` (API y worker, según `EINVOICE_WORKER_ENABLED`) y `einvoice-web`; ninguna corre como root. Para usar API keys, un sistema externo necesita la API publicada detrás del proxy de entrada (solo `/api/v1/**`, sin `/api/v1/auth/**`), mientras la web la llama por la red interna. Las imágenes base van por etiqueta, no por digest. El despliegue actual es Vercel sin worker (sección «Vercel»); Google Cloud Run, con worker continuo, queda como alternativa.

## Vercel (sin worker continuo)
Es el despliegue actual: la API corre en Vercel (preset `nestjs`, `vercel.json`) y no hay worker ni RabbitMQ. Lo que antes hacía el worker lo hacen dos cosas dentro de la API:

- **Trabajo en segundo plano** tras cada petición que escribe en el `outbox` (emisión, reintento, entrega, aviso de prueba): `waitUntil` de `@vercel/functions` intenta llevar ese comprobante hasta donde se pueda, durante como máximo `EINVOICE_INLINE_BUDGET_MS` (50 000). Es un adelanto, no una garantía. Los correos de la cuenta (confirmar el correo, cambiar la contraseña) también salen con `waitUntil` tras responder; no se reintentan: si uno falla, se vuelve a pedir.
- **El tick**: `POST /api/v1/internal/tick`, que Supabase (`pg_cron` + `pg_net`) llama cada minuto. Encola lo vencido, despacha el `outbox` en proceso (con `SKIP LOCKED`, llamando a los mismos manejadores que consumía RabbitMQ; los avisos a sistemas externos, al final, para que un receptor lento no frene al SRI ni al correo) y ejecuta las tareas periódicas que les toquen (reclamadas en `scheduled_task_runs`, migración `V23`). Si Vercel corta una función a mitad de una llamada al SRI, el comprobante queda en `SENDING` y el tick siguiente, al vencer el plazo de envío, consulta la autorización antes de reenviar nada.

Se usa `pg_cron` de Supabase porque el cron de Vercel en el plan Hobby corre como máximo una vez al día.

**Modo tick.** Está activo cuando `EINVOICE_TICK_SECRET` tiene al menos 32 caracteres. Sin secreto, o con uno corto (se avisa en el registro con su longitud, nunca con el valor), el modo queda apagado, la ruta responde `404` y todo funciona como en el modo con worker.

### Variables en Vercel
Todas en el entorno *Production*. Las variables generales (`DATABASE_URL`, `REDIS_URL`, `S3_*`, `EINVOICE_MASTER_KEY`, `EINVOICE_JWT_SECRET`, `EINVOICE_WEB_URL`, `SRI_ENABLED_ENVIRONMENTS`, etc.) son las de la sección «Variables sensibles». Las propias de este modo:

| Variable | Valor | Notas |
|---|---|---|
| `EINVOICE_WORKER_ENABLED` | `false` | La API no arranca consumidores. Con `false`, `RABBITMQ_URL` no hace falta y no se define. |
| `EINVOICE_TICK_SECRET` | 32 caracteres o más | Solo en *Production*: en *Preview* abriría la ruta del tick en despliegues de prueba. Recomendado: 64 caracteres, `openssl rand -hex 32`. |
| `EINVOICE_TICK_BUDGET_MS` | `45000` (por defecto) | Duración de un tick. Con modo tick, `SRI_CONNECT_TIMEOUT` + `SRI_READ_TIMEOUT` debe ser menor: si no, la API no arranca. |
| `EINVOICE_INLINE_BUDGET_MS` | `50000` (por defecto) | Duración del intento en segundo plano tras una petición. Debe ser mayor que `SRI_CONNECT_TIMEOUT` + `SRI_READ_TIMEOUT`: si no, el segundo plano no hace nada (se avisa al arrancar) y todo espera al tick. |
| `SRI_CONNECT_TIMEOUT` | `5s` | Por defecto son 10 s. Con `SRI_READ_TIMEOUT=20s` suman 25 s, que caben en el presupuesto. |
| `SRI_READ_TIMEOUT` | `20s` | Por defecto son 60 s, que no caben en un tick de 45 s. |
| `DB_POOL_SIZE` | `3` (recomendado con el pooler 6543) | Si no se define vale 1 con `VERCEL=1`, y con 1 un bucket lento deja sin base a toda la instancia: firmar y archivar suben al bucket con la transacción abierta (hasta 105 s por archivo), y con Fluid compute el trabajo en segundo plano y el tick comparten instancia y pool con las peticiones, que esperarían por esa única conexión. El pooler en modo transacción admite varias por instancia; con el de sesión (5432) dejarlo en 1. |
| `EINVOICE_DB_SEARCH_PATH_FROM_ROLE` | `true` | Con el pooler en modo transacción `SET search_path` no sobrevive entre transacciones; el esquema lo fija el rol (ver abajo). |
| `EINVOICE_TRUSTED_PROXY_HOPS` | 1 (por defecto) | Ver «IP del cliente en Vercel». |

La función necesita al menos 90 s de duración máxima, y `waitUntil` comparte ese límite: lo que no termina al vencer se cancela. El presupuesto del tick (45 s) y el del intento en segundo plano (50 s) deciden cuándo se empieza lo último, no cuándo termina: solo se comprueba que quepa una llamada al SRI (25 s con los plazos de la tabla), y un envío incierto puede encadenar dos (consultar la autorización y, si el SRI no lo conoce, reenviar: hasta 50 s). Empezado en el último momento posible, acaba unos 75 s después de la petición. `vercel.json` no declara `maxDuration`: con el preset `nestjs` una clave `functions` que no coincide con una función hace fallar el despliegue, y con Fluid compute (activado por defecto) el plazo por defecto son 300 s, en los planes Hobby y Pro. Se comprueba en el proyecto, en *Settings → Functions*, o con `vercel inspect <url-del-despliegue> --json` (campo `timeout`). Si fuera menor de 90 s, subirlo en el panel.

### Base de datos: pooler y esquema
- **La API y el tick** se conectan al pooler de Supabase en **modo transacción** (puerto `6543`, mismo host que el de sesión; usuario `<rol>.<ref-del-proyecto>`). Cada función serverless abre su propia conexión y el modo sesión (5432) se agota enseguida (`EMAXCONNSESSION`). En ese modo `SET` no sobrevive entre transacciones, los bloqueos de sesión no funcionan y las sentencias preparadas con nombre no se admiten: la aplicación en operación solo usa bloqueos consultivos de transacción, así que funciona; por eso el esquema va en el rol y `EINVOICE_DB_SEARCH_PATH_FROM_ROLE=true` evita el `SET` por conexión.
- **Las migraciones siguen por el 5432** (modo sesión): el migrador toma un bloqueo de sesión y hace `SET search_path` (`src/database/migrator.ts`). El secret `DATABASE_URL` del entorno `production` de GitHub (workflow `migrate.yml`) conserva el puerto 5432; solo la variable `DATABASE_URL` de Vercel cambia al 6543.
- `DATABASE_URL` de Vercel: `postgresql://<rol>.<ref-del-proyecto>:<contraseña>@<host-del-pooler>:6543/postgres?sslmode=require&currentSchema=einvoice`.
- El rol con el que opera la API (el de la `DATABASE_URL`, sin el sufijo del proyecto) debe llevar el esquema en su `search_path`. Una vez, en el editor SQL de Supabase:

```sql
ALTER ROLE <rol> IN DATABASE postgres SET search_path = einvoice, public, extensions;
```

  Cuidado: si `<rol>` es `postgres`, cambia el `search_path` de todo lo que use ese rol en esa base (el editor SQL, otras aplicaciones). Conviene un rol propio para la API. `infra/postgres/roles.sql` crea `einvoice_migrator` y `einvoice_app`, pero está pensado para el esquema `public`: no da permisos sobre `einvoice`, y no se ha probado en Supabase; no se debe asumir que sirva tal cual (si se usa, habría que adaptar los permisos al esquema `einvoice`). Se aplica a las conexiones nuevas. Sin esto, y con `EINVOICE_DB_SEARCH_PATH_FROM_ROLE=true`, las consultas no encuentran las tablas.

### IP del cliente en Vercel
La ruta del tick limita por IP los intentos con secreto equivocado (10 por minuto y cliente), y la IP sale de `X-Forwarded-For` contando `EINVOICE_TRUSTED_PROXY_HOPS` entradas desde la derecha (`src/identity/client-address.ts`). Un valor mayor de lo que corresponde deja que quien llama elija su IP (y evada el límite, o agote el de otro); uno menor (solo posible con un proxy propio delante, porque el mínimo es 1) hace que todos los clientes compartan la IP de ese proxy. El valor correcto depende de lo que Vercel haga con la cabecera, y eso no se deduce del repositorio. El valor por defecto (1) es correcto si Vercel reemplaza la cabecera por la IP de quien llama, que es lo que documenta para `X-Forwarded-For`. Para comprobarlo en el despliegue real hace falta que Redis funcione y que `REDIS_URL` esté definida en Vercel (si falta, la API no falla: usa `redis://localhost:6379` por defecto, nada responde, el límite deja pasar y la prueba siempre da `401`; ponerla en la lista de comprobación del despliegue). Se envían diez llamadas con un secreto equivocado, cada una con un `X-Forwarded-For` inventado distinto, y una undécima con otro valor:

```bash
for i in $(seq 1 11); do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "X-Forwarded-For: 203.0.113.$i" \
    -H 'Authorization: Bearer incorrecto' https://<dominio-de-la-api>/api/v1/internal/tick
done
```

Lo esperable son diez `401` y un `429` al final: el límite cuenta la IP real y la cabecera inventada no sirve para evadirlo. Si con el valor 1 (el mínimo; `EINVOICE_TRUSTED_PROXY_HOPS` no admite menos) la undécima da `401` y Redis funciona, Vercel deja pasar la cabecera de quien llama y la API toma la entrada inventada: el límite por IP no es fiable en ese despliegue, y la defensa sigue siendo el secreto aleatorio (32 caracteres como mínimo; 64 recomendados). La prueba bloquea esa IP del tick hasta que acabe el minuto; no hacerla desde la IP de Supabase. Si hay un proxy propio delante de Vercel (por ejemplo Cloudflare), ese proxy cuenta como un salto más.

### Secretos y programación en Supabase
Activar las extensiones `pg_cron` y `pg_net` (*Database → Extensions*). El secreto y la dirección van en Vault, y la tarea los lee al ejecutarse: no quedan escritos en la definición de la tarea (`cron.job`).

```sql
-- Una vez. El valor es el mismo que EINVOICE_TICK_SECRET en Vercel.
select vault.create_secret('<secreto-del-tick>', 'einvoice_tick_secret', 'Secreto del tick de la API');
select vault.create_secret('https://<dominio-de-la-api>/api/v1/internal/tick', 'einvoice_tick_url', 'Dirección del tick de la API');

-- Cada minuto. timeout_milliseconds = 55000: el valor por defecto de pg_net (2 s) cancelaría el tick.
select cron.schedule(
  'einvoice-tick',
  '* * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'einvoice_tick_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'einvoice_tick_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
  $$
);
```

Hasta que `pg_net` la envía, la petición, con sus cabeceras y el secreto ya descifrado, espera en `net.http_request_queue`, que pueden leer los roles de la base con acceso a ella: no darles acceso a quien no deba conocer el secreto.

### Ponerlo en marcha en producción (en orden)
1. **Migración `V23`** (`scheduled_task_runs`): llega a `main` y la aplica el workflow `migrate.yml`. Comprobar que corrió antes de seguir (lanzar el workflow a mano con `info`, o mirar que exista la tabla `einvoice.scheduled_task_runs`).
2. **Rol**: ejecutar el `ALTER ROLE … SET search_path` de arriba.
3. **Secreto**: `openssl rand -hex 32` (64 caracteres, lo recomendado; el mínimo es 32); guardarlo en un gestor, no en el chat ni en el repositorio.
4. **Variables en Vercel** (*Production*): las de la tabla, con `DATABASE_URL` por el puerto 6543, `DB_POOL_SIZE=3` y `EINVOICE_WORKER_ENABLED=false`. Comprobar que `REDIS_URL` está definida: si falta, la API arranca igual, pero apunta a `localhost` y se queda sin límites de peticiones (tampoco el del tick). Quitar `RABBITMQ_URL`.
5. **Redeploy** del despliegue de producción: las variables nuevas no llegan a los ya desplegados.
6. **Vault**: crear `einvoice_tick_secret` y `einvoice_tick_url` con el mismo valor del paso 3.
7. **Programar**: `cron.schedule` de arriba.
8. **Verificar** (tras uno o dos minutos):

```sql
-- Que la tarea corre (solo dice que la petición se encoló, no cómo respondió la API).
select status, return_message, start_time from cron.job_run_details
 where jobid = (select jobid from cron.job where jobname = 'einvoice-tick')
 order by start_time desc limit 5;

-- La respuesta HTTP: se guarda 6 horas. Esperado: status_code 200 y timed_out false.
select id, status_code, timed_out, error_msg, left(content, 200) as respuesta, created
  from net._http_response order by created desc limit 5;
```

   Un `200` trae `{"dispatched":…,"tasks":[…],"elapsedMs":…}`.
9. **Probar de punta a punta**: emitir un comprobante en pruebas (`SRI_ENABLED_ENVIRONMENTS=1`) y comprobar que llega a `AUTHORIZED` sin intervención.

**Detenerlo**: `select cron.unschedule('einvoice-tick');` Los comprobantes ya encolados siguen en el `outbox` y se retoman al volver a programarlo (el segundo plano tras cada petición sigue adelantando lo suyo).

**Rotar el secreto**:
1. Generar otro con `openssl rand -hex 32`.
2. Cambiar `EINVOICE_TICK_SECRET` en Vercel y hacer redeploy.
3. Actualizar Vault: `select vault.update_secret((select id from vault.secrets where name = 'einvoice_tick_secret'), '<secreto-nuevo>');`
4. Entre el paso 2 y el 3 los ticks responden `401`: es un fallo por minuto, muy por debajo del límite, y el siguiente tick tras el paso 3 se recupera solo.

### Cuándo responde qué
| Respuesta | Causa |
|---|---|
| `404` | El modo tick está apagado: falta `EINVOICE_TICK_SECRET`, tiene menos de 32 caracteres o no se hizo redeploy tras definirla. |
| `401` | El secreto de Vault no es el de Vercel (o la cabecera no es `Authorization: Bearer <secreto>`). |
| `429` | Límite: 10 llamadas con secreto equivocado por minuto desde la misma IP (la de pg_net) bloquean el tick desde esa IP hasta que acaba el minuto, a propósito; el minuto siguiente se recupera. También 30 llamadas válidas por minuto en total. |
| `timed_out = true` en `net._http_response` | El tick pasó de `timeout_milliseconds` (55 000) o la función se cortó. Un caso aislado puede ser un comprobante que encadenó dos llamadas lentas al SRI; si se repite, revisar los plazos del SRI y la duración máxima de la función. |
| `EMAXCONNSESSION` en los registros de Vercel | La API usa el pooler de sesión (5432): cambiar `DATABASE_URL` al 6543 con `EINVOICE_DB_SEARCH_PATH_FROM_ROLE=true`. |

### Worker y tick a la vez
Pueden convivir sin trabajo doble sobre el `outbox`, que se reclama con `SKIP LOCKED`. Las tareas periódicas son otra cosa: las del worker (`FixedDelayScheduler`) no usan `scheduled_task_runs` y no se coordinan con el tick, que es el único que reclama allí, así que pueden solaparse. Son idempotentes y no dañan, pero no tiene sentido duplicarlas: usar solo uno de los dos. Con el worker, `EINVOICE_WORKER_ENABLED=true` y `RABBITMQ_URL` (Cloud Run, abajo); sin él, el tick.

### Lo que este modo no hace
No hay RabbitMQ: nada se publica en una cola, así que no hay cola de mensajes muertos y los avisos y entregas vencidos los recoge el tick. El avance de un comprobante depende de que el tick corra cada minuto: si `pg_cron` se detiene, solo avanza lo que adelanta el segundo plano de cada petición.

## Google Cloud Run (alternativa con worker continuo)
Ya no es el despliegue actual: queda como alternativa cuando se quiera un worker continuo con RabbitMQ en vez del tick. Tres servicios de Cloud Run con dos imágenes: `einvoice-api` y `einvoice-worker` con la imagen de este repositorio (`EINVOICE_WORKER_ENABLED` `false` y `true`), y `einvoice-web` con la de la web. PostgreSQL (Supabase), RabbitMQ (CloudAMQP) y Redis (Redis Cloud) siguen fuera de Google y se alcanzan por sus URL.

**Lo que las imágenes ya resuelven.** Las dos:
- escuchan en el puerto que Cloud Run da en `PORT`;
- corren con el usuario sin privilegios `node`;
- se construyen en dos etapas: la final solo lleva Node, las dependencias de producción y la aplicación;
- no guardan nada en disco: lo que escriben va a `/tmp`, que en Cloud Run vive en memoria y cuenta contra el límite de memoria;
- cierran de forma ordenada con SIGTERM: Cloud Run lo envía y mata la instancia 10 s después; la API deja de aceptar peticiones, espera las que están en curso (como mucho 8 s, `src/observability/lifecycle.ts`) y cierra conexiones, y la web termina enseguida.

En la API, además:
- las dependencias van en una capa propia, que solo se rehace cuando cambian los `package*.json`, así que un cambio de código sube solo la capa de `dist/`;
- `node` es el proceso 1 y recibe SIGTERM directamente;
- los registros salen en JSON por la salida estándar con `severity` (DEBUG, INFO, WARNING, ERROR), `message` y la traza de los errores en `stack_trace`, que es lo que Cloud Logging y Error Reporting leen.

Los registros de la web son texto: Cloud Logging los guarda como INFO (salida estándar) o ERROR (salida de errores).

**Construir y subir las imágenes.** Cloud Run solo ejecuta imágenes `linux/amd64`, así que hay que pedirla al construir desde un Mac con ARM. En las dos imágenes ambas etapas son amd64, porque las dependencias llevan binarios nativos (por ejemplo `argon2`). Las imágenes van a Artifact Registry:

```bash
export PROJECT=mi-proyecto REGION=us-east1 TAG=$(git rev-parse --short HEAD)
export REPO=$REGION-docker.pkg.dev/$PROJECT/einvoice
gcloud artifacts repositories create einvoice --repository-format=docker --location=$REGION
gcloud auth configure-docker $REGION-docker.pkg.dev
docker build --platform linux/amd64 -t $REPO/api:$TAG .                          # este repositorio
docker build --platform linux/amd64 -t $REPO/web:$TAG ../client-factura-facil    # la web
docker push $REPO/api:$TAG && docker push $REPO/web:$TAG
```

Se despliega con la etiqueta del commit, nunca con `latest`, para saber qué corre y poder volver a la anterior. La imagen de la API también se construye con Cloud Build (`gcloud builds submit --tag …` o un activador de Cloud Run), que ya corre en linux/amd64.

**Secretos.** Van en Secret Manager y Cloud Run los entrega como variables de entorno. Cada servicio usa su propia cuenta de servicio con `roles/secretmanager.secretAccessor` sobre sus secretos, y ningún secreto va en `--set-env-vars` ni en la imagen. Cada uno se crea una vez y se rota añadiendo una versión:

```bash
printf '%s' 'postgresql://…?currentSchema=einvoice&sslmode=require' | gcloud secrets create einvoice-database-url --data-file=-
# Igual con einvoice-rabbitmq-url, einvoice-redis-url, einvoice-master-key, einvoice-jwt-secret,
# einvoice-metrics-token, einvoice-smtp-password y einvoice-session-secret (este, de la web).
# El bucket: privado, con versionado, y una clave HMAC de una cuenta de servicio que solo puede tocar sus objetos.
gcloud storage buckets create gs://einvoice-produccion --location=$REGION --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://einvoice-produccion --versioning
gcloud iam service-accounts create einvoice-storage
gcloud storage buckets add-iam-policy-binding gs://einvoice-produccion \
  --member=serviceAccount:einvoice-storage@$PROJECT.iam.gserviceaccount.com --role=roles/storage.objectAdmin
gcloud storage hmac create einvoice-storage@$PROJECT.iam.gserviceaccount.com
# Su accessId y su secret van a los secretos einvoice-s3-access-key-id y einvoice-s3-secret-access-key.
gcloud iam service-accounts create einvoice-api
gcloud secrets add-iam-policy-binding einvoice-database-url \
  --member=serviceAccount:einvoice-api@$PROJECT.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
```

Con `:latest`, una versión nueva del secreto llega con la siguiente revisión, no a las instancias que ya corren: después de rotar hay que desplegar otra vez. `EINVOICE_MASTER_KEY` no se rota así: cambiarla deja ilegibles los certificados guardados. Las variables que no son secretas (`S3_BUCKET`, `S3_ENDPOINT`, `EINVOICE_WEB_URL`, `SRI_ENABLED_ENVIRONMENTS`, `EINVOICE_PROVIDER_RUC` —obligatoria en la API y en el worker cuando la anterior incluye `2`—, `DELIVERY_EMAIL_*`, `MAIL_HOST`, etc.) van con `--set-env-vars`.

**API.** La autenticación la hace la propia aplicación (tokens y API keys), así que el servicio admite invocaciones sin IAM. Solo la alcanza la web, por la red interna (ver «IP del cliente» más abajo):

```bash
SECRETOS=DATABASE_URL=einvoice-database-url:latest,RABBITMQ_URL=einvoice-rabbitmq-url:latest,REDIS_URL=einvoice-redis-url:latest,EINVOICE_MASTER_KEY=einvoice-master-key:latest,EINVOICE_JWT_SECRET=einvoice-jwt-secret:latest,EINVOICE_METRICS_TOKEN=einvoice-metrics-token:latest,S3_ACCESS_KEY_ID=einvoice-s3-access-key-id:latest,S3_SECRET_ACCESS_KEY=einvoice-s3-secret-access-key:latest
BUCKET=S3_BUCKET=einvoice-produccion,S3_ENDPOINT=https://storage.googleapis.com
gcloud run deploy einvoice-api --image=$REPO/api:$TAG --region=$REGION \
  --service-account=einvoice-api@$PROJECT.iam.gserviceaccount.com --allow-unauthenticated --ingress=internal \
  --cpu=1 --memory=1Gi --cpu-boost --concurrency=80 --min-instances=0 --max-instances=4 \
  --set-env-vars=EINVOICE_WORKER_ENABLED=false,EINVOICE_WEB_URL=https://app.ejemplo.ec,SRI_ENABLED_ENVIRONMENTS=1,EINVOICE_TRUSTED_PROXY_HOPS=2,DB_POOL_SIZE=5,$BUCKET \
  --set-secrets=$SECRETOS \
  --startup-probe=httpGet.path=/actuator/health/readiness,periodSeconds=5,timeoutSeconds=3,failureThreshold=48 \
  --liveness-probe=httpGet.path=/actuator/health/liveness,periodSeconds=30,timeoutSeconds=3,failureThreshold=3
```

- **Memoria**: 1 GiB deja holgura a Node, a la validación XSD (libxml2 en WebAssembly) y a la generación del RIDE; con menos conviene medir con carga.
- **Arranque**: `--cpu-boost` da CPU extra mientras arranca: el arranque de NestJS y la conexión a PostgreSQL, RabbitMQ y Redis tardan más con 1 vCPU. La prueba de arranque da hasta 240 s.
- **Sondas**: la de arranque y la de vida solo miran el estado interno de la aplicación, no la base ni RabbitMQ, para que una caída de estos no haga que Cloud Run reinicie instancias sanas una y otra vez.
- **Instancias**: `--min-instances=1` evita la espera del primer arranque a cambio de pagar una instancia siempre encendida.
- **Conexiones a la base**: con worker continuo la API y el worker usan el pooler en modo sesión (5432; el 6543 es para la API en Vercel, sección «Vercel»). Cada instancia abre hasta `DB_POOL_SIZE` y en reposo se queda con una. El pooler de Supabase en modo sesión da a cada una su propia conexión real, y rechaza las que pasan de su *Pool Size* (Database → Settings): `--max-instances` × `DB_POOL_SIZE` de la API más el `DB_POOL_SIZE` del worker debe quedar por debajo, con margen para las migraciones y las herramientas. Con los valores de aquí son 4 × 5 + 8 = 28; si el plan de Supabase da menos, bajar `--max-instances` o el `DB_POOL_SIZE` de la API (las transacciones son cortas: 3 bastan con poca carga).
- **Métricas**: sin `EINVOICE_METRICS_TOKEN` no se recalculan, así que ninguna instancia consulta la base ni el broker para ellas.

**Worker.** Es la misma imagen como servicio aparte: consume RabbitMQ y tiene tareas periódicas, así que necesita CPU aunque no reciba peticiones, y no sirve un Cloud Run Job, que termina. No recibe tráfico: solo responde a las sondas.

```bash
gcloud run deploy einvoice-worker --image=$REPO/api:$TAG --region=$REGION \
  --service-account=einvoice-api@$PROJECT.iam.gserviceaccount.com --no-allow-unauthenticated --ingress=internal \
  --cpu=1 --memory=1Gi --cpu-boost --no-cpu-throttling --min-instances=1 --max-instances=1 \
  --set-env-vars=EINVOICE_WORKER_ENABLED=true,EINVOICE_WEB_URL=https://app.ejemplo.ec,SRI_ENABLED_ENVIRONMENTS=1,DB_POOL_SIZE=8,$BUCKET \
  --set-secrets=$SECRETOS \
  --startup-probe=httpGet.path=/actuator/health/readiness,periodSeconds=5,timeoutSeconds=3,failureThreshold=48 \
  --liveness-probe=httpGet.path=/actuator/health/liveness,periodSeconds=30,timeoutSeconds=3,failureThreshold=3
```

- **CPU siempre asignada** (`--no-cpu-throttling`) y una instancia fija: sin eso, Cloud Run congela la CPU entre peticiones y el worker deja de consumir.
- **Variables**: las de entrega, webhooks y SRI deben valer lo mismo que en la API.
- **Consumo**: el worker tiene en reposo un consumidor por cola y sube hasta `EINVOICE_WORKER_MAX_CONSUMERS` (4) mientras llegan mensajes seguidos; usa más conexiones que la API (`DB_POOL_SIZE=8`) porque sus consumidores y tareas periódicas las piden a la vez. Su latido (`EINVOICE_WORKER_POLL_INTERVAL_MS`, 2 s) consulta la base aunque no haya trabajo: subirlo reduce esas consultas a cambio de que un comprobante nuevo tarde más en empezar a procesarse.
- **Si Cloud Run reemplaza la instancia**: lo que estaba a medias vuelve a la cola (mensajes sin confirmar) o se retoma al vencer su plazo (`redelivery-lease`, `send-lease`).

**Web.**

```bash
gcloud run deploy einvoice-web --image=$REPO/web:$TAG --region=$REGION \
  --service-account=einvoice-web@$PROJECT.iam.gserviceaccount.com --allow-unauthenticated \
  --cpu=1 --memory=512Mi --cpu-boost --min-instances=0 --max-instances=4 \
  --network=default --subnet=default --vpc-egress=all-traffic \
  --set-env-vars=API_BASE_URL=https://einvoice-api-…-ue.a.run.app,APP_BASE_URL=https://app.ejemplo.ec,TRUSTED_PROXY_HOPS=1 \
  --set-secrets=SESSION_SECRET=einvoice-session-secret:latest
```

- **Puerto**: Cloud Run da `PORT=8080` y la web escucha ahí; no hace falta `--port`.
- **Dominio**: el propio se asigna con un balanceador HTTPS externo o con el mapeo de dominios de Cloud Run, y `APP_BASE_URL` y `EINVOICE_WEB_URL` deben ser esa dirección `https`. Con balanceador, `TRUSTED_PROXY_HOPS=2` (ver «IP del cliente»).
- **Llamadas a la API**: la web llega a la API por su URL `run.app`, a través de la VPC: la API va con `--ingress=internal` y la web con salida directa a la VPC (`--network`, `--subnet`, `--vpc-egress=all-traffic`), en una subred con acceso privado a Google (`gcloud compute networks subnets update default --region=$REGION --enable-private-ip-google-access`). Los sistemas externos con API key necesitan otra entrada: un balanceador que publique solo `/api/v1/**` sin `/api/v1/auth/**`, con la API en `--ingress=internal-and-cloud-load-balancing`.

**IP del cliente.** Los endpoints públicos de `/api/v1/auth` limitan los intentos por IP, y la IP sale de `X-Forwarded-For`. El frente de Google *añade* la IP de quien llama al final de esa cabecera en vez de reemplazarla, y lo que queda a su izquierda lo escribe quien llama. Por eso la web y la API no toman la primera entrada, sino la que queda en la posición N contando desde la derecha, con N el número de proxies de confianza que añaden la suya:

| Servicio | Variable | Web detrás del frente de Google | Web detrás de un balanceador HTTPS |
|---|---|---|---|
| Web | `TRUSTED_PROXY_HOPS` | 1: la IP que añade el frente | 2: el balanceador añade la IP del navegador y luego la suya |
| API | `EINVOICE_TRUSTED_PROXY_HOPS` | 2 | 2 |

- **En la API son 2 en los dos casos**: la web le pasa una sola entrada, la IP del navegador que ya calculó, y el frente de Google añade detrás la de la web. Si el camino interno no añadiera ninguna, la única entrada sería la de la web y se tomaría esa: con menos entradas que N vale la primera, porque todas las puso un proxy de confianza.
- **Por eso la API no puede quedar abierta a internet** (`--ingress=all`): quien la llamara directo pondría una entrada inventada delante de la suya y elegiría la IP con la que se le cuenta. Un balanceador delante de la API no cambia el número: añade la IP real y luego la suya, y la segunda desde la derecha sigue siendo la real.
- **Un N equivocado**: mayor de lo que corresponde, quien llama elige su IP; menor, todos los usuarios comparten la IP de un proxy, y con ella el cupo de 20 peticiones por minuto, y los ingresos empiezan a fallar con `429 RATE_LIMITED`.
- **Fuera de Cloud Run** las dos valen 1 por defecto, que es lo correcto en el compose: la web llama directo a la API y deja una sola entrada, y un proxy de entrada que reemplaza la cabecera (o que añade la suya al final) deja la buena en la última posición.

**Antes de abrirlo al público.**
- **Listas de IP permitidas**: si Supabase, CloudAMQP o Redis Cloud filtran por IP, la salida de Cloud Run necesita una IP fija (salida a la VPC con Cloud NAT y una dirección reservada).
- **Migraciones**: no corren al arrancar. Las aplica el workflow `.github/workflows/migrate.yml` al llegar a `main` (o `npm run migrate` con la `DATABASE_URL` de producción), con el entorno `production` de GitHub y su secret `DATABASE_URL`. Vercel despliega `main` al mismo tiempo, así que la migración no siempre termina antes que el despliegue. Una migración que rompa la versión anterior obliga a desplegar con todo el tráfico de golpe (no por porcentajes) o a partirla en dos versiones.
- **Administrador de la plataforma**: con la base ya migrada, `npm run admin:create -- correo@ejemplo.com` con la `DATABASE_URL` de producción, desde una terminal (o `node dist/identity/admin-cli.js correo@ejemplo.com` en la imagen). No hay otra vía ([doc 10](10-security.md)).
- **Región**: `us-east1` es solo un ejemplo. Conviene la más cercana a la base de Supabase (y a los usuarios); `southamerica-west1` (Santiago) o `us-east1` suelen ser las de menor latencia desde Ecuador.

## CI/CD
Objetivo: format + tests + SAST/SCA + SBOM -> build OCI -> firma/scan de imagen -> migración controlada (workflow `migrate.yml`) -> deploy canary -> smoke test -> rollback de aplicación sin revertir arbitrariamente migraciones destructivas. Test de restore previo a grandes cambios.

Desde el 2026-10-13 el sistema vive en dos repositorios públicos de DevNation593, cada uno con su workflow. El de este hace: lint, tipos, pruebas unitarias, golden y de integración de la API, auditoría de dependencias (`npm audit`), verificación de los XSD y construcción de la imagen. El de [la web](https://github.com/DevNation593/client-factura-facil): lint, tipos, pruebas, auditoría de dependencias, SBOM, imagen y la comprobación de que su copia del contrato es la de este repositorio. No firman ni analizan imágenes, no publican y no despliegan. No usan Code Security de GitHub (ni revisión de dependencias en los pull requests ni Dependabot); las dependencias se revisan con `npm audit`.

## SLO, backup, alertas
Objetivo: monitorear p95 API, colas, SRI, DLQ, disco, conexiones, certificaciones, expiración certificados y almacenamiento. Backup diario con PITR PostgreSQL y versionado objetos; RPO/RTO aprobados; restauración ensayada. Job reconciliador de estados SRI y verificador de hashes de objetos.

Hoy existen las métricas de comprobantes, colas, outbox, entregas, certificados, artefactos y llamadas al SRI, con sus alertas de partida (`infra/observability/prometheus-alerts.yml`); los scripts de respaldo y restauración, ensayados en local; el reconciliador y el verificador de huellas. Faltan p95 de la API como objetivo, disco y conexiones, PITR, RPO y RTO acordados y un Prometheus desplegado. Detalle en el [doc 15](15-produccion.md).

## Fuentes oficiales y control de cambios
- [SRI — Facturación electrónica](https://www.sri.gob.ec/facturacion-electronica): ficha técnica esquema off-line v2.34 (julio 2026), XSD y normativa.
- [SRI — registro de proveedores (28-07-2026)](https://www.sri.gob.ec/detalle-noticias?idnoticia=1318&marquesina=1): Resolución NAC-DGERCGC26-00000027.
- [SRI — adhesión y firma](https://www.sri.gob.ec/herramienta-de-comprobantes-electronicos).

> **Límite jurídico/técnico:** estos documentos son una especificación de ingeniería, no sustituyen los XSD oficiales, la ficha técnica integral, las resoluciones publicadas en Registro Oficial ni asesoría tributaria. Antes de pasar a producción, congelar versiones de normativa, XSD y catálogos, y ejecutar la matriz de conformidad con el ambiente de certificación del SRI. El detalle y fechas de entrada en vigor de cada reforma deben corroborarse en su texto normativo publicado.
