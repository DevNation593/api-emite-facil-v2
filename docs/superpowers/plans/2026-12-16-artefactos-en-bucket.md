# Archivos en un bucket — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ningún archivo nuevo se guarda en PostgreSQL: artefactos, `.p12` cifrados y respuestas del SRI van a un bucket S3, y lo existente se traslada.

**Architecture:** Una interfaz `ObjectStore` con implementación S3 (`@aws-sdk/client-s3`) y otra en memoria. Los
dueños de cada columna (`ArtifactStore`, `CertificateService`, `SriAttemptLog`) suben el objeto antes de escribir la
fila en su transacción y leen comprobando el SHA-256. Dos tareas nuevas del worker trasladan lo existente y borran
huérfanos.

**Tech Stack:** NestJS 12 ESM, Kysely, `@aws-sdk/client-s3` 3.x, Testcontainers con `adobe/s3mock`.

**Spec:** `docs/superpowers/specs/2026-12-16-artefactos-en-bucket-design.md`

## Global Constraints

- Textos, comentarios y commits en español; identificadores en inglés; imports relativos con `.js`.
- Commits `tipo(ámbito): descripción`, sin línea de coautor ni de "Generated with".
- Claves: artefacto `tenants/<tenantId>/documents/<documentId>/<kind>/<sha256>`; certificado
  `tenants/<tenantId>/taxpayers/<taxpayerId>/certificates/<certificateId>/<sha256>`; respuesta del SRI
  `tenants/<tenantId>/documents/<documentId>/sri-attempts/<attemptId>/<sha256>`.
- Primero se sube, después la fila; un fallo del bucket lanza y deshace la transacción.
- Lectura: se compara el SHA-256; si falta o no coincide, error (500) y registro solo con identificadores.
- Las credenciales S3 nunca van a logs, errores, auditoría, outbox, RabbitMQ ni métricas.
- Variables: `S3_BUCKET` (obligatoria), `S3_ENDPOINT` (opcional), `S3_REGION` (por defecto `auto`),
  `S3_ACCESS_KEY_ID` y `S3_SECRET_ACCESS_KEY` (obligatorias), `S3_FORCE_PATH_STYLE` (por defecto `false`).
- Migración nueva: `V21__files_in_bucket.sql`; no se edita ninguna publicada ni se tocan los disparadores.
- Servidor local: `adobe/s3mock@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92`, puerto 9090,
  bucket inicial por `COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS`.
- El contrato HTTP y los casos golden no cambian.

## Review Focus

- Una fila de otra empresa con la misma clave: la clave siempre se arma con el `tenant_id` de la fila leída con filtro
  de empresa, nunca de la petición (prueba en Task 3).
- Bucket caído al firmar o al autorizar: la transacción se deshace, el comprobante no cambia de estado y no se
  reemite sin consultar (prueba en Task 3 y Task 5).
- Objeto alterado en el bucket: la descarga falla en vez de servir otro contenido (prueba en Task 3).
- Huérfano reciente o referenciado: la limpieza no lo borra (prueba en Task 8).
- Fila antigua con contenido en la base: se sigue sirviendo hasta que se traslade, y el traslado no la duplica
  (pruebas en Task 3 y Task 7).

---

### Task 1: ObjectStore, configuración y servidor S3 local

**Files:**
- Create: `src/storage/object-store.ts`, `src/storage/s3-object-store.ts`, `test/support/in-memory-object-store.ts`
- Modify: `package.json` (dependencia `@aws-sdk/client-s3`), `src/config/app-config.ts`, `test/support/test-env.ts`,
  `test/support/containers.ts`, `test/support/test-app.ts`, `src/storage/storage.module.ts`, `.env.example`,
  `infra/docker-compose.yml`
- Test: `test/unit/config/app-config.spec.ts`, `test/integration/storage/s3-object-store.int.spec.ts`

**Interfaces:**
- Produces:
  - `interface ObjectStore { put(key: string, body: Buffer): Promise<void>; get(key: string): Promise<Buffer | null>; list(prefix: string, after?: string): Promise<{ keys: Array<{ key: string; lastModified: Date }>; next: string | null }>; delete(key: string): Promise<void> }` y el token `OBJECT_STORE` en `object-store.ts`.
  - `class S3ObjectStore implements ObjectStore` con `constructor(config: StorageConfig)`.
  - `AppConfig.storage: StorageConfig = { bucket, endpoint: string | null, region, accessKeyId, secretAccessKey, forcePathStyle }`.
  - `StackHandle.s3Url` y `startTestApp` que pasa `S3_*` del stack.
  - `InMemoryObjectStore` para pruebas unitarias, con `failNext(error)` para simular caídas.

