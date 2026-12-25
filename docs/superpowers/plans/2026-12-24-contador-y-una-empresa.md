# Contador de pruebas y una empresa por cuenta — plan

**Objetivo:** partes 1 y 2 del [diseño](../specs/2026-12-24-planes-y-pagos-design.md). Las partes 3 (planes) y 4 (pagos)
llevan su propio plan.

**Restricciones:** el cupo cuenta solo producción; quien ya tiene varias empresas las conserva y emite con todas; un
cambio del contrato entra primero en la API y después en la web.

## Tarea 1 (API): `testDocuments`

- `authorizedThisMonth(account, today, environment)` en `src/subscription/subscription-usage.ts`; el cupo usa `'2'`.
- `SubscriptionView` y `TenantSubscriptionView` añaden `testDocuments: number` (ambiente `'1'`).
- Prueba: con 2 autorizados en producción y 1 en pruebas, `documentsUsed` 2 y `testDocuments` 1; los del mes pasado no
  cuentan en ninguno; 15 de pruebas no cortan la emisión.

## Tarea 2 (API): una empresa por cuenta

- `COMPANIES_PER_ACCOUNT = 1` sustituye a `PLAN_COMPANIES`; `reserveCompany` conserva el bloqueo de la cuenta.
- `403 COMPANY_LIMIT_REACHED`, «Cada cuenta lleva una sola empresa».
- Pruebas: la segunda se rechaza con los cuatro planes; dos primeras altas a la vez dejan una sola; una cuenta que ya
  tenía dos las lista y emite con ambas.

## Tarea 3 (web)

- Copia del contrato y tipos; el panel muestra los comprobantes de pruebas; «Empresas» no ofrece crear otra; la portada
  no anuncia varias empresas; el mensaje de `COMPANY_LIMIT_REACHED`.

## Verificación

`npm run lint`, `npm run typecheck`, `npm test`, `npm run build` y las pruebas de integración de `subscription` y `tenancy`.
