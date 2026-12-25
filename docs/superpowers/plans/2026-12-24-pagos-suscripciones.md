# Pagos de las suscripciones — plan

**Objetivo:** parte 4 del [diseño](../specs/2026-12-24-planes-y-pagos-design.md): saber qué empresa ha pagado y hasta
cuándo, registrando los pagos a mano desde el panel.

**Restricciones:** un doble envío no amplía dos veces la vigencia; un pago no se borra ni se altera, solo se anula; todo
pasa con la cuenta bloqueada; el contrato entra primero en la API.

## Tarea 1 (API): tabla y reglas

- `V25__subscription_payments.sql`: la tabla guarda también el plan, el estado y la vigencia anteriores, para anular. Un
  disparador rechaza `DELETE`, `TRUNCATE` y todo `UPDATE` que no sea la anulación. `number` ordena los pagos.
- `payment-rules.ts`: periodo cubierto. Si la cuenta estaba vigente el día del pago, desde el día siguiente a
  `valid_until` (también si se registra después de vencer); si no, desde la fecha del pago. Cuando el mes final no tiene ese día, cubre hasta fin de mes.

## Tarea 2 (API): rutas, solo de administración

- `GET` y `POST /admin/subscriptions/{tenantId}/payments`, `POST .../payments/{id}/void`.
- `POST` exige `Idempotency-Key`, única por cuenta. `422 PLAN_PERIOD_NOT_AVAILABLE` si el plan no tiene precio para ese
  periodo; `422 PLAN_NOT_AVAILABLE` si no se ofrece y la cuenta no lo tiene; `409 PAYMENT_NOT_LAST` y
  `409 PAYMENT_ALREADY_VOIDED` al anular.
- `GET /admin/subscriptions` añade `paymentStatus`, `lastPayment` y el filtro `payment`.
- Auditoría `PAYMENT_REGISTERED` y `PAYMENT_VOIDED` en la empresa desde la que se hizo.

## Tarea 3 (web)

- Columna «Pago» y filtro en Suscripciones; «Pagos» abre el historial, con registro y anulación del último.

## Verificación

Lint, tipos, compilación, unitarias, golden e integración en la API; pruebas, lint, tipos y compilación en la web, y la
pantalla abierta en el navegador.
