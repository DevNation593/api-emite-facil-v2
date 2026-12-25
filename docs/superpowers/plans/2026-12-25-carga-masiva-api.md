# Carga masiva desde Excel: plan de la API

> **Para quien lo ejecute:** SUB-SKILL OBLIGATORIA: usar superpowers:subagent-driven-development o superpowers:executing-plans, tarea por tarea. Los pasos llevan casillas (`- [ ]`).

**Objetivo:** plantillas, revisión, confirmación e historial de la carga masiva de clientes y productos.

**Arquitectura:** `src/spreadsheet/` lee y escribe `.xlsx` sin saber de negocio. `src/catalog/` convierte filas en clientes o productos, decide qué se crea o cambia y lo guarda en una transacción. No hay estado entre la revisión y la confirmación: las une la huella `review`.

**Tecnología:** NestJS 12, Kysely, PostgreSQL, `fflate`, `saxes` (vía `readXml`), Vitest.

**Diseño:** `docs/superpowers/specs/2026-12-25-carga-masiva-design.md`

## Restricciones globales

- Rama `feat/carga-masiva` desde `dev`; pull request a `dev`.
- Commits `tipo(ámbito): descripción en español`, sin líneas de coautoría.
- Imports relativos con `.js`; comentarios y textos en español; identificadores en inglés.
- Límites: 1.000 filas con datos, 700 KB de archivo (`716_800` bytes), 20 MB descomprimidos, 100 errores en la respuesta.
- `tenantId` sale solo de `TenantAccess`. El archivo y los valores de las celdas nunca van a logs, a la auditoría ni a los mensajes de error.
- Ningún importe pasa por `number`. `scripts/check-fiscal-numbers.mjs` revisa `src/catalog`: no usar `total`, `value` ni `rate` como propiedades `number`.
- Las pruebas de integración se escriben, pero **no se corren en el Mac**: las corre GitHub al fusionar en `dev`. En local: `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`.

## En qué fijarse al revisar

1. Cédula sin su cero inicial: error que lo explica, nunca un cliente con 9 dígitos (tarea 4).
2. Hoja con miles de filas vacías con formato: no cuentan para el límite (tarea 1).
3. Libro guardado con LibreOffice o Google Sheets, con textos en línea o rutas absolutas: se lee igual (tarea 1).
4. Celda opcional vacía en un registro existente: conserva el dato (tarea 5).
5. Doble clic o reintento de la confirmación: 409, sin segunda carga ni segunda línea en el historial (tarea 6).

## Archivos

| Archivo | Responsabilidad |
| --- | --- |
| `src/spreadsheet/xlsx-reader.ts` | ZIP y XML a filas de celdas, con límites |
| `src/spreadsheet/xlsx-writer.ts` | Hojas, formatos y listas a `.xlsx` |
| `src/catalog/catalog-import-columns.ts` | Tipos de carga, columnas y plantillas |
| `src/catalog/catalog-import-rows.ts` | Filas a `CustomerInput`/`ProductInput` y errores en español |
| `src/catalog/catalog-import-plan.ts` | Qué se crea, cambia o queda igual; huella `review` |
| `src/catalog/catalog-import.service.ts` | Permisos, transacción, auditoría e historial |
| `src/catalog/catalog-import.controller.ts` | Rutas y DTO |
| `db/migration/V26__catalog_imports.sql` | Tabla del historial |

---

### Tarea 1: leer un `.xlsx`

**Archivos:** crear `src/spreadsheet/xlsx-reader.ts`, `test/unit/spreadsheet/xlsx-reader.spec.ts`, `test/support/xlsx.ts`; modificar `src/common/decimals.ts`, `test/unit/common/decimals.spec.ts`, `package.json`, `package-lock.json`.

**Produce:**

