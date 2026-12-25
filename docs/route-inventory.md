# Inventario de rutas

Rutas de los controladores de la API (`@Controller` más `@Get`, `@Post`, `@Put`, `@Patch` y `@Delete` de `src/`) frente a `contracts/openapi.yaml`, con el módulo que las atiende y la etapa en que se implementaron.

| Método | Ruta | En openapi.yaml | Módulo | Etapa |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/api-keys` | sí | `apikey` (`ApiKeyController`) | E1 |
| POST | `/api/v1/api-keys` | sí | `apikey` (`ApiKeyController`) | E1 |
| DELETE | `/api/v1/api-keys/{id}` | sí | `apikey` (`ApiKeyController`) | E1 |
| POST | `/api/v1/internal/tick` | sí (`x-internal`) | `orchestration` (`TickController`) | Vercel sin worker |
| POST | `/api/v1/auth/email-verification` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/email-verification/resend` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/login` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/logout` | sí | `identity` (`AuthController`) | E1 |
| GET | `/api/v1/auth/me` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/password` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/password-reset` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/password-reset/request` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/refresh` | sí | `identity` (`AuthController`) | E1 |
| POST | `/api/v1/auth/register` | sí | `identity` (`AuthController`) | E1 |
| GET | `/api/v1/tenants` | sí | `tenancy` (`TenantController`) | E1 |
| POST | `/api/v1/tenants` | sí | `tenancy` (`TenantController`) | E1 |
| GET | `/api/v1/tenants/current` | sí | `tenancy` (`TenantController`) | E1 |
| GET | `/api/v1/tenants/current/subscription` | sí | `subscription` (`TenantSubscriptionController`) | F6 |
| GET | `/api/v1/plans` | sí | `subscription` (`PlanController`) | F6 |
| GET | `/api/v1/admin/plans` | sí | `subscription` (`AdminPlanController`) | F6 |
| POST | `/api/v1/admin/plans` | sí | `subscription` (`AdminPlanController`) | F6 |
| PUT | `/api/v1/admin/plans/{code}` | sí | `subscription` (`AdminPlanController`) | F6 |
| GET | `/api/v1/admin/subscriptions` | sí | `subscription` (`AdminSubscriptionController`) | F6 |
| GET | `/api/v1/admin/subscriptions/{tenantId}` | sí | `subscription` (`AdminSubscriptionController`) | F6 |
| PUT | `/api/v1/admin/subscriptions/{tenantId}` | sí | `subscription` (`AdminSubscriptionController`) | F6 |
| GET | `/api/v1/admin/subscriptions/{tenantId}/payments` | sí | `subscription` (`AdminPaymentController`) | F6 |
| POST | `/api/v1/admin/subscriptions/{tenantId}/payments` | sí | `subscription` (`AdminPaymentController`) | F6 |
| POST | `/api/v1/admin/subscriptions/{tenantId}/payments/{paymentId}/void` | sí | `subscription` (`AdminPaymentController`) | F6 |
| GET | `/api/v1/catalogs/identification-types` | sí | `catalog` (`CatalogController`) | E2 |
| GET | `/api/v1/catalogs/payment-methods` | sí | `catalog` (`CatalogController`) | E2 |
| GET | `/api/v1/catalogs/tax-rates` | sí | `catalog` (`CatalogController`) | E2 |
| GET | `/api/v1/certificates` | sí | `certificate` (`CertificateController`) | E2 |
| POST | `/api/v1/certificates` | sí | `certificate` (`CertificateController`) | E2 |
| GET | `/api/v1/customers` | sí | `catalog` (`CustomerController`) | E2 |
| POST | `/api/v1/customers` | sí | `catalog` (`CustomerController`) | E2 |
| DELETE | `/api/v1/customers/{id}` | sí | `catalog` (`CustomerController`) | E2 |
| GET | `/api/v1/customers/{id}` | sí | `catalog` (`CustomerController`) | E2 |
| PUT | `/api/v1/customers/{id}` | sí | `catalog` (`CustomerController`) | E2 |
| GET | `/api/v1/emission-points` | sí | `taxpayer` (`EmissionPointController`) | E2 |
| POST | `/api/v1/emission-points` | sí | `taxpayer` (`EmissionPointController`) | E2 |
| PUT | `/api/v1/emission-points/{id}/sequence` | sí | `sequence` (`SequenceController`) | E2 |
| GET | `/api/v1/products` | sí | `catalog` (`ProductController`) | E2 |
| POST | `/api/v1/products` | sí | `catalog` (`ProductController`) | E2 |
| DELETE | `/api/v1/products/{id}` | sí | `catalog` (`ProductController`) | E2 |
| GET | `/api/v1/products/{id}` | sí | `catalog` (`ProductController`) | E2 |
| PUT | `/api/v1/products/{id}` | sí | `catalog` (`ProductController`) | E2 |
| GET | `/api/v1/catalog-imports` | sí | `catalog` (`CatalogImportController`) | Carga masiva |
| GET | `/api/v1/catalog-imports/templates/{kind}` | sí | `catalog` (`CatalogImportController`) | Carga masiva |
| POST | `/api/v1/catalog-imports/{kind}/preview` | sí | `catalog` (`CatalogImportController`) | Carga masiva |
| POST | `/api/v1/catalog-imports/{kind}` | sí | `catalog` (`CatalogImportController`) | Carga masiva |
| GET | `/api/v1/taxpayers` | sí | `taxpayer` (`TaxpayerController`) | E2 |
| POST | `/api/v1/taxpayers` | sí | `taxpayer` (`TaxpayerController`) | E2 |
| GET | `/api/v1/taxpayers/{id}` | sí | `taxpayer` (`TaxpayerController`) | E2 |
| PATCH | `/api/v1/taxpayers/{id}` | sí | `taxpayer` (`TaxpayerController`) | E2 |
| GET | `/api/v1/taxpayers/{taxpayerId}/establishments` | sí | `taxpayer` (`EstablishmentController`) | E2 |
| POST | `/api/v1/taxpayers/{taxpayerId}/establishments` | sí | `taxpayer` (`EstablishmentController`) | E2 |
| POST | `/api/v1/credit-notes` | sí | `notes` (`CreditNoteController`) | E3 |
| POST | `/api/v1/debit-notes` | sí | `notes` (`DebitNoteController`) | E3 |
| GET | `/api/v1/documents` | sí | `billing` (`DocumentController`) | E3 |
| GET | `/api/v1/documents/{id}` | sí | `billing` (`DocumentController`) | E3 |
| POST | `/api/v1/invoices` | sí | `billing` (`InvoiceController`) | E3 |
| POST | `/api/v1/documents/{id}/retry` | sí | `orchestration` (`DocumentRetryController`) | E4 |
| GET | `/api/v1/documents/{id}/sri-attempts` | sí | `sri` (`SriAttemptController`) | E4 |
| POST | `/api/v1/webhooks/deliveries/{id}/retry` | sí | `webhook` (`WebhookController`) | E6 |
| GET | `/api/v1/documents/{id}/artifacts/{kind}` | sí | `storage` (`ArtifactController`) | E5 |
| GET | `/api/v1/documents/{id}/deliveries` | sí | `delivery` (`DeliveryController`) | E5 |
| POST | `/api/v1/documents/{id}/deliveries` | sí | `delivery` (`DeliveryController`) | E5 |
| GET | `/api/v1/webhooks/subscriptions/{id}/deliveries` | sí | `webhook` (`WebhookController`) | E6 |
| POST | `/api/v1/taxpayers/{id}/production-activation` | sí | `compliance` (`ProductionActivationController`) | E6 |
| GET | `/api/v1/taxpayers/{id}/production-readiness` | sí | `compliance` (`ProductionActivationController`) | E6 |
| GET | `/api/v1/webhooks/subscriptions` | sí | `webhook` (`WebhookController`) | E6 |
| POST | `/api/v1/webhooks/subscriptions` | sí | `webhook` (`WebhookController`) | E6 |
| DELETE | `/api/v1/webhooks/subscriptions/{id}` | sí | `webhook` (`WebhookController`) | E6 |
| PUT | `/api/v1/webhooks/subscriptions/{id}` | sí | `webhook` (`WebhookController`) | E6 |
| POST | `/api/v1/webhooks/subscriptions/{id}/secret` | sí | `webhook` (`WebhookController`) | E6 |
| POST | `/api/v1/webhooks/subscriptions/{id}/test` | sí | `webhook` (`WebhookController`) | E6 |

