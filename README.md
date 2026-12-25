# Facturación electrónica Ecuador — API (api-emite-facil-v2)

API (y worker, opcional) de facturación electrónica del SRI de Ecuador, en NestJS 12 (Express 5) con TypeScript estricto. El contrato HTTP está en `contracts/openapi.yaml` y el esquema de base de datos en las migraciones SQL de `db/migration`.

Emite la factura y las notas de crédito y débito. Cada emisión calcula, numera, genera el XML y lo valida contra el XSD del SRI en una sola transacción con su `Idempotency-Key`, y deja el comprobante en `RESERVED` con un evento `DOCUMENT_RESERVED` en el outbox. El worker lo lleva hasta `AUTHORIZED` (en Vercel, sin worker continuo, lo hacen el trabajo en segundo plano tras la petición y un tick de Supabase cada minuto, ver [docs/13-deployment.md](docs/13-deployment.md)): relay del outbox a RabbitMQ con confirmaciones, firma XAdES-BES verificada con el perfil del SRI, envío a la recepción, conciliación de envíos inciertos consultando antes de reenviar, consulta de la autorización con reintentos crecientes, cola de mensajes muertos y recogida de atrasados. Un comprobante autorizado se archiva (XML autorizado y RIDE en PDF) y se entrega por correo, con su propio estado, reintentos crecientes y rechazos definitivos. Completan la API la identidad y multiempresa (cuentas, sesiones, autenticación por token o API key, empresas, roles y auditoría), los emisores y catálogos (establecimientos, puntos de emisión, catálogos del SRI, clientes, productos y su carga masiva desde Excel, secuenciales y custodia cifrada de certificados), los webhooks, la activación de producción y las métricas; ver [docs/route-inventory.md](docs/route-inventory.md).

La transmisión real sigue apagada mientras `SRI_ENABLED_ENVIRONMENTS` esté vacío. El correo de entrega está apagado mientras `DELIVERY_EMAIL_ENABLED` no sea `true`.

## Requisitos

- Node `>=24.14 <25` (ver `.nvmrc`) y npm.
- Docker (Docker Desktop en Windows): para la infraestructura local y para las pruebas de integración.

## Arranque en local

1. Copiar `.env.example` a `.env` (no se versiona) y reemplazar cada `change-me`. Además de lo que trae activo, la API exige `EINVOICE_MASTER_KEY` (32 bytes en Base64: `openssl rand -base64 32`) y `EINVOICE_JWT_SECRET` (al menos 32 bytes).
2. Levantar PostgreSQL, RabbitMQ, Redis y el servidor S3 local (`adobe/s3mock` en el puerto 9090, que crea el bucket `S3_BUCKET`; la API guarda ahí los archivos y no arranca sin `S3_*`):

   ```bash
   docker compose --env-file .env -f infra/docker-compose.yml up -d
   ```

3. Aplicar las migraciones:

   ```bash
   npm run migrate
   ```

   Compila y aplica las pendientes con la `DATABASE_URL` del `.env` de la raíz, sin Docker; `MIGRATE_DB_USER` y `MIGRATE_DB_PASSWORD`, si existen, mandan sobre las credenciales de la URL. El migrador (`src/database/migrator.ts`) aplica los `V<n>__<descripción>.sql` de `db/migration` en orden, cada uno en su transacción, con un bloqueo para que dos ejecuciones no se pisen, y guarda en `schema_migrations` la versión y la huella SHA-256 de cada uno. Si una migración aplicada cambia o su archivo falta, se detiene: una migración publicada no se edita, se añade otra. `npm run migrate -- validate` comprueba sin cambiar nada (también falla si hay pendientes) y `npm run migrate -- info` lista el estado. Sobre una base que migró Flyway, la primera ejecución importa su historial (`flyway_schema_history`, que no se borra) sin volver a aplicar nada.

   `sslmode` en `DATABASE_URL`: sin él la conexión va sin TLS; en una base remota usar `sslmode=require` o superior. Se admiten `disable`, `require`, `verify-ca` (verifica la cadena, no el nombre) y `verify-full`; `prefer`, `allow` y `sslrootcert` se rechazan al arrancar.