```ts
// src/common/decimals.ts
/** Texto de un double de Excel en notación plana, con 15 cifras significativas. */
export function plainSpreadsheetNumber(text: string): string;

// src/spreadsheet/xlsx-reader.ts
export interface SheetCell { kind: 'text' | 'number' | 'error'; text: string }
/** `number` es la fila de Excel (desde 1); `cells` va por columna desde 0 y omite las vacías. */
export interface SheetRow { number: number; cells: ReadonlyMap<number, SheetCell> }
export class XlsxUnreadableError extends Error {}
export class XlsxTooLargeError extends Error {}
export interface XlsxLimits { maxBytes: number; maxRows: number }
/** null si el libro no tiene esa hoja. Omite las filas sin ninguna celda con contenido. */
export function readSheet(file: Buffer, sheetName: string, limits: XlsxLimits): SheetRow[] | null;

// test/support/xlsx.ts
/** Un .xlsx mínimo: ruta interna → XML. */
export function zipOf(parts: Record<string, string>): Buffer;
/** Libro de una hoja con ese <sheetData>, y textos compartidos opcionales. */
export function workbook(sheetName: string, sheetData: string, shared?: string[]): Buffer;
```

- [ ] **Paso 1:** `git switch dev && git pull && git switch -c feat/carga-masiva && npm install fflate@^0.8.4`

- [ ] **Paso 2: pruebas que fallan**

```ts
it.each([
  ['1.1000000000000001', '1.1'],
  ['0.30000000000000004', '0.3'],
  ['1712345678001', '1712345678001'],
  ['1.712345678001E12', '1712345678001'],
  ['-5', '-5'],
])('plainSpreadsheetNumber(%s) es %s', (raw, plain) => expect(plainSpreadsheetNumber(raw)).toBe(plain));
```

```ts
const LIMITS = { maxBytes: 20_000_000, maxRows: 3 };
const cells = (row: SheetRow) => [...row.cells].map(([column, cell]) => [column, cell.kind, cell.text]);

it('lee texto compartido, texto en línea, número y fórmula con su resultado', () => {
  const file = workbook('Datos',
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Quito</t></is></c></row>' +
    '<row r="4"><c r="A4"><v>1.1000000000000001</v></c><c r="B4" t="str"><f>A1</f><v>Ana</v></c></row>',
    ['Nombre']);
  const rows = readSheet(file, 'Datos', LIMITS)!;
  expect(rows.map((r) => r.number)).toEqual([1, 4]);
  expect(cells(rows[0]!)).toEqual([[0, 'text', 'Nombre'], [2, 'text', 'Quito']]);
  expect(cells(rows[1]!)).toEqual([[0, 'number', '1.1'], [1, 'text', 'Ana']]);
});
it('una celda con #N/A es kind error', …);              // t="e"
it('une los tramos de un texto con formato y omite la guía fonética', …); // <si><r><t>Ma</t></r><r><t>ría</t></r><rPh><t>x</t></rPh></si> → 'María'
it('decodifica _x000D_ y conserva _x005F_ como guion bajo', …);
it('las filas vacías con formato no cuentan', …);       // 5.000 <row> con <c s="1"/> → []
it('sin atributo r, celdas y filas van en orden', …);
it('sigue una ruta absoluta en workbook.xml.rels', …);  // Target="/xl/worksheets/sheet1.xml"
it('devuelve null si no está la hoja', …);
it('más de maxRows filas con datos es XlsxTooLargeError', …);
it('más de maxBytes descomprimidos es XlsxTooLargeError, sin descomprimir', …);
it('un ZIP que declara menos de lo que trae es XlsxUnreadableError', …); // bajar originalSize en el directorio central
it('un DOCTYPE, un ZIP roto, un .xls y un archivo sin workbook.xml son XlsxUnreadableError', …);
```

- [ ] **Paso 3:** `npx vitest run --project unit test/unit/spreadsheet test/unit/common/decimals.spec.ts`. Esperado: falla, el módulo no existe.

- [ ] **Paso 4: implementar.**
  - `plainSpreadsheetNumber`: `new Exact(text).toSignificantDigits(15).toFixed()`, dentro de `decimals.ts`, porque `Exact` no se exporta.
  - `unzipSync(file, { filter })`, con el filtro acumulando `originalSize` de las partes `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/sharedStrings.xml` y `xl/worksheets/*.xml`; las demás no se descomprimen. `fflate` reserva solo el tamaño declarado, así que mentir trunca el XML y da error, no más memoria.
  - `readXml` para cada parte, comparando solo el nombre local (el formato «Strict» usa otros espacios de nombres). `XmlRejectedError`, `XmlMalformedError` y los errores de `fflate` pasan a `XlsxUnreadableError`.
  - Un texto que queda vacío tras `strip` y sin U+00A0 cuenta como celda vacía. Columnas desde la 50 se ignoran.
  - `t="b"` se entrega como `kind: 'error'`.

