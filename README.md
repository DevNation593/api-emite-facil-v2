# Facturación electrónica Ecuador — API (api-emite-facil-v2)

API y worker de facturación electrónica del SRI de Ecuador, en NestJS 12 (Express 5) con TypeScript estricto. El contrato HTTP está en `contracts/openapi.yaml` y el esquema de base de datos en las migraciones Flyway de `db/migration`.

Emite la factura y las notas de crédito y débito. Cada emisión calcula, numera, genera el XML y lo valida contra el XSD del SRI en una sola transacción con su `Idempotency-Key`, y deja el comprobante en `RESERVED` con un evento `DOCUMENT_RESERVED` en el outbox. El worker lo lleva hasta `AUTHORIZED`: relay del outbox a RabbitMQ con confirmaciones, firma XAdES-BES verificada con el perfil del SRI, envío a la recepción, conciliación de envíos inciertos consultando antes de reenviar, consulta de la autorización con reintentos crecientes, cola de mensajes muertos y recogida de atrasados. Un comprobante autorizado se archiva (XML autorizado y RIDE en PDF) y se entrega por correo, con su propio estado, reintentos crecientes y rechazos definitivos. Completan la API la identidad y multiempresa (cuentas, sesiones, autenticación por token o API key, empresas, roles y auditoría), los emisores y catálogos (establecimientos, puntos de emisión, catálogos del SRI, clientes, productos, secuenciales y custodia cifrada de certificados), los webhooks, la activación de producción y las métricas; ver [docs/route-inventory.md](docs/route-inventory.md).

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

3. Aplicar las migraciones con Flyway:

   ```bash
   docker compose --env-file .env -f infra/docker-compose.yml --profile migrate run --rm migrate
   # o, con las mismas variables del entorno: npm run migrate
   ```

   `npm run migrate` lee el `.env` de la raíz. Flyway corre dentro de la red de compose, donde `localhost` es el propio contenedor y la base se llama `postgres`. Por eso, si `DATABASE_URL` apunta a `localhost`, hay que definir `MIGRATE_DATABASE_URL` con la misma URL pero con el host `postgres` (por ejemplo `postgresql://app:change-me@postgres:5432/einvoice`). Sin ella se usa `DATABASE_URL` y la migración no llega a la base.

   `sslmode` en `DATABASE_URL`: sin él la conexión va sin TLS; en una base remota usar `sslmode=require` o superior. Se admiten `disable`, `require`, `verify-ca` (verifica la cadena, no el nombre) y `verify-full`; `prefer`, `allow` y `sslrootcert` se rechazan al arrancar.

4. Compilar y arrancar:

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

Los casos golden son archivos versionados que fijan el comportamiento observable (respuestas, XML, firma, RIDE y cálculos). Un cambio de comportamiento los actualiza a mano y se justifica en el pull request.

## Imagen

```bash
docker build -t einvoice-api .
```

Dos etapas sobre `node:24-bookworm-slim`; la final solo lleva `dist/`, las dependencias de producción, `resources/` y `contracts/`, y corre como el usuario `node` (sin root). Escucha en `PORT` (8080 por defecto).

## CI

`.github/workflows/ci.yml`: `api` (lint, tipos, unitarias, golden, integración, `npm audit`), `xsd-assets` (verifica los XSD) e `image` (construye y comprueba que no corre como root). `api` e `image` inician sesión en Docker Hub con los secrets del repositorio `DOCKERHUB_USERNAME` y `DOCKERHUB_TOKEN` (un token de acceso de solo lectura), porque las descargas anónimas desde los runners agotan su límite; sin ellos (PR desde un fork o de Dependabot) descargan sin cuenta.
