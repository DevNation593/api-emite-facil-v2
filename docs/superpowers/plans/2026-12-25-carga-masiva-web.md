# Carga masiva desde Excel: plan de la web

> **Para quien lo ejecute:** SUB-SKILL OBLIGATORIA: usar superpowers:subagent-driven-development o superpowers:executing-plans, tarea por tarea. Los pasos llevan casillas (`- [ ]`).

**Objetivo:** descargar la plantilla, revisar y confirmar una carga desde Clientes y Productos, y ver el historial en Catálogos.

**Arquitectura:** una ventana compartida (`CatalogImportForm`) que abren las dos pantallas y una pantalla nueva de historial. Las reglas y los mensajes de cada fila son de la API; la web solo comprueba que haya archivo, su extensión y su tamaño.

**Tecnología:** Next.js 16, React 19, `openapi-fetch`, Vitest y Testing Library. Sin dependencias nuevas.

**Diseño:** `docs/superpowers/specs/2026-12-25-carga-masiva-design.md`, en `api-emite-facil-v2`.

## Restricciones globales

- Repositorio `client-factura-facil`. Rama `feat/carga-masiva` **desde `origin/dev`** (el `main` local va por detrás). Pull request a `dev`.
- **Primero la API en `dev`:** el CI compara `contracts/openapi.yaml` con el de la API.
- Textos en español, de «usted». Nombres de pruebas en inglés, como las que ya hay.
- `src/api/schema.ts` solo se genera con `npm run api:generate`.
- Sin `style` en línea; las pantallas no se desplazan de lado a 375 px.
- El archivo no se guarda en el navegador. El límite de 1 MB del proxy no cambia.
- Commits `tipo(web): descripción en español`, sin líneas de coautoría.

## En qué fijarse al revisar

1. Cambiar de archivo tras revisar: la revisión anterior desaparece y no se puede confirmar (tarea 1).
2. Los datos cambian entre revisar y confirmar: se explica y se puede revisar de nuevo sin volver a elegir el archivo (tarea 1).
3. Doble clic en Confirmar: una sola petición (tarea 1).
4. Más de 100 errores: se dice cuántos hay en total (tarea 1).
5. Persona sin correo en el historial: «Sin correo», no una celda vacía (tarea 3).

---

### Tarea 1: la ventana de carga

**Archivos:** crear `src/lib/base64.ts`, `src/components/CatalogImportForm.tsx`, `src/components/CatalogImportForm.test.tsx`; modificar `src/app/(app)/settings/certificate/page.tsx`, `contracts/openapi.yaml`, `src/api/schema.ts`, `src/app/globals.css` solo si hace falta.

**Produce:**

```tsx
// src/lib/base64.ts, movida sin cambios desde la página del certificado
export async function toBase64(file: File): Promise<string>;

// src/components/CatalogImportForm.tsx
export type CatalogImport = components["schemas"]["CatalogImport"];
export function CatalogImportForm(props: {
  kind: "customers" | "products";
  onImported: (result: CatalogImport) => void;
  onCancel: () => void;
}): ReactElement;
/** «12 creados, 3 actualizados y 40 sin cambios». */
export function importSummary(result: Pick<CatalogImport, "created" | "updated" | "unchanged">): string;
```

- [ ] **Paso 1:** `git fetch && git switch -c feat/carga-masiva origin/dev`; copiar `contracts/openapi.yaml` desde la API en `dev`; `npm ci && npm run api:generate`.

- [ ] **Paso 2: pruebas que fallan**, con `stubApi` y `renderWithTenant`

```tsx
const file = (name = "clientes.xlsx", size = 10) => new File([new Uint8Array(size)], name);
const PREVIEW = { rowCount: 55, created: 12, updated: 3, unchanged: 40, errorCount: 0, errors: [], review: "a".repeat(64) };

it("offers the template of its kind", () => {
  // enlace «Descargar plantilla» con href /api/backend/catalog-imports/templates/customers y atributo download
});
it("reviews first and confirms exactly what was reviewed", async () => {
  // tras Revisar: «55 filas: 12 nuevas, 3 se actualizarán y 40 sin cambios.» y
  // «Se modificarán 3 clientes que ya existen.»; ningún POST a /catalog-imports/customers todavía.
  // Tras «Confirmar carga»: cuerpo { fileName: "clientes.xlsx", content, review: PREVIEW.review } y onImported una vez.
});
it("lists the errors by row and does not let confirm", …);   // tabla Fila, Columna, Problema; sin botón Confirmar carga
it("says how many errors there are when not all are listed", …); // «Se muestran los primeros 100 de 340 errores.»
it("says when there is nothing to change", …);               // «Todo lo del archivo ya está registrado igual.»; sin Confirmar
it("forgets the review when another file is chosen", …);
it("asks to review again when the data changed meanwhile", …); // 409 CATALOG_IMPORT_STALE: se ve el detalle y vuelve «Revisar», con el archivo puesto
it("sends a single confirmation on a double click", …);
it("refuses other extensions and files over 700 KB without calling the API", …);
// «Elija un archivo de Excel (.xlsx).» y «El archivo pasa de 700 KB: divídalo en varios.»
```