- [ ] **Paso 5:** repetir el paso 3. Esperado: pasa.
- [ ] **Paso 6:** `git add package.json package-lock.json src/spreadsheet src/common/decimals.ts test && git commit -m "feat(catalog): lector seguro de archivos xlsx"`

---

### Tarea 2: escribir un `.xlsx`

**Archivos:** crear `src/spreadsheet/xlsx-writer.ts`, `test/unit/spreadsheet/xlsx-writer.spec.ts`.

**Consume:** `readSheet`. **Produce:**

```ts
export interface SheetSpec {
  name: string;
  /** Formato de toda la columna, también para las celdas que se llenen después. */
  columns: Array<{ width: number; format: 'general' | 'text' | 'price' }>;
  rows: string[][];
  /** La fila 1 va en negrita y fija al desplazarse. */
  header: boolean;
  lists?: Array<{ column: number; firstRow: number; lastRow: number; source: string }>;
}
export function writeXlsx(sheets: SheetSpec[]): Buffer;
```

- [ ] **Paso 1: pruebas que fallan**

```ts
it('lo que escribe lo lee readSheet, con acentos y caracteres de XML', () => {
  const file = writeXlsx([{ name: 'Datos', header: true, columns: [{ width: 20, format: 'text' }], rows: [['Razón <&> "social"']] }]);
  expect(readSheet(file, 'Datos', { maxBytes: 1e6, maxRows: 10 })![0]!.cells.get(0)).toEqual({ kind: 'text', text: 'Razón <&> "social"' });
});
it('la columna de texto lleva numFmtId 49 y la de precio 0.00####', …);      // xl/styles.xml y <cols>
it('la lista apunta a su rango y rechaza otros valores', …);                  // dataValidation type="list" sqref="A2:A1001" showErrorMessage="1"
it('dataValidations va después de sheetData', …);                             // Excel da el archivo por dañado si no
it('dos escrituras iguales dan los mismos bytes', …);
```

- [ ] **Paso 2:** `npx vitest run --project unit test/unit/spreadsheet/xlsx-writer.spec.ts`. Esperado: falla.
- [ ] **Paso 3: implementar** con `zipSync` y `mtime` fijo `new Date(1980, 0, 1)`. Partes: `[Content_Types].xml`, `_rels/.rels`, `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/styles.xml` y una hoja por `SheetSpec`. Textos en línea (`t="inlineStr"`). Orden dentro de `<worksheet>`: `sheetViews`, `cols`, `sheetData`, `dataValidations`.
- [ ] **Paso 4:** repetir el paso 2. Esperado: pasa.
- [ ] **Paso 5:** `git add src/spreadsheet test/unit/spreadsheet && git commit -m "feat(catalog): escritura de archivos xlsx"`

---

### Tarea 3: columnas y plantillas

**Archivos:** crear `src/catalog/catalog-import-columns.ts`, `test/unit/catalog/catalog-import-template.spec.ts`.

**Consume:** `writeXlsx`, `SheetSpec`, `CodeName`, `TaxRate`. **Produce:**

```ts
export type ImportKind = 'CUSTOMERS' | 'PRODUCTS';
export const MAX_IMPORT_ROWS = 1_000;
export interface ImportColumn<F extends string = string> {
  field: F; header: string; required: boolean; width: number; format: 'general' | 'text' | 'price'; help: string;
}
export const CUSTOMER_COLUMNS: ReadonlyArray<ImportColumn<keyof CustomerInput>>;
export const PRODUCT_COLUMNS: ReadonlyArray<ImportColumn<keyof ProductInput>>;
export const SHEET_NAMES: Record<ImportKind, string>; // 'Clientes', 'Productos'
/** «05 - CÉDULA», «4 - 15%». */
export function optionLabel(code: string, name: string): string;
export function customerTemplate(types: CodeName[]): Buffer;
export function productTemplate(ivaRates: TaxRate[]): Buffer; // el llamador pasa solo las de IVA_TAX_CODE
```

