# 12 — Estrategia de pruebas y certificación SRI

## Pirámide de pruebas
| Capa | Evidencia mínima |
|---|---|
| Unitarias | Módulo 11, 49 dígitos, moneda BigDecimal, fechas, reglas de IVA, secuencias |
| Integración | PostgreSQL Testcontainers migrado con el migrador propio, RabbitMQ, Redis; almacenamiento S3 cuando se elija (doc 13) |
| Contrato | SOAP desde WSDL, schemas, códigos, errores, OpenAPI |
| Firma | Validación XAdES local independiente y fixtures SRI |
| E2E | Emitir -> validar -> firmar -> recibir -> autorizar -> guardar -> entregar |
| Resiliencia | Timeouts, duplicados, workers en paralelo, SRI caído, DLQ |
| Seguridad | Tenant crossing, IDOR, XXE, secretos, presigned URL |

## Matriz del ambiente certificación
- RUC emisor registrado para pruebas; firmante válido; puntos y tipos habilitados.
- Factura: identificación RUC/cédula/pasaporte/consumidor final donde aplique; distintas tasas y pagos; campos adicionales.
- Datos especiales (según alcance): descuentos, IVA, ICE/IRBPNR, reembolsos, RIMPE, retenciones, exportación, guías.
- Obtener al menos un `RECIBIDA` y un `AUTORIZADO` de cada esquema incluido en MVP.
- Forzar una `DEVUELTA`, un `NO AUTORIZADO`, timeout y reprocesamiento sin duplicar.
- Verificar que RUC proveedor se incluya cuando aplique y cumpla norma 2026.
- Descargar XML firmado, autorización y RIDE; comparar montos y clave con registro.
- Probar dos trabajadores emitiendo 100 facturas concurrentes al mismo punto: ningún secuencial repetido.

## Casos automatizados sugeridos
Existen con estos archivos:

- Clave de acceso: `test/golden/access-key.spec.ts`.
- Redondeo de impuestos: `test/unit/billing/tax-rounding.spec.ts`.
- Secuenciales concurrentes: `test/integration/billing/sequence-concurrency.int.spec.ts`.
- XSD: `test/unit/xml/xsd-validator.spec.ts` y `test/golden/xsd.spec.ts`.
- Firma XAdES: `test/unit/signature/xades-signer.spec.ts`, `test/unit/signature/xades-verifier.spec.ts`, `test/golden/xades.spec.ts` y `test/golden/xades-verify.spec.ts`.
- Recepción y autorización del SRI, con la conciliación de envíos inciertos: `test/unit/sri/http-sri-gateway.spec.ts`, `test/unit/sri/sri-response-parser.spec.ts`, `test/integration/orchestration/reception-pipeline.int.spec.ts` y `test/integration/orchestration/authorization-pipeline.int.spec.ts`.
- Aislamiento entre empresas: `test/integration/tenancy/tenant-isolation.int.spec.ts`.
- Rotación del certificado: `test/integration/certificate/certificate-rotation.int.spec.ts`.
- Reintentos de la entrega: `test/integration/delivery/delivery-retry.int.spec.ts`.
- Recuperación: `test/integration/recovery/recovery.int.spec.ts`.

## Gates
G1 compilación / cobertura crítica; G2 XSD + firma independiente; G3 SRI certificación por versión/tipo; G4 seguridad/restore; G5 emisor habilitado para producción; G6 checklist legal del proveedor SaaS aprobado.

**Estado de G3 (2026-10-11): abierto.** La integración con el SRI está implementada y probada solo contra un SRI simulado que reproduce los ejemplos del numeral 7.2.3 de la ficha (`SriStub`): recepción, devolución, autorización, rechazo, procesamiento, timeouts, cortes y respuestas ilegibles. Ningún comprobante se ha enviado a `celcer.sri.gob.ec`. Para cerrarlo hacen falta una firma electrónica real y un RUC habilitado en el ambiente de pruebas; con ellos, poner `SRI_ENABLED_ENVIRONMENTS=1`, emitir una factura y comprobar `RECIBIDA` y `AUTORIZADO`. Es también lo único que confirmará que el SRI acepta la firma (doc 07). Ese paso aún no está automatizado en esta API: la matriz contra el ambiente de pruebas del SRI se ejecuta a mano. Guía, matriz fila por fila y estado de todos los gates en el [doc 15](15-produccion.md).