- [ ] **Paso 3:** `npx vitest run src/components/CatalogImportForm.test.tsx`. Esperado: falla, el módulo no existe.
- [ ] **Paso 4: implementar.** Estado: `file`, `preview`, `busy`, `error`. Pasos con `ol.steps` y tablas con `table-scroll` y `ruled`, que ya existen. El resumen va en un `Notice`; el aviso de lo que se modificará, en uno `warning`. Mientras trabaja, el botón dice «Revisando…» o «Cargando…» y queda deshabilitado.
- [ ] **Paso 5:** `npx vitest run src/components src/app/\(app\)/settings/certificate && npm run typecheck`. Esperado: pasa.
- [ ] **Paso 6:** `git add contracts src && git commit -m "feat(web): ventana para cargar un Excel de clientes o productos"`

---

### Tarea 2: botones en Clientes y Productos

**Archivos:** modificar `src/app/(app)/catalogs/customers/page.tsx`, `src/app/(app)/catalogs/products/page.tsx` y sus `page.test.tsx`.

**Consume:** `CatalogImportForm`, `importSummary`, `Modal`.

- [ ] **Paso 1: pruebas que fallan**, en las dos pantallas

```tsx
it("loads customers from a spreadsheet and shows them", …);
// «Cargar desde Excel» abre el diálogo «Cargar clientes desde Excel»; al terminar se cierra, se ve
// «Carga terminada: 12 creados, 3 actualizados y 40 sin cambios.» y la lista se vuelve a pedir en la página 0.
it("does not offer the load to who cannot register", …);
// Clientes: AUDITOR no lo ve y BILLER sí. Productos: AUDITOR y BILLER no lo ven.
```

- [ ] **Paso 2:** `npx vitest run src/app/\(app\)/catalogs`. Esperado: falla.
- [ ] **Paso 3: implementar.** Botón secundario (`btn`) junto al principal, los dos dentro de `.actions` en `.sheet-head`; `canBill` en Clientes y `canWrite` en Productos. `Modal` con `wide`. El estado vacío de cada pantalla menciona también «Cargar desde Excel» a quien puede usarlo; ajustar las pruebas que fijan ese texto.
- [ ] **Paso 4:** repetir el paso 2. Esperado: pasa.
- [ ] **Paso 5:** `git add src && git commit -m "feat(web): carga desde Excel en clientes y productos"`

---

### Tarea 3: historial de cargas

**Archivos:** crear `src/app/(app)/catalogs/imports/page.tsx` y `page.test.tsx`; modificar `src/lib/modules.ts`, `src/app/(app)/modules.test.tsx`, `src/components/AppShell.test.tsx`, `README.md`.

- [ ] **Paso 1: pruebas que fallan**

```tsx
it("shows who loaded what, when and with which result", …);
// columnas Fecha, Persona, Tipo, Archivo, Creados, Actualizados, Sin cambios; Tipo es «Clientes» o «Productos»;
// la fecha pasa por formatInstant
it("says so when the person has no email", …);          // «Sin correo»
it("shows the empty state", …);                         // «Aún no hay cargas desde Excel.»
it("moves through the pages", …);                       // query page=1&size=20
it("shows the history to an auditor", …);
it("shows the API error", …);
```

  En `modules.test.tsx`: `["Catálogos", ["Clientes", "Productos", "Cargas"]]`. En `AppShell.test.tsx`, añadir `/catalogs/imports`.

- [ ] **Paso 2:** `npx vitest run src/app src/components/AppShell.test.tsx`. Esperado: falla.
- [ ] **Paso 3: implementar** con `useApi`, `Pager`, `EmptyState`, `ErrorNotice` y `NoTenant`, como la pantalla de Clientes. En `modules.ts`, `{ title: "Cargas", href: "/catalogs/imports" }`, visible para todos. En `README.md`, «Catálogos (`/catalogs`): Clientes, Productos y Cargas», y que clientes y productos se cargan también desde Excel.
- [ ] **Paso 4:** `npm run lint && npm run typecheck && npm test && npm run build`. Esperado: todo pasa.
- [ ] **Paso 5: probar en el navegador** contra la API local, a 1280 px y a 375 px: descargar la plantilla, llenarla con un registro nuevo, uno existente y uno con error; corregir, confirmar y verlo en Cargas. Si no hay API local disponible, decirlo en el pull request.
- [ ] **Paso 6:** `git add src README.md && git commit -m "feat(web): historial de cargas desde Excel"`
- [ ] **Paso 7:** con el visto bueno del usuario, pull request a `dev`, después de que la API esté en `dev`.