| Clientes | Campo | Obligatoria | Formato |
| --- | --- | --- | --- |
| Tipo de identificación | `idType` | sí, con lista | texto |
| Identificación | `idNumber` | sí | texto |
| Nombre o razón social | `name` | sí | texto |
| Correo | `email` | no | texto |
| Dirección | `address` | no | texto |
| Teléfono | `phone` | no | texto |

| Productos | Campo | Obligatoria | Formato |
| --- | --- | --- | --- |
| Código | `sku` | sí | texto |
| Nombre | `name` | sí | texto |
| Precio unitario sin IVA | `unitPrice` | sí | precio |
| Tarifa de IVA | `ivaRateCode` | sí, con lista | texto |

- [ ] **Paso 1: pruebas que fallan**

```ts
it('la plantilla de clientes trae Clientes, Instrucciones y Listas, y la hoja de datos solo el encabezado', () => {
  const file = customerTemplate([{ code: '05', name: 'CÉDULA' }, { code: '04', name: 'RUC' }]);
  const rows = readSheet(file, 'Clientes', LIMITS)!;
  expect(rows).toHaveLength(1);
  expect([...rows[0]!.cells.values()].map((c) => c.text)).toEqual([
    'Tipo de identificación *', 'Identificación *', 'Nombre o razón social *', 'Correo', 'Dirección', 'Teléfono',
  ]);
  expect(readSheet(file, 'Listas', LIMITS)!.map((r) => r.cells.get(0)!.text)).toEqual(['05 - CÉDULA', '04 - RUC']);
});
it('Instrucciones explica cada columna, el límite de 1.000 filas y trae un ejemplo', …);
it('la lista de IVA cubre las filas 2 a 1001', …); // source: Listas!$A$1:$A$n
```

- [ ] **Paso 2:** `npx vitest run --project unit test/unit/catalog`. Esperado: falla.
- [ ] **Paso 3: implementar.** La hoja de datos va primero. Instrucciones dice, además de la ayuda de cada columna: «Las columnas con * son obligatorias», «Hasta 1.000 filas por archivo», «Si el registro ya existe, se actualiza» y «Una celda opcional vacía no borra el dato que ya está guardado». Ejemplos: `05 - CÉDULA`, `1712345678`, `María Pérez`, `maria@ejemplo.ec`; `SRV-001`, `Servicio de consultoría`, `10.50`, `4 - 15%` (la etiqueta sale de la primera opción recibida).
- [ ] **Paso 4:** repetir el paso 2. Esperado: pasa.
- [ ] **Paso 5: comprobar en una hoja de cálculo real.** Generar los dos archivos en el directorio temporal y abrirlos en Excel (o Numbers/LibreOffice): sin aviso de reparación, las listas funcionan y `0102030405` conserva el cero. Si no hay ninguna instalada, dejarlo dicho en el pull request.
- [ ] **Paso 6:** `git add src/catalog test/unit/catalog && git commit -m "feat(catalog): plantillas de Excel para clientes y productos"`

---

### Tarea 4: de filas a clientes y productos

**Archivos:** crear `src/catalog/catalog-import-rows.ts`, `test/unit/catalog/catalog-import-rows.spec.ts`; modificar `src/catalog/catalog.repository.ts`, `src/catalog/customer.service.ts`, `src/common/error-codes.ts`, `contracts/openapi.yaml` (enum `errorCode`).

**Produce:**

```ts
// catalog.repository.ts
identificationRules(db: Db): Promise<IdentificationType[]>;
/** Formato del tipo, sin dejar que otro tipo use el número de consumidor final. */
export function identificationFits(types: IdentificationType[], type: IdentificationType, idNumber: string): boolean;

// catalog-import-rows.ts
export interface RowError { row: number; column: string; message: string }
export interface ParsedRow<T> { row: number; input: T }
export interface ParsedFile<T> { rows: ParsedRow<T>[]; errors: RowError[]; rowCount: number }
export function parseCustomers(file: Buffer, types: IdentificationType[]): ParsedFile<CustomerInput>;
export function parseProducts(file: Buffer, ivaRates: TaxRate[]): ParsedFile<ProductInput>;
```