- [ ] **Step 1:** Pruebas de configuración: sin `S3_BUCKET`, `S3_ACCESS_KEY_ID` o `S3_SECRET_ACCESS_KEY` `loadConfig`
  lanza un error que nombra la variable; con todo, `storage` lleva los valores y `region` `auto`, `forcePathStyle`
  `false`, `endpoint` `null` por defecto. El mensaje de error nunca incluye el valor de la clave secreta.
- [ ] **Step 2:** Correr `npx vitest run --project unit test/unit/config/app-config.spec.ts` → FAIL.
- [ ] **Step 3:** Implementar `loadStorage(env)` en `app-config.ts`; añadir las variables a `testEnv`.
- [ ] **Step 4:** Prueba de integración `s3-object-store.int.spec.ts` contra s3mock: `put`+`get` devuelve los bytes;
  `get` de una clave inexistente devuelve `null`; `list` por prefijo pagina (con 3 claves y página de 2) y no devuelve
  claves de otro prefijo; `delete` la quita.
- [ ] **Step 5:** Implementar `S3ObjectStore` con `S3Client({ region, endpoint, forcePathStyle, credentials,
  requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })` (los checksums por
  defecto del SDK rompen GCS y otros compatibles); `NoSuchKey`/404 → `null`. Añadir `startS3()` a `containers.ts`,
  incluirlo en `startStack()` y `s3Url` en `StackHandle`; `startTestApp` pasa `S3_ENDPOINT`, `S3_BUCKET=einvoice`,
  `S3_FORCE_PATH_STYLE=true` y credenciales de prueba. Proveer `OBJECT_STORE` en `StorageModule` (exportado).
- [ ] **Step 6:** `npx vitest run --project integration test/integration/storage/s3-object-store.int.spec.ts` → PASS;
  `npm test` → PASS.
- [ ] **Step 7:** s3mock en `infra/docker-compose.yml` con healthcheck; variables en `.env.example`. Commit
  `feat(storage): almacén de objetos S3 y su configuración`.

### Task 2: Migración V21 y esquema

**Files:**
- Create: `db/migration/V21__files_in_bucket.sql`
- Modify: `src/database/schema.ts` (regenerado con `npm run db:codegen`), `test/integration/database/migrations.int.spec.ts`

**Interfaces:**
- Produces: `certificates.encrypted_p12_sha256 varchar(64) NULL`, `certificates.encrypted_p12` nullable,
  `sri_attempts.response_sha256 varchar(64) NULL`, `document_artifacts.content` nullable, tabla
  `document_artifact_moves (artifact_id uuid PRIMARY KEY, moved_at timestamptz NOT NULL)` sin clave foránea (como
  `artifact_integrity`).

- [ ] **Step 1:** Actualizar la prueba de migraciones a «V1–V21» con una aserción de que `document_artifacts.content`
  y `certificates.encrypted_p12` admiten nulos y `document_artifact_moves` existe.
- [ ] **Step 2:** Correrla → FAIL.
- [ ] **Step 3:** Escribir `V21` (solo `ALTER … DROP NOT NULL`, `ADD COLUMN` nulas y `CREATE TABLE`: no reescriben
  tablas). Regenerar `schema.ts`.
- [ ] **Step 4:** `migrations.int.spec.ts` y `schema-codegen.int.spec.ts` → PASS.
- [ ] **Step 5:** Commit `feat(storage): columnas de huella y traslado de archivos (V21)`.

### Task 3: Artefactos en el bucket

**Files:**
- Modify: `src/storage/artifact-store.ts`, `src/storage/storage.module.ts`, módulos que construyen `ArtifactStore`
  (`delivery.module.ts`, `orchestration.module.ts` si lo instancian), pruebas de integración que leen
  `document_artifacts.content`
- Create: `src/storage/object-keys.ts`
- Test: `test/integration/storage/artifact-store.int.spec.ts`, `test/unit/storage/object-keys.spec.ts`,
  `test/integration/storage/bucket-outage.int.spec.ts`

