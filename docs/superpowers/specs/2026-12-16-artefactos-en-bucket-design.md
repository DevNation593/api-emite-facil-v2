# Archivos en un bucket, no en la base

Fecha: 2026-12-16. Aprobado por el usuario en conversación ("Si hazlo, ningún archivo se debe guardar en la base").

## Intención

Ningún archivo se guarda en PostgreSQL. Los archivos que hoy viven en columnas `bytea` pasan a un bucket de
almacenamiento de objetos, y la base guarda solo lo necesario para encontrarlos y comprobarlos (la huella SHA-256).
La base deja de crecer con documentos que se conservan años, y queda cerrada la decisión pendiente de
`docs/13-deployment.md` sobre el almacenamiento de objetos.

## Qué es un archivo aquí

| Columna hoy | Qué guarda | Destino |
|---|---|---|
| `document_artifacts.content` | XML sin firmar, firmado y autorizado, respuesta de autorización del SRI, RIDE en PDF | bucket |
| `certificates.encrypted_p12` | el `.p12` del emisor, ya cifrado por la aplicación (AES-256-GCM) | bucket, cifrado igual que hoy |
| `sri_attempts.response` | la respuesta cruda del SRI en cada intento | bucket |

No son archivos y se quedan en la base: `certificates.encrypted_password` y los secretos de webhooks
(`webhook_subscriptions.secret`, `previous_secret`). Son secretos cortos; llevarlos a un bucket los expondría a
otra superficie sin ganar nada.

## Objetivos

- Toda escritura nueva de esos tres tipos va al bucket; las columnas `bytea` de archivos quedan vacías.
- Lecturas (descarga, correo de entrega, firma, verificador de integridad) salen del bucket y comprueban la huella.
- Lo que ya existe en la base se traslada al bucket sin perder nada, y al final las columnas de archivos desaparecen.
- El mismo código sirve para Google Cloud Storage, Supabase Storage, R2 o AWS, y en local para un servidor S3.

## No objetivos

- URLs prefirmadas o descarga directa desde el bucket: la API sigue sirviendo el archivo, con su control de empresa
  y rol de siempre. El contrato HTTP (`contracts/openapi.yaml`) y los casos golden no cambian.
- Cifrar en la aplicación los artefactos del comprobante: basta el cifrado en reposo del proveedor (como hoy en la
  base). El `.p12` sí sigue cifrado por la aplicación.
- Elegir y crear el bucket de producción: queda documentado cómo, no se automatiza.

## Antiobjetivos

- Perder o alterar un archivo de un comprobante, o poder leer el de otra empresa.
- Que la clave del bucket llegue a logs, respuestas, auditoría, outbox, RabbitMQ o métricas.
- Que una caída del bucket deje un comprobante a medias: debe comportarse como una caída de la base (se deshace y se
  reintenta).

## Enfoques considerados

1. **Protocolo S3 con un solo cliente (`@aws-sdk/client-s3`)** — elegido por el usuario. Sirve para GCS (API XML
   interoperable con clave HMAC), Supabase Storage, R2, AWS y servidores locales. Las variables `S3_BUCKET` y
   `S3_ENDPOINT` ya estaban previstas en la documentación. Coste: en Google hace falta una clave HMAC en Secret Manager.
2. **Google Cloud Storage nativo.** Sin claves en Cloud Run (cuenta de servicio), pero atado a Google y con emulador
   aparte en local. Descartado.
3. **Supabase Storage por su API propia.** Atado a Supabase, y su API S3 ya queda cubierta por el enfoque 1.
   Descartado.

## Diseño

### Claves de los objetos

Direccionadas por contenido, con la empresa delante:

- artefacto: `tenants/<tenantId>/documents/<documentId>/<kind>/<sha256>`
- certificado: `tenants/<tenantId>/taxpayers/<taxpayerId>/certificates/<certificateId>/<sha256>` (huella del blob
  cifrado)
- respuesta del SRI: `tenants/<tenantId>/documents/<documentId>/sri-attempts/<attemptId>/<sha256>`

Como la clave lleva la huella, reescribir una clave siempre escribe los mismos bytes: no hace falta escritura
condicional (que no todos los proveedores S3 admiten igual) y un reintento es idempotente. La clave se deriva de
columnas que la base ya tiene (más la huella), así que no se guarda la clave en sí.

### Escritura

Primero se sube el objeto y después, dentro de la transacción del cambio de estado, se inserta o actualiza la fila
con la huella. Si la subida falla, se lanza y la transacción se deshace: el trabajo se reintenta como cualquier fallo
de infraestructura. Si la transacción falla después de subir, queda un objeto huérfano (ver Huérfanos).

- `document_artifacts`: fila con `sha256` y `content` nulo (la huella ya existía).
- `certificates`: columna nueva `encrypted_p12_sha256`; `encrypted_p12` nulo.
- `sri_attempts`: columna nueva `response_sha256`; `response` nulo. Si la respuesta no se conserva (autorización
  con `keepResponse=false`), no se sube nada.