Códigos nuevos, en `ERROR_CODES` (lista declarada, no `UNDECLARED_ERROR_CODES`) y en el enum del contrato: `CATALOG_IMPORT_FILE_INVALID`, `CATALOG_IMPORT_HAS_ERRORS`, `CATALOG_IMPORT_NO_CHANGES`, `CATALOG_IMPORT_STALE`.

- [ ] **Paso 1: pruebas que fallan.** Un ayudante local `sheet(name, headers, rows)` arma el libro con `writeXlsx`; para celdas numéricas, `workbook` de `test/support/xlsx.ts`.

```ts
// Errores de archivo: ApiException 422 CATALOG_IMPORT_FILE_INVALID, con estos textos
it.each([
  ['un archivo que no es xlsx', 'El archivo no es un Excel (.xlsx) que se pueda leer'],
  ['la plantilla de productos en clientes', 'El archivo no tiene la hoja «Clientes»: use la plantilla de clientes'],
  ['sin la columna Identificación', 'Falta la columna «Identificación»: use la plantilla de clientes'],
  ['solo encabezados', 'El archivo no tiene filas con datos'],
  ['1.001 filas', 'El archivo pasa de 1.000 filas o es demasiado grande: divídalo en varios'],
])…

// Errores de fila: { row, column, message }
it.each([
  ['cédula 102030405', 'Identificación', 'No tiene el formato de su tipo. Si empieza con cero, revise que Excel no lo haya quitado'],
  ['tipo «05»', 'Tipo de identificación', 'Elija una opción de la lista'],
  ['nombre vacío', 'Nombre o razón social', 'Es obligatoria'],
  ['nombre con salto de línea', 'Nombre o razón social', 'Admite hasta 300 caracteres, sin saltos de línea'],
  ['correo «ana@»', 'Correo', 'No es un correo válido'],
  ['celda #N/A', 'Dirección', 'La celda tiene un error o un valor que no es texto ni número'],
  ['identificación repetida', 'Identificación', 'Repite la identificación de la fila 2'],
])…
it.each([
  ['código «con espacio»', 'Código', 'Hasta 25 caracteres: letras sin tilde, números, punto, guion y guion bajo'],
  ['precio -1', 'Precio unitario sin IVA', 'Debe ser un número sin signo, con hasta 6 decimales'],
  ['precio de texto «1,234»', 'Precio unitario sin IVA', 'No se sabe si es decimal o miles: escríbalo como número, sin separador de miles'],
  ['tarifa «10»', 'Tarifa de IVA', 'Elija una opción de la lista'],
  ['código repetido', 'Código', 'Repite el código de la fila 2'],
])…

it('acepta la etiqueta completa o solo el nombre, sin distinguir mayúsculas ni tildes', …); // '05 - CÉDULA', 'cedula' → '05'
it('acepta una identificación guardada como número', …);        // celda 1712345678 → '1712345678'
it('el precio 1.1000000000000001 es 1.1 y el texto «12,50» es 12.50', …);
it('encuentra las columnas en otro orden e ignora las que no conoce', …);
it('ningún mensaje contiene lo que decía la celda', …);
it('la fila del error es la de Excel aunque haya filas vacías antes', …);
```

- [ ] **Paso 2:** `npx vitest run --project unit test/unit/catalog test/unit/common/error-codes.spec.ts`. Esperado: falla.
- [ ] **Paso 3: implementar.**
  - Las reglas no se repiten: cada fila pasa por `plainToInstance` y `validateSync` con `CustomerDto` o `ProductDto`, y el campo que falla toma su mensaje en español de una tabla por campo.
  - `readSheet` con `maxBytes: 20_000_000` y `maxRows: MAX_IMPORT_ROWS + 1`: el encabezado, que es la primera fila con datos, también cuenta. Los encabezados se comparan sin mayúsculas, tildes ni el `*` final.
  - Solo un error por celda; el primero, en el orden: celda con error, obligatoria, opción de lista, regla del DTO, formato de identificación, repetida.
  - Los textos se limpian con `strip` tras cambiar U+00A0 por espacio. Las opcionales vacías quedan en `null`.
  - `CustomerService.validateIdentification` pasa a usar `identificationRules` e `identificationFits`, sin cambiar sus respuestas; se retira `isFinalConsumerNumber` si nadie más lo usa.