4. Crear la cuenta que entra al panel de administración (opcional):

   ```bash
   npm run admin:create -- correo@ejemplo.com
   ```

   Crea la cuenta en la base de `DATABASE_URL` y pide la contraseña (12 a 128 caracteres) sin mostrarla; sin terminal, la lee de la entrada estándar. Es la única vía: la API no concede ese permiso. Si el correo ya tiene cuenta, termina con error y no la cambia.

5. Compilar y arrancar:

   ```bash
   npm ci
   npm run build
   node --env-file=.env dist/main.js   # o npm run start con las variables ya exportadas
   ```

   Comprobación: `curl -s localhost:8080/actuator/health` devuelve `{"groups":["liveness","readiness"],"status":"UP"}`.

### Notas de operación

- **Readiness:** `/actuator/health/readiness` responde 200 solo cuando el servidor ya está escuchando (`main.ts` lo marca como listo); antes responde 503.
- **`DB_POOL_MIN_IDLE`** se acepta pero se ignora: `pg` no mantiene un mínimo de conexiones inactivas.
- La configuración es solo por variables de entorno (sin archivos). Nunca se registran contraseñas, tokens, claves ni certificados.

## Pruebas

| Comando | Qué corre |
| --- | --- |
| `npm run lint` / `npm run typecheck` | oxlint (con tipos) y `tsc --noEmit` |
| `npm run test:unit` | pruebas unitarias |
| `npm run test:golden` | casos de referencia versionados en `test/golden` |
| `npm test` | unitarias y golden |
| `npm run test:integration` | PostgreSQL, RabbitMQ, Redis y el servidor S3 reales con Testcontainers: **necesita Docker en marcha**. Compilar antes (`npm run build`): la prueba de SIGTERM arranca `dist/main.js` (se omite en Windows) |
| `test/load/run.sh` | prueba de carga con k6 contra una pila local desechable; necesita Docker y los puertos de la infraestructura libres. Ver [test/load/README.md](test/load/README.md) |

Los casos golden son archivos versionados que fijan el comportamiento observable (respuestas, XML, firma, RIDE y cálculos). Un cambio de comportamiento los actualiza a mano y se justifica en el pull request.

## Imagen

```bash
docker build -t einvoice-api .
```

Dos etapas sobre `node:24-bookworm-slim`; la final solo lleva `dist/`, las dependencias de producción, `resources/` y `contracts/`, y corre como el usuario `node` (sin root). Escucha en `PORT` (8080 por defecto).

## CI

`.github/workflows/ci.yml`: `api` (lint, tipos, unitarias, golden, integración, `npm audit`), `xsd-assets` (verifica los XSD) e `image` (construye y comprueba que no corre como root). `api` e `image` inician sesión en Docker Hub con los secrets del repositorio `DOCKERHUB_USERNAME` y `DOCKERHUB_TOKEN` (un token de acceso de solo lectura), porque las descargas anónimas desde los runners agotan su límite; sin ellos (PR desde un fork o de Dependabot) descargan sin cuenta. `.github/workflows/load.yml` corre la prueba de carga: a mano, o en su versión corta cuando un pull request toca `test/load/`.

`.github/workflows/migrate.yml`: al llegar a `main` aplica a la base de producción las migraciones pendientes (sin pendientes no cambia nada); también se lanza a mano desde Actions para `migrate`, `validate` o `info`. Usa el entorno `production` de GitHub (Settings → Environments, limitado a la rama `main`) con el secret `DATABASE_URL` y, si se migra con el usuario dueño del esquema, `MIGRATE_DB_USER` y `MIGRATE_DB_PASSWORD`. Vercel despliega `main` a la vez: una migración que rompa la versión anterior del código se parte en dos versiones (doc 13).