Total: 72 rutas, todas implementadas; 72 operaciones en el contrato. `POST /webhooks/deliveries/{id}/retry` y `GET /webhooks/subscriptions/{id}/deliveries` son de E6: son las entregas de los webhooks, no las de los comprobantes.

## Diferencias entre la API y el contrato

### En la API y no en el contrato

Ninguna.

### En el contrato y no en la API

Ninguna.

### Códigos de error

La API devuelve `CATALOG_CHANGED` (409, al editar o borrar un cliente o un producto que otra petición
cambió entre medias) y el enum `errorCode` de `openapi.yaml` no lo declara. `UNDECLARED_ERROR_CODES` en
`src/common/error-codes.ts` lo deja anotado.

Lo mismo ocurre con los códigos de las emisiones de E3, que `openapi.yaml` nombra en las descripciones
pero no en el enum: `DOCUMENT_XML_INVALID`, `REPLACED_DOCUMENT_OTHER_TYPE`, `MODIFIED_DOCUMENT_REQUIRED`,
`MODIFIED_DOCUMENT_NOT_INVOICE`, `MODIFIED_INVOICE_OTHER_ISSUER`, `MODIFIED_INVOICE_NOT_AUTHORIZED`,
`INVALID_MODIFIED_DOCUMENT_DATE`, `CREDIT_LINE_UNKNOWN`, `CREDIT_LINE_EXCEEDS_INVOICE` y
`CREDIT_EXCEEDS_INVOICE`. También están en `UNDECLARED_ERROR_CODES`.