- [ ] **Paso 4:** `npm test && npm run lint && npm run typecheck`. Esperado: todo pasa.
- [ ] **Paso 5:** `git add src contracts test && git commit -m "feat(catalog): lectura y validación de las filas del Excel"`

---

### Tarea 5: qué se crea y qué cambia

**Archivos:** crear `src/catalog/catalog-import-plan.ts`, `test/unit/catalog/catalog-import-plan.spec.ts`.

**Consume:** `ParsedRow`. **Produce:**

```ts
export interface Existing<T> { id: string; version: string; input: T }
export interface ImportPlan<T> {
  creates: T[];
  updates: Array<{ id: string; version: string; input: T }>;
  unchanged: number;
  review: string; // SHA-256 en hexadecimal
}
export function planCustomers(tenantId: string, fileSha256: string, rows: ParsedRow<CustomerInput>[], existing: Existing<CustomerInput>[]): ImportPlan<CustomerInput>;
export function planProducts(tenantId: string, fileSha256: string, rows: ParsedRow<ProductInput>[], existing: Existing<ProductInput>[]): ImportPlan<ProductInput>;
```

- [ ] **Paso 1: pruebas que fallan**

```ts
it('separa nuevos, cambiados e iguales', …);            // 1 y 1 y 1
it('una opcional vacía conserva el dato guardado', () => {
  const plan = planCustomers(TENANT, SHA, [row({ name: 'Ana Ruiz', email: null })], [saved({ name: 'Ana', email: 'ana@ejemplo.ec' })]);
  expect(plan.updates[0]!.input).toMatchObject({ name: 'Ana Ruiz', email: 'ana@ejemplo.ec' });
});
it('una opcional vacía, sin más cambios, cuenta como igual', …);
it('10.5 y 10.500000 son el mismo precio', …);
it('la misma identificación con otro tipo es otro cliente', …);
it('review cambia con la empresa, el archivo, la versión de un registro o si deja de existir', …);
it('review no depende del orden en que llegan los existentes', …);
```

- [ ] **Paso 2:** `npx vitest run --project unit test/unit/catalog/catalog-import-plan.spec.ts`. Esperado: falla.
- [ ] **Paso 3: implementar.** `review` es el SHA-256 de `JSON.stringify([kind, tenantId, fileSha256, ...filas])`, con cada fila como `[row, 'create' | 'update' | 'same', id | null, version | null]`. Los precios se comparan con `formatDecimal(…, 6)`.
- [ ] **Paso 4:** repetir el paso 2. Esperado: pasa.
- [ ] **Paso 5:** `git add src/catalog test/unit/catalog && git commit -m "feat(catalog): plan de altas y cambios de una carga"`

---

### Tarea 6: rutas, transacción e historial

**Archivos:** crear `db/migration/V26__catalog_imports.sql`, `src/catalog/catalog-import.service.ts`, `src/catalog/catalog-import.controller.ts`, `test/unit/catalog/catalog-import.controller.spec.ts`, `test/integration/catalog/catalog-import-api.int.spec.ts`; modificar `src/database/schema.ts`, `src/catalog/catalog.module.ts`, `src/compliance/audit-log.ts`, `contracts/openapi.yaml`, `docs/04-database-design.md`, `docs/10-security.md`, `docs/11-api-specification.md`, `docs/route-inventory.md`.

**Consume:** todo lo anterior. **Produce, para la web:**

| Método | Ruta | Quién | Respuesta |
| --- | --- | --- | --- |
| GET | `/catalog-imports/templates/{kind}` | miembro | 200, `.xlsx` adjunto: `plantilla-clientes.xlsx` o `plantilla-productos.xlsx` |
| POST | `/catalog-imports/{kind}/preview` | quien puede crear ese tipo | 200 `CatalogImportPreview` |
| POST | `/catalog-imports/{kind}` | quien puede crear ese tipo | 201 `CatalogImport` |
| GET | `/catalog-imports?page=&size=` | miembro | 200 `{items: CatalogImport[], page, size, total}` |

