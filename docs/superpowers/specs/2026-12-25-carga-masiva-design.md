# Carga masiva de clientes y productos desde Excel: diseño

Fecha: 2026-12-25. Repositorios: `api-emite-facil-v2` (API) y `client-factura-facil` (web).

## Para qué

Que una empresa registre o actualice de una vez sus clientes y sus productos con un Excel, sin digitarlos uno por uno, y que quede constancia de quién hizo cada carga.

**No entra:** otros formatos (`.xls`, `.csv`), borrar registros desde el Excel, deshacer una carga, exportar el catálogo, ni cargas por API key (un sistema externo ya tiene `POST /customers` y `POST /products`).

**Sería un fracaso si** una carga quedara a medias, si un archivo viejo pisara datos sin aviso, o si Excel cambiara una cédula o un precio sin que nadie lo note.

## Decidido con el usuario

1. Una plantilla para clientes y otra para productos, descargables desde la plataforma, con instrucciones, un ejemplo y listas desplegables.
2. Al subir el archivo se revisa sin guardar: cuántos son nuevos, cuántos se actualizan y qué filas tienen errores.
3. Con errores no se guarda nada.
4. **Una fila que ya existe se actualiza.**
5. Historial con fecha, persona, tipo, archivo y cantidades; lo ve todo el equipo y no se edita ni se borra.
6. Solo `.xlsx`, hasta 1.000 filas. El Excel no se conserva.

## Decidido al escribir el diseño

- **Una celda opcional vacía no borra.** Si el cliente ya tiene correo y la celda Correo viene vacía, el correo se conserva. Para borrarlo se edita el cliente.
- **La fila se reconoce** por tipo e identificación (clientes) o por código (productos), como ya exige la base. Lo eliminado no cuenta: si vuelve en un Excel, se crea de nuevo.
- **Permisos:** los de hoy. Clientes: `OWNER`, `ADMIN` y `BILLER`. Productos: `OWNER` y `ADMIN`. Historial y plantillas: cualquier miembro. Siempre una persona, nunca una API key.
- **El ejemplo va en la hoja Instrucciones**, no en la de datos: así no se carga por descuido.
- **Listas por etiqueta, no por código.** Se acepta `4 - 15%` o `15%`, pero no `4` a secas: el código `10` del SRI es la tarifa del 13 %, y aceptarlo grabaría mal un producto sin avisar.
- **Números de Excel:** Excel guarda `1.1` como `1.1000000000000001`. Se leen con 15 cifras significativas, sin pasar por `number`. Un precio escrito como texto admite punto o coma, pero con tres decimales justos (`1.234`, `1,234`) se rechaza: no se sabe si es mil doscientos treinta y cuatro.
- **Tamaño:** 700 KB de archivo. En Base64 cabe en el 1 MB que admite el proxy de la web, que no cambia.

## Enfoques considerados

| Enfoque | A favor | En contra |
| --- | --- | --- |
| **A. La API lee el Excel y confirma en una segunda petición con el mismo archivo (elegido)** | Una sola fuente de reglas; no guarda archivos ni estados intermedios; todo en una transacción | El archivo viaja dos veces (menos de 1 MB) |
| B. La web lee el Excel y llama a `POST /customers` por fila | Poco trabajo en la API | Cargas a medias, reglas repetidas en el navegador, 1.000 peticiones |
| C. Guardar el archivo en el bucket y procesarlo en segundo plano | Admite archivos enormes | Conserva datos personales y exige estados y avisos que 1.000 filas no necesitan |

**Librería:** `fflate` para el ZIP y el lector XML propio (`src/xml/secure-sax.ts`), que ya rechaza `DOCTYPE`. ExcelJS se descartó: no publica desde 2024 y `npm audit` da dos avisos altos y uno moderado en su árbol de dependencias.

## Cómo funciona

1. `GET /catalog-imports/templates/{kind}` genera la plantilla con los catálogos de la base.
2. `POST /catalog-imports/{kind}/preview` recibe `{fileName, content}` y devuelve cantidades, errores y `review`: una huella de la empresa, el archivo y lo que se hará con cada fila, incluida la versión de cada registro existente.
3. `POST /catalog-imports/{kind}` recibe lo mismo más `review`. Bloquea los registros, recalcula la huella y, si no coincide, responde `409` sin guardar. Así nadie pisa un cambio hecho después de la revisión, y un doble clic no carga dos veces.
4. Altas, cambios, auditoría e historial van en una sola transacción.
5. `GET /catalog-imports` devuelve el historial paginado, el más reciente primero.

## Datos

`catalog_imports` (V26): empresa, tipo, nombre del archivo, SHA-256, cantidades, persona y fecha. De solo inserción, con los mismos disparadores que `audit_events`. Cada registro creado o cambiado deja además su evento de auditoría de siempre, con `importId`.

## Lo que se ve

```
Clientes                     [Cargar desde Excel] [Nuevo cliente]

┌ Cargar clientes desde Excel ─────────────────────────────┐
│ 1. Descargue la plantilla y llénela.  [Descargar plantilla]
│ 2. Suba el archivo.  [Elegir archivo]          [Revisar]  │
│                                                           │
│ 55 filas: 12 nuevas, 3 se actualizarán, 40 sin cambios.   │
│ Se modificarán 3 clientes que ya existen.                 │
│                                    [Confirmar carga]      │
└───────────────────────────────────────────────────────────┘

Catálogos > Cargas
Fecha              Persona          Tipo      Archivo        Creados  Actualizados  Sin cambios
25 dic 2026 10:42  ana@ejemplo.ec   Clientes  clientes.xlsx       12             3           40
```

## Despliegue

Migración V26, API y después la web. El cambio del contrato solo añade.
