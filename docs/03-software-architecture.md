# 03 — Arquitectura de software

## Decisión arquitectónica
**Monolito modular NestJS** (API y worker en el mismo proceso o por separado; en Vercel no hay worker continuo y lo reemplaza el tick, ver doc 13), **no** microservicios prematuros. API REST modular, PostgreSQL como fuente de verdad, un bucket compatible con S3 para los archivos (XML, RIDE, respuestas del SRI y `.p12` cifrados; la base guarda su huella y la API los sirve, ver doc 13), RabbitMQ para comandos asíncronos (solo con worker; sin él, un despachador en proceso reclama el `outbox` con `SKIP LOCKED`), Redis como caché/limitador, Next.js como UI.

```mermaid
flowchart LR
  UI[Next.js] --> API[API REST NestJS]
  EXT[Integraciones ERP/CRM] --> API
  API --> PG[(PostgreSQL)]
  API --> RED[(Redis)]
  API --> OUT[Outbox transaccional]
  OUT --> MQ[(RabbitMQ)]
  MQ --> WRK[Worker NestJS]
  WRK --> PG
  API --> ART[(Bucket S3: archivos)]
  WRK --> ART
  WRK --> SIGN[XML/XSD/XAdES]
  WRK --> SRI[SOAP SRI]
  WRK --> MAIL[Email]
```

## Módulos (`src/<módulo>`)
- `identity`: usuarios, roles, sesiones, clientes API.
- `tenancy`: organización, límites, aislamiento, planes.
- `taxpayer`: perfil tributario, establecimientos, puntos, ambientes.
- `certificate`: registro, KMS, rotación, vencimiento.
- `catalog`: clientes, productos, impuestos, métodos de pago.
- `billing`: emisión, líneas, cálculo decimal, documentos relacionados.
- `sequence`: asignación única por RUC/ambiente/tipo/establecimiento/punto. Un RUC pertenece a un solo tenant (doc 04), de modo que existe un único contador por ámbito fiscal.
- `xml`: builders por tipo/versión, validadores XSD, canonicalización donde aplique.
- `signature`: interfaz XAdES, adaptador certificado, verificación.
- `sri`: SOAP recepción/autorización, mapping respuestas.
- `orchestration`: máquina de estados, reintentos, idempotencia, outbox.
- `delivery`: RIDE, email, descarga autenticada.
- `storage`: archivos en el bucket S3 (artefactos, sus huellas y su descarga), verificación de integridad, traslado de lo que quedó en la base y limpieza de objetos huérfanos.
- `compliance`: retención, reportes, auditoría.

## Contratos e invariantes
1. Una operación fiscal usa siempre tenant + perfil tributario + ambiente + documento.
2. `access_key` es globalmente única; `issuance_number` es único por ámbito fiscal.
3. Nunca regenerar silenciosamente una clave de acceso después de enviar; consultar primero si hay incertidumbre.
4. Una emisión no depende de que SOAP responda durante la petición REST.
5. Persistir factura y evento `outbox` en la misma transacción. Worker consume con deduplicación; sin worker (Vercel), el trabajo en segundo plano de la petición y el tick de cada minuto reclaman el evento del `outbox` y llaman a los mismos manejadores.
6. `Redis` no almacena el estado fiscal autoritativo; el sistema se recupera de PostgreSQL.
7. XML firmado/recibido/autorizado inmutables por versión; artefactos en el bucket, con clave derivada de su huella SHA-256, y la huella en la base.

## Dependencias
Node 24, TypeScript 6 y NestJS 12 sobre Express 5 (ESM). Datos: Kysely y `pg`, con migraciones SQL que aplica un migrador propio (`src/database/migrator.ts`). Mensajería y caché: `amqplib` (RabbitMQ) e `ioredis`. Importes con `decimal.js`. XML: `@xmldom/xmldom`, `saxes` y `xml-crypto`; XSD con `xmllint-wasm`. Certificados con `node-forge`; RIDE con `pdfkit` y `bwip-js`; correo con `nodemailer`. Autenticación con `argon2` y `jose`; registros con `pino` y métricas con `prom-client`. El SOAP del SRI se habla sobre `node:http`/`node:https` sin generar clases desde el WSDL. La firma XAdES-BES se construye en `src/signature` sobre la C14N de `xml-crypto`: una firma XMLDSig genérica no constituye por sí sola XAdES-BES. No fijar versiones sin comprobar compatibilidad y soporte vigentes.

## Estructura de los repositorios
Dos repositorios en la organización DevNation593: **api-emite-facil-v2** (API, worker, contrato, infraestructura y documentación) y **client-factura-facil** (aplicación web, con una copia del contrato).
```text
api-emite-facil-v2/
/src/{tenancy,identity,apikey,taxpayer,catalog,sequence,billing,notes,xml,signature,certificate,sri,orchestration,storage,delivery,webhook,compliance,observability,common}
/db/migration
/resources/xsd/{invoice,credit-note,...}/{version}
/test/{unit,integration,golden,support}
/contracts
  openapi.yaml
/docs
/infra
  docker-compose.yml /postgres /observability /backup
/scripts
```

## Operación
Workers escalables, límites de concurrencia por SRI, DLQ, alertas, backup cifrado y trazas con `documentId` sin exponer P12, contraseñas, datos de clientes ni XML completo.


## Integración de XSD de factura

Los XSD de cada comprobante están en `resources/xsd/{tipo}/{versión}/` y la única copia de `xmldsig-core-schema.xsd`, que todos importan, en `resources/xsd/common/`, con su SHA-256 en el [registro de activos](xsd-source-registry.csv). El módulo `xml` los valida sin acceso externo con la lista cerrada de recursos definido en el [doc 14](14-xsd-integration.md), que también lista las reglas que el XSD no cubre y deben validarse en código. Ningún XSD nuevo se considera incorporado hasta existir físicamente en el repositorio y tener su hash registrado.

## Aplicación web
La aplicación Next.js sigue el patrón *backend for frontend*: su servidor recibe el correo y la contraseña, pide los tokens a la API (`/api/v1/auth`) y guarda la sesión cifrada en cookies `httpOnly`; el navegador solo habla con el propio sitio, y un único proxy (`/api/backend/*`) añade el token y la empresa activa antes de llamar a la API. Por eso la API no necesita CORS y el token nunca queda al alcance del código de la página. Los tipos del cliente se generan de `contracts/openapi.yaml`. Detalle en [frontend/README.md](https://github.com/DevNation593/client-factura-facil/blob/dev/README.md).

## Fuentes oficiales y control de cambios
- [SRI — Facturación electrónica](https://www.sri.gob.ec/facturacion-electronica): ficha técnica esquema off-line v2.34 (julio 2026), XSD y normativa.
- [SRI — registro de proveedores (28-07-2026)](https://www.sri.gob.ec/detalle-noticias?idnoticia=1318&marquesina=1): Resolución NAC-DGERCGC26-00000027.
- [SRI — adhesión y firma](https://www.sri.gob.ec/herramienta-de-comprobantes-electronicos).

> **Límite jurídico/técnico:** estos documentos son una especificación de ingeniería, no sustituyen los XSD oficiales, la ficha técnica integral, las resoluciones publicadas en Registro Oficial ni asesoría tributaria. Antes de pasar a producción, congelar versiones de normativa, XSD y catálogos, y ejecutar la matriz de conformidad con el ambiente de certificación del SRI. El detalle y fechas de entrada en vigor de cada reforma deben corroborarse en su texto normativo publicado.