`{kind}` es `customers` o `products`; otro valor, `404 NOT_FOUND`.

```ts
interface CatalogImportFile { fileName: string; content: string }            // cuerpo de preview; content en Base64
interface ConfirmCatalogImport extends CatalogImportFile { review: string }  // cuerpo de la confirmación
interface CatalogImportPreview {
  rowCount: number; created: number; updated: number; unchanged: number;
  errorCount: number; errors: RowError[];  // los 100 primeros
  review: string | null;                   // null si hay errores; entonces created, updated y unchanged son 0
}
interface CatalogImport {
  id: string; kind: 'CUSTOMERS' | 'PRODUCTS'; fileName: string;
  createdBy: string | null; createdAt: string; // correo de la persona; instante UTC
  rowCount: number; created: number; updated: number; unchanged: number;
}
```

- [ ] **Paso 1: migración**

```sql
-- Historial de cargas masivas de clientes y productos: quién cargó qué archivo y con qué resultado. El archivo no
-- se guarda: tiene datos personales.
CREATE TABLE catalog_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 kind varchar(20) NOT NULL CHECK (kind IN ('CUSTOMERS','PRODUCTS')),
 file_name varchar(255) NOT NULL,
 file_sha256 varchar(64) NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
 row_count integer NOT NULL CHECK (row_count > 0),
 created_count integer NOT NULL CHECK (created_count >= 0),
 updated_count integer NOT NULL CHECK (updated_count >= 0),
 unchanged_count integer NOT NULL CHECK (unchanged_count >= 0),
 created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (row_count = created_count + updated_count + unchanged_count)
);
CREATE INDEX idx_catalog_imports_tenant ON catalog_imports (tenant_id, created_at DESC, id);
CREATE TRIGGER catalog_imports_append_only BEFORE UPDATE OR DELETE ON catalog_imports
 FOR EACH ROW EXECUTE FUNCTION reject_change_to_append_only();
CREATE TRIGGER catalog_imports_no_truncate BEFORE TRUNCATE ON catalog_imports
 FOR EACH STATEMENT EXECUTE FUNCTION reject_change_to_append_only();
```

  Añadir `CatalogImports` a `src/database/schema.ts` a mano, con columnas y tabla en orden alfabético, como lo deja `kysely-codegen`; `schema-codegen.int.spec.ts` lo comprueba en GitHub.

- [ ] **Paso 2: pruebas unitarias que fallan** (`catalog-import.controller.spec.ts`, con el servicio simulado)

```ts
it('un content que no es Base64 es 400 MALFORMED_REQUEST', …);
it('más de 716.800 bytes es 422 CATALOG_IMPORT_FILE_INVALID', …);
it('un tipo desconocido es 404', …);
it('el cuerpo volcado a texto o a JSON no lleva el contenido', …); // toString y toJSON, como UploadCertificateDto
```

- [ ] **Paso 3: pruebas de integración** (se corren en GitHub)

```ts
it('revisa sin guardar y confirma lo revisado', …);         // preview: 0 filas en customers; confirmar: 201 y cantidades iguales
it('actualiza lo que existe y conserva el correo si la celda va vacía', …);
it('con un error no guarda ninguna fila', …);               // 422 CATALOG_IMPORT_HAS_ERRORS, customers y catalog_imports sin cambios
it('si un cliente cambió después de la revisión, 409 CATALOG_IMPORT_STALE y no guarda nada', …);
it('confirmar dos veces deja una sola carga', …);           // la segunda, 409 CATALOG_IMPORT_STALE
it('dos confirmaciones a la vez dejan una sola carga', …);  // Promise.all → [201, 409]
it('sin nada que cambiar, 422 CATALOG_IMPORT_NO_CHANGES', …);
it('BILLER carga clientes pero no productos; AUDITOR ninguno, y ve el historial', …); // 403 ROLE_FORBIDDEN
it('una API key recibe 403 API_KEY_NOT_ALLOWED en las cuatro rutas', …);
it('los registros y el historial de otra empresa ni se ven ni se tocan', …); // mismo sku en dos empresas
it('cada registro deja su evento con importId y sin datos personales', …);
it('el historial no se puede cambiar ni borrar', …);        // UPDATE y DELETE por SQL fallan
it('carga 1.000 productos y luego los actualiza', …);
it('la plantilla descargada, llena, se puede cargar', …);
```