**Interfaces:**
- Consumes: `ObjectStore` (Task 1), columnas de Task 2.
- Produces: `artifactKey(tenantId, documentId, kind, sha256): string`, `certificateKey(tenantId, taxpayerId,
  certificateId, sha256): string`, `sriResponseKey(tenantId, documentId, attemptId, sha256): string`;
  `ArtifactStore(objects: ObjectStore)` con la misma API pública; `class StoredFileCorruptException extends Error`
  (identificadores, sin contenido).

- [ ] **Step 1:** Pruebas: `save` deja `content` nulo y el objeto en `artifactKey(...)`; `find` devuelve los bytes;
  un objeto alterado en el bucket hace que `find` lance `StoredFileCorruptException` y que la descarga responda 500
  sin contenido; un objeto ausente igual; una fila antigua con `content` en la base se sirve sin consultar el bucket;
  la descarga de un comprobante de otra empresa sigue siendo 404; con el bucket caído (`S3_ENDPOINT` a un puerto
  cerrado) `pipeline.advance` lanza y el comprobante sigue en su estado, sin fila de artefacto.
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar: `save` calcula la huella, `objects.put` y luego el `INSERT` sin `content`; `find` y
  `findForDownload` leen `sha256` y `content`; si `content` no es nulo lo devuelven, si no leen el objeto y verifican.
- [ ] **Step 4:** Ajustar las pruebas de integración existentes que leen `content` para leer del bucket con un
  ayudante `test/support/stored-files.ts` (`artifactBytes(db, objects, documentId, kind)`).
- [ ] **Step 5:** `npm test` y las suites de integración de `storage`, `delivery`, `orchestration`, `notes`,
  `billing` → PASS.
- [ ] **Step 6:** Commit `feat(storage): los artefactos de los comprobantes se guardan en el bucket`.

### Task 4: Certificados en el bucket

**Files:**
- Modify: `src/certificate/certificate.service.ts`, `src/certificate/certificate.module.ts`,
  `test/integration/certificate/certificate-api.int.spec.ts`, pruebas de `recovery` que lean `encrypted_p12`

**Interfaces:**
- Consumes: `certificateKey`, `ObjectStore`, `StoredFileCorruptException`.

- [ ] **Step 1:** Pruebas: al subir un certificado, `encrypted_p12` queda nulo, `encrypted_p12_sha256` lleva la huella
  del blob cifrado y el objeto en el bucket no contiene el `.p12` en claro; firmar con él funciona; con el blob alterado
  firmar falla con `StoredFileCorruptException`; un certificado antiguo con `encrypted_p12` en la base sigue firmando.
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar: subir el blob cifrado antes del `INSERT`; `signingMaterial` lee del bucket si la columna
  es nula, verifica la huella y descifra.
- [ ] **Step 4:** Suites `certificate`, `orchestration` y `recovery` → PASS.
- [ ] **Step 5:** Commit `feat(certificate): el .p12 cifrado se guarda en el bucket`.

### Task 5: Respuestas del SRI en el bucket

**Files:**
- Modify: `src/sri/sri-attempt-log.ts`, su módulo, `test/integration/sri/sri-attempt-log.int.spec.ts`,
  `authorization-pipeline.int.spec.ts`, `reception-pipeline.int.spec.ts`

**Interfaces:**
- Consumes: `sriResponseKey`, `ObjectStore`.
- Produces: `SriAttemptLog.response(db, tenantId, attemptId): Promise<Buffer | null>` para pruebas y soporte.

- [ ] **Step 1:** Pruebas: al cerrar un intento con respuesta, `response` queda nulo, `response_sha256` lleva la huella
  y `response(...)` devuelve los bytes; sin respuesta que conservar no se sube nada; con el bucket caído al cerrar la
  autorización el intento queda abierto y el comprobante no avanza (lo retoma la consulta de autorización, sin
  reemitir).
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar en `complete`: leer `tenant_id` y `document_id` del intento, subir y guardar la huella en
  el mismo `UPDATE`.
- [ ] **Step 4:** Suites `sri` y `orchestration` → PASS.
- [ ] **Step 5:** Commit `feat(sri): las respuestas del SRI se guardan en el bucket`.

### Task 6: Verificador de integridad sobre el bucket

**Files:**
- Modify: `src/storage/artifact-integrity-verifier.ts`, `src/storage/storage.module.ts`,
  `test/integration/storage/artifact-integrity.int.spec.ts`