### Lectura

Se lee el objeto por su clave y se comprueba su SHA-256 contra la fila. Si no coincide o falta, es un error de
integridad (se registra con identificadores, nunca con contenido) y la petición falla con 500. Mientras dure el
traslado, una fila que todavía tiene el contenido en su columna se sirve desde la base.

`signingMaterial` lee el `.p12` del bucket con el comprobante bloqueado: añade la latencia de una lectura. Se acepta;
un caché en memoria del blob cifrado (inmutable por su clave) queda a criterio de quien implemente si las pruebas
muestran que hace falta.

### Traslado de lo existente

Dos fases, porque `document_artifacts` es de solo inserción y no se debilitan sus disparadores:

1. **Esta entrega.** Migración `V21` (la `V20` ya la usa otra rama): añade `encrypted_p12_sha256` y
   `response_sha256`, quita `NOT NULL` a `document_artifacts.content` y `certificates.encrypted_p12`, y crea
   `document_artifact_moves (artifact_id uuid PRIMARY KEY, moved_at timestamptz NOT NULL)` para anotar los artefactos
   ya copiados (aparte, como `artifact_integrity`, porque la tabla de artefactos no admite cambios). Una tarea
   periódica del worker, `artifact-relocation`, copia por lotes:
   - artefactos con contenido y sin fila en `document_artifact_moves`: sube, relee y compara la huella, anota el
     traslado;
   - certificados y respuestas del SRI con contenido: sube, comprueba, guarda la huella y pone la columna a nulo en la
     misma sentencia.
   Expone cuánto falta por trasladar como métrica y lo registra.
2. **Entrega siguiente (PR aparte).** Migración que borra `document_artifacts.content`, `certificates.encrypted_p12`
   y `sri_attempts.response`, precedida de una comprobación que aborta si queda algo sin trasladar. No va en esta
   entrega porque Flyway la correría antes de que el traslado termine.

### Huérfanos

Una tarea diaria del worker, `orphan-objects`, recorre el bucket por prefijo y borra los objetos de más de 7 días que
ninguna fila referencia (se vuelve a comprobar en la base justo antes de borrar). Siete días es mucho más que
cualquier transacción, así que no puede borrar el objeto de una fila a punto de confirmarse.

### Verificador de integridad

`ArtifactIntegrityVerifier` deja de leer `content` de la base: lee el objeto del bucket y compara la huella. Mientras
una fila conserve su contenido en la base, verifica ese contenido. Las métricas y los mensajes no cambian.

### Configuración

- `S3_BUCKET` (obligatoria), `S3_ENDPOINT` (opcional; `https://storage.googleapis.com` para GCS), `S3_REGION`
  (por defecto `auto`), `S3_ACCESS_KEY_ID` y `S3_SECRET_ACCESS_KEY` (obligatorias, desde Secret Manager),
  `S3_FORCE_PATH_STYLE` (por defecto `false`; `true` en local).
- Sin bucket configurado la aplicación no arranca. Las credenciales nunca se registran ni aparecen en errores.
- El bucket debe ser privado; versionado y retención (object lock) recomendados en la documentación de despliegue.

### Desarrollo y pruebas

- Servidor S3 local: `adobe/s3mock`, fijado por versión, en `infra/docker-compose.yml` con su healthcheck y en
  Testcontainers (`test/support/containers.ts`). Se eligió porque se descarga hoy (MinIO no) y arranca un bucket
  inicial por variable.
- Interfaz `ObjectStore` (`put`, `get`, `list`, `delete`) con `S3ObjectStore` y una implementación en memoria para
  las pruebas unitarias.
- Las pruebas de integración que hoy leen `content` o `response` de la base pasan a leer del bucket.
- Pruebas de integración nuevas: aislamiento entre empresas por clave, caída del bucket durante la firma y la
  autorización (se deshace y reintenta, sin reemitir), traslado de filas existentes, huérfanos, verificador sobre el
  bucket.

### Documentación

`README.md`, `AGENTS.md` (hoy dice que los artefactos se guardan en PostgreSQL), `docs/03-software-architecture.md`,
`docs/05-electronic-document-flow.md`, `docs/10-security.md`, `docs/13-deployment.md` (bucket en GCS con clave HMAC,
privado, versionado; variables) y `.env.example`.

## Lo que queda a quien implemente

- Tamaños de lote y frecuencias de `artifact-relocation` y `orphan-objects` (con variables como las de integridad).
- El caché del `.p12`, si hace falta.
- Detalles del cliente S3 (reintentos, timeouts), con valores prudentes y documentados.

## Rama

`feat/artefactos-en-bucket`, sobre `chore/limpieza-referencias-java` (PR #15, que lleva encima el #14), porque el
verificador de integridad solo existe ahí. El PR va hacia `dev` y mostrará solo sus commits cuando se fusionen los
anteriores.