- [ ] **Paso 4:** `npx vitest run --project unit test/unit/catalog`. Esperado: falla el controlador.

- [ ] **Paso 5: implementar.**

```ts
export class CatalogImportService {
  constructor(db: Kysely<DB>, catalogs: CatalogRepository, audit: AuditLog);
  template(kind: ImportKind): Promise<Buffer>;
  preview(access: TenantAccess, kind: ImportKind, file: Buffer): Promise<CatalogImportPreview>;
  confirm(access: TenantAccess, kind: ImportKind, fileName: string, file: Buffer, review: string): Promise<CatalogImport>;
  history(access: TenantAccess, page: number, size: number): Promise<PageResponse<CatalogImport>>;
}
// audit-log.ts: un solo INSERT, con las mismas reglas que recordFor
recordManyFor(trx: Transaction<DB>, access: TenantAccess, action: string, entityType: string,
  entries: Array<{ entityId: string; metadata: Record<string, unknown> }>): Promise<void>; // sin entradas, no hace nada
```

  - Controlador `catalog-imports` con `@UseGuards(CurrentUserGuard, TenantAccessGuard)`. Permiso antes de leer el archivo: `requireBilling()` para clientes, `requireProductCreation()` para productos.
  - DTO: `fileName` con `NotBlank`, `Size({ max: 255 })` y `NoControlChars`; `content` con `NotBlank` y `Size({ max: 960_000 })`; `review` con `NotNull` y `Pattern('[0-9a-f]{64}')`.
  - `confirm`, en una transacción y en este orden: leer el archivo; con errores, `422 CATALOG_IMPORT_HAS_ERRORS`; leer los existentes de la empresa, no borrados, con `ORDER BY id FOR UPDATE`; recalcular el plan; si `review` no coincide, `409 CATALOG_IMPORT_STALE` («Los datos cambiaron desde la revisión. Revise el archivo de nuevo»); sin altas ni cambios, `422 CATALOG_IMPORT_NO_CHANGES`; insertar; actualizar; historial; auditoría.
  - Las altas van en un `INSERT` de varias filas. Los cambios, en un `UPDATE … FROM unnest(…)` con filtro por `tenant_id`, `version` y `deleted_at IS NULL`, sumando 1 a `version`. Si cambia menos filas de las previstas, o salta `customers_identification_key` o `products_sku_key`, es `409 CATALOG_IMPORT_STALE`.
  - Auditoría: las acciones de siempre (`CUSTOMER_CREATED`, `CUSTOMER_UPDATED`, `PRODUCT_CREATED`, `PRODUCT_UPDATED`) con `{ idType, importId }` o `{ sku, importId }`.
  - La plantilla se responde como en `artifact.controller.ts`: `res.end`, `Content-Disposition: attachment` y tipo `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.

- [ ] **Paso 6: contrato y documentación.** En `openapi.yaml`, las cuatro rutas, solo con `bearerAuth`, y los esquemas `CatalogImportFile`, `ConfirmCatalogImport`, `CatalogImportPreview`, `CatalogImportRowError` y `CatalogImport`. Las rutas en `docs/11-api-specification.md` y `docs/route-inventory.md`; la tabla en `docs/04-database-design.md`; en `docs/10-security.md`, que el archivo no se guarda ni se registra, sus límites, el rechazo de `DOCTYPE` y que el historial es de solo inserción.

- [ ] **Paso 7:** `npm test && npm run lint && npm run typecheck && npm run build && npm audit --omit=dev --audit-level=high`. Esperado: todo pasa.
- [ ] **Paso 8:** `git add db src contracts docs test && git commit -m "feat(catalog): carga masiva de clientes y productos con historial"`
- [ ] **Paso 9:** con el visto bueno del usuario, pull request a `dev`. Decir que la integración no se corrió en local y comprobar su resultado en GitHub tras fusionar.