- [ ] **Step 1:** Pruebas: un objeto alterado en el bucket se marca `ok=false` y se registra con identificadores; uno
  ausente también; una fila con `content` en la base se verifica contra ese contenido; las métricas de pendientes no
  cambian de nombre.
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar: elegir el lote en SQL como hoy (sin leer contenido), leer cada objeto, calcular la huella
  en la aplicación y anotar el veredicto en `artifact_integrity`.
- [ ] **Step 4:** Suite `storage` → PASS.
- [ ] **Step 5:** Commit `feat(storage): el verificador de integridad lee los artefactos del bucket`.

### Task 7: Traslado de lo existente

**Files:**
- Create: `src/storage/file-relocation.ts`
- Modify: `src/config/app-config.ts` (`relocation: { batchSize: 500, intervalMs: 60000, initialDelayMs: 30000 }`,
  variables `EINVOICE_RELOCATION_*`), `src/storage/storage.module.ts`, `src/orchestration/worker.module.ts`,
  `test/unit/orchestration/worker.module.spec.ts`, `.env.example`
- Test: `test/integration/storage/file-relocation.int.spec.ts`

**Interfaces:**
- Produces: `FILE_RELOCATION = 'file-relocation'`; `FileRelocation.relocateNext(limit): Promise<{ moved: number;
  remaining: number }>`; `scheduled(batchSize)`; gauge `einvoice_files_pending_relocation`.

- [ ] **Step 1:** Pruebas: con filas antiguas insertadas a mano (artefacto con `content`, certificado con
  `encrypted_p12`, intento con `response`), una pasada sube cada una a su clave, anota el artefacto en
  `document_artifact_moves`, y en certificados e intentos guarda la huella y pone la columna a nulo; una segunda pasada
  no hace nada; el gauge baja a 0; si el objeto releído no coincide no se anota ni se vacía.
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar y programar la tarea en el worker.
- [ ] **Step 4:** Suite `storage` y `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(storage): traslado al bucket de los archivos guardados en la base`.

### Task 8: Limpieza de huérfanos

**Files:**
- Create: `src/storage/orphan-objects.ts`
- Modify: `src/config/app-config.ts` (`orphans: { minAgeMs: 604800000, intervalMs: 86400000, initialDelayMs: 300000 }`,
  variables `EINVOICE_ORPHANS_*`), `src/storage/storage.module.ts`, `src/orchestration/worker.module.ts`,
  `test/unit/orchestration/worker.module.spec.ts`, `.env.example`
- Test: `test/integration/storage/orphan-objects.int.spec.ts`

**Interfaces:**
- Produces: `ORPHAN_OBJECTS = 'orphan-objects'`; `OrphanObjects.sweep(now: Date): Promise<number>`; `scheduled()`.

- [ ] **Step 1:** Pruebas (con `minAgeMs` pequeño): borra un objeto sin fila y más viejo que el plazo; no borra uno
  referenciado por un artefacto, un certificado ni un intento; no borra uno reciente; no toca claves fuera de
  `tenants/`.
- [ ] **Step 2:** Correrlas → FAIL.
- [ ] **Step 3:** Implementar: listar por páginas, para cada página consultar en SQL qué claves están referenciadas
  (derivándolas de las filas), y borrar las demás que superen el plazo, volviendo a consultar justo antes de borrar.
- [ ] **Step 4:** Suite `storage` y `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(storage): limpieza de objetos huérfanos del bucket`.

### Task 9: Documentación

**Files:**
- Modify: `README.md`, `AGENTS.md`, `docs/03-software-architecture.md`, `docs/05-electronic-document-flow.md`,
  `docs/10-security.md`, `docs/13-deployment.md`, `docs/DEVELOPMENT.md`

- [ ] **Step 1:** Quitar toda afirmación de que los archivos viven en PostgreSQL; documentar bucket privado,
  versionado y retención, GCS con clave HMAC en Secret Manager, variables, tareas nuevas y la segunda fase (migración
  que borra las columnas cuando `einvoice_files_pending_relocation` sea 0 en cada entorno).
- [ ] **Step 2:** `grep -rn "PostgreSQL" README.md AGENTS.md docs` no deja afirmaciones falsas sobre archivos.
- [ ] **Step 3:** Commit `docs(storage): archivos en el bucket`.

## Cierre

- `npm run lint`, `npm run typecheck`, `npm test` y `npm run test:integration` → todo en verde.
- Revisión de toda la rama contra el spec y la sección Review Focus.