**Pruebas de esta API.** Unitarias (`test/unit`), casos de referencia versionados (`test/golden`: cálculos, XML, firma, RIDE, respuestas HTTP y del SRI) y de integración con PostgreSQL, RabbitMQ, Redis y un servidor S3 reales (`test/integration`, Testcontainers), con un SRI y un servidor SMTP simulados. Las pruebas con navegador del recorrido completo no están en este repositorio.

**Pruebas de carga.** `test/load` (k6): lecturas, emisión repartida entre empresas y emisión concentrada en un punto, contra una pila local desechable y un SRI simulado; al final se comprueba que no haya secuenciales repetidos ni saltados. Sirven para comparar versiones, no para afirmar la capacidad de producción: el despliegue sin worker (tick, doc 13) y varias instancias no están cubiertos. Cómo correrlas, en [`test/load/README.md`](../test/load/README.md).

## Evidencias
Guardar resultados sin datos personales sensibles, fecha, ambiente, versión de XSD/ficha, hash XML, captura de códigos SRI y reporte de fallos. Certificación es del proceso/ambiente habilitado por SRI; no prometer certificado de homologación universal si no existe como tal.


## Precondición: XSD disponibles y verificables

Los XSD de cada comprobante están en `resources/xsd/{tipo}/{versión}/` y `xmldsig-core-schema.xsd`, una sola vez, en `resources/xsd/common/`; seguir el [doc 14](14-xsd-integration.md). Pruebas mínimas derivadas de ese documento:

- `scripts/verify_xsd_assets.py` (trabajo `xsd-assets` del CI): lista cada XSD con su SHA-256 y falla si algún `import` no se resuelve en local; los hashes se contrastan con el [registro de activos](xsd-source-registry.csv).
- `test/unit/xml/document-schemas.spec.ts`: los trece esquemas y seis tipos, sus rutas en `resources/xsd` y el `xmldsig-core-schema.xsd` compartido.
- `test/unit/xml/xsd-validator.spec.ts`: la validación corre sin red con una lista cerrada de recursos y rechaza cualquier otro (import `http`, ruta fuera del sistema virtual, DTD externo); los XML de ejemplo pasan su XSD salvo el de factura 2.0.0, que falla por `incoTermFactura` vacío y la prueba espera ese fallo.
- Reglas fuera del XSD: `codDoc=00`, `version="version0"` o `id` ausente se rechazan en código aunque el XSD los acepte.
- XML con `DOCTYPE` o entidad externa se rechaza antes de validar.

## Fuentes oficiales y control de cambios
- [SRI — Facturación electrónica](https://www.sri.gob.ec/facturacion-electronica): ficha técnica esquema off-line v2.34 (julio 2026), XSD y normativa.
- [SRI — registro de proveedores (28-07-2026)](https://www.sri.gob.ec/detalle-noticias?idnoticia=1318&marquesina=1): Resolución NAC-DGERCGC26-00000027.
- [SRI — adhesión y firma](https://www.sri.gob.ec/herramienta-de-comprobantes-electronicos).

> **Límite jurídico/técnico:** estos documentos son una especificación de ingeniería, no sustituyen los XSD oficiales, la ficha técnica integral, las resoluciones publicadas en Registro Oficial ni asesoría tributaria. Antes de pasar a producción, congelar versiones de normativa, XSD y catálogos, y ejecutar la matriz de conformidad con el ambiente de certificación del SRI. El detalle y fechas de entrada en vigor de cada reforma deben corroborarse en su texto normativo publicado.