Y con `WEBHOOK_TEST_PENDING` (409, al pedir un aviso de prueba mientras otro sigue en camino), que la descripción de
`POST /webhooks/subscriptions/{id}/test` nombra y el enum no.

## Comportamiento que el contrato no detalla

### Detalle de `DOCUMENT_XML_INVALID`

Cuando el XML generado no pasa el XSD del SRI, o no se puede leer, la API responde 422 y pone en `detail` el
mensaje de libxml2 (`xmllint-wasm`) o del lector `saxes`, con un tope de 500 caracteres; el secuencial no se consume.

Si el motor XSD no responde (plazo de 10 s vencido o fallo del worker de libxml2), la API contesta
`500 INTERNAL_ERROR` y revierte la transacción, sin consumir el secuencial.

### Consumidor de comprobantes (E4)

El consumidor de `document.issue` toma a la vez tantos mensajes como `EINVOICE_WORKER_MAX_CONSUMERS`
(`prefetch`). Un mensaje ilegible o sin empresa o sin documento va directo a `document.issue.dlq`, sin reintentos;
un mensaje legible que falla se reintenta (a los 2, 4 y 8 s) antes de ir a la cola de mensajes muertos. Al apagarse,
un mensaje que espera su reintento vuelve a la cola en vez de esperar.

### Consultas de autorización duplicadas (E4)

Si llegan varios eventos del mismo comprobante en `RECEIVED` o `SENDING`, la API reserva la consulta al SRI con el
comprobante bloqueado: descarta el avance si ya hay una consulta en curso (conexión + lectura + 30 s) o si no ha
pasado la espera mínima desde el último resultado, sin llamar al SRI ni tocar `attempt_count`. Agotados los
reintentos (`attempt_count` en el máximo y nada programado), descarta también los eventos que lleguen después, hasta
el reintento manual. Una consulta que pasa ese plazo queda `ABANDONED` y su resultado tardío no se aplica. El
reintento manual pone la cuenta a cero, así que consulta de inmediato.

### Rutas estrictas (E4)

Una ruta con barra final (`/documents/{id}/retry/`) no es la misma y responde 404, y
`POST /documents/{id}/retry` no lee el cuerpo (un JSON ilegible no es un error). Lo fija `test/golden/http/e4.json`.

### Cuerpos, cabeceras y descargas (E5)

Comprobado con `test/golden/http/e5.json`: toda respuesta lleva las cabeceras de seguridad por defecto
(`src/common/security-headers.middleware.ts`; sin HSTS: el TLS termina en el proxy); el cuerpo no se lee en `GET`,
`HEAD`, `DELETE` ni `OPTIONS`, y en las demás rutas un cuerpo ilegible o de un tipo que no es JSON solo es un error
cuando el manejador va a leerlo, después de la ruta, el acceso a la empresa y los identificadores. La descarga admite
`If-None-Match` (304) y no negocia `Accept` ni rangos. Una ruta con `;` o con `%2F` es una ruta o un valor como
cualquier otro (400 o 404 en problem+json).

### Entrega por correo (E5)

- El tope de entregas por comprobante (10) reserva sitio para la automática mientras el worker no la ha creado, si el
  cliente tiene correo: antes de ella se aceptan nueve reenvíos. La automática se crea con el comprobante bloqueado, y
  no se crea si ya hay tantas entregas como el tope.
- El texto con que el servidor SMTP rechaza un mensaje (`lastError`) se lee en UTF-8.
- Una respuesta `251` o `252` al mensaje completo cuenta como aceptado.
- `lastError` nombra el tipo de fallo (`ConnectException`, `SocketTimeoutException`,
  `AuthenticationFailedException`…), los mismos nombres que ya guardan las entregas anteriores; un fallo imprevisto
  nombra la clase del error.
- El RIDE se compone en el mismo hilo que atiende la API: uno de 500 líneas ocupa unos 0,1–0,2 s. Una instancia con
  `EINVOICE_WORKER_ENABLED=false` no compone ninguno.
- El XML firmado va en el XML autorizado byte a byte sin pasar por texto.
