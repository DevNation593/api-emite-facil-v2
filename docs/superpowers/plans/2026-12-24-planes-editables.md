# Planes editables — plan

**Objetivo:** parte 3 del [diseño](../specs/2026-12-24-planes-y-pagos-design.md): los planes pasan del código a la base y
se administran desde el panel. Los pagos (parte 4) llevan su propio plan.

**Restricciones:** cambiar o dejar de ofrecer un plan no deja sin emitir a quien ya lo tiene; el cupo se aplica con la
cuenta bloqueada, como hoy; los precios viajan como texto decimal, sin IVA; el contrato entra primero en la API.

## Tarea 1 (API): tabla `plans`

- `V24__plans.sql`: crea la tabla, la llena con los cuatro planes y convierte `account_subscriptions.plan` en clave foránea.
- `FREE` siempre se ofrece y no cuesta: lo garantiza un `CHECK`. El nombre no se repite (sin distinguir mayúsculas).
- La fila lleva un `id` uuid además de su `code`, porque `audit_events.entity_id` es uuid.
- El cupo se lee de la tabla; con la cuenta ya bloqueada se vuelve a leer su plan y, en otra consulta, el cupo.

## Tarea 2 (API): rutas

- `GET /admin/plans` (todos, con las cuentas que lo tienen), `POST /admin/plans`, `PUT /admin/plans/{code}`: solo
  administración, con auditoría `PLAN_CREATED` y `PLAN_UPDATED` (sin empresa).
- `GET /plans`: pública, solo los que se ofrecen.
- `409 PLAN_NAME_TAKEN`; `422 FREE_PLAN_FIXED` al poner precio a Gratis o dejar de ofrecerlo; `422 PLAN_NOT_AVAILABLE` al
  asignar un plan que no existe o que ya no se ofrece a una cuenta que no lo tenía.
- `Subscription` y `TenantSubscription` añaden `planName`; `plan` deja de ser una lista cerrada.

## Tarea 3 (web)

- «Planes» en el menú del panel, con alta y edición; el formulario dice a cuántas cuentas afecta un cambio de cupo.
- La suscripción elige entre los planes ofrecidos y el que ya tiene.
- La portada lee `GET /plans` en el servidor, con una caché de un minuto; si la API falla, sale sin precios.

## Verificación

Lint, tipos, compilación, unitarias, golden e integración completa en la API; pruebas, lint, tipos y compilación en la web.
