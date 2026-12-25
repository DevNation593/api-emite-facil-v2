# Planes editables, pagos de las suscripciones y una empresa por cuenta

Estado: aprobado el 2026-12-24.

## Intención

Quien administra la plataforma necesita llevar el negocio desde el panel: qué planes se ofrecen, qué empresas han
pagado y cuánto consume cada una, sin tocar la base ni el código. Cada cuenta lleva una sola empresa.

## Situación actual

- El cupo cuenta los comprobantes de producción autorizados en el mes (Ecuador). Los de pruebas no cuentan ni se ven, y
  el panel parece no contar nada a quien aún emite en pruebas.
- Los cuatro planes (`FREE`, `ENTREPRENEUR`, `SME`, `ENTERPRISE`), sus cupos y sus límites de empresas están fijos en
  `src/subscription/subscription-rules.ts`. Los precios solo existen en la portada de la web.
- No se registran pagos. La cuenta tiene estado (`TRIAL`, `ACTIVE`, `SUSPENDED`, `CANCELLED`) y `valid_until`, que
  impide emitir al vencer.
- Una cuenta crea hasta 3 empresas con Pyme y 10 con Empresa.

## Decisiones tomadas

- El cupo cuenta **solo producción** (decidido por el dueño, 2026-12-24).
- Una empresa por cuenta, en todos los planes (pedido por el dueño).
- Los pagos se registran a mano.

## No objetivos

- Cobro en línea con tarjeta o pasarela.
- Emitir la factura de la propia suscripción.
- Avisos por correo de vencimiento.
- Prorrateo al cambiar de plan a mitad de periodo.
- Que el cliente vea sus pagos o suba el comprobante de su transferencia.

## Anti-objetivos (fallaría aunque funcione)

- Que un pago registrado dos veces por un doble clic amplíe dos veces la vigencia.
- Que se pueda borrar o alterar un pago sin dejar rastro.
- Que editar o desactivar un plan deje sin emitir a quien ya lo tiene.
- Que una empresa que ya existe deje de emitir por la regla de una por cuenta.

## Diseño

### 1. Contador

- Antes de cambiar nada se confirma con datos de producción si hay facturas del ambiente 2 autorizadas este mes que no
  se cuenten. Si las hay, es un fallo aparte: se reproduce con una prueba y se corrige primero.
- `GET /admin/subscriptions` y la suscripción de la empresa añaden `testDocuments`: autorizados en pruebas en el mes.
  Es informativo y no interviene en el cupo.
- El panel muestra «0 de 15» y debajo «12 de pruebas, no cuentan».

### 2. Una empresa por cuenta

- `reserveCompany` admite una empresa por cuenta con cualquier plan. La segunda responde `403 COMPANY_LIMIT_REACHED`,
  como hoy, con el mensaje «Cada cuenta lleva una sola empresa».
- Las cuentas que ya tienen varias las conservan y siguen emitiendo con todas, con el cupo compartido.
- Web: «Empresas» no ofrece crear otra si ya hay una; el cambio de empresa solo aparece a quien tenga varias. La
  portada deja de anunciar varias empresas.

### 3. Planes

Tabla `plans`:

| Columna | Detalle |
|---|---|
| `code` | Clave. Los cuatro actuales conservan la suya; los nuevos reciben una generada, que no cambia |
| `name`, `description` | Lo que ve el cliente |
| `monthly_price`, `yearly_price` | `numeric(10,2)` en dólares, sin IVA; el anual es opcional |
| `document_quota` | Comprobantes de producción al mes; nulo, sin límite |
| `offered` | Si se ofrece en la portada y se puede asignar a una cuenta nueva |
| `featured`, `position` | Recomendado y orden en la portada |

- La migración la llena con los planes, cupos y precios actuales, y `account_subscriptions.plan` pasa a ser clave foránea.
- **Cambiar el cupo** se aplica al momento a todas las cuentas con ese plan; el formulario dice a cuántas afecta.
  **Cambiar el precio** no altera pagos ya registrados.
- Un plan no se borra. Se deja de ofrecer, y quien lo tiene lo conserva y puede renovarlo.
- `FREE` es el plan de las cuentas nuevas: siempre se ofrece y su precio es 0.
- Rutas: `GET`, `POST` y `PUT /admin/plans` (solo administración) y `GET /plans`, pública, con solo los planes ofrecidos.
- La portada lee `GET /plans` en el servidor con una caché breve. Si la API no responde, muestra la portada sin precios.

### 4. Pagos

Tabla `subscription_payments`: cuenta, plan, periodo (`MONTHLY` o `YEARLY`), importe recibido, fecha del pago, forma
(`TRANSFER`, `DEPOSIT`, `CASH`, `CARD`, `OTHER`), referencia, nota, periodo cubierto (desde, hasta), quién y cuándo lo
registró y, si se anuló, quién, cuándo y por qué.

- **Registrar un pago**, en una transacción con la cuenta bloqueada:
  - Cubre desde el día siguiente a `valid_until` si la cuenta sigue vigente; si venció o no tenía fecha, desde la
    fecha del pago. Dura un mes o un año de calendario.
  - Pone el plan pagado, el estado `ACTIVE` y la vigencia nueva. Un pago reactiva una cuenta suspendida o cancelada; el
    formulario lo avisa.
  - El importe se propone con el precio del plan y se puede cambiar (IVA, descuentos). Se guarda lo recibido.
  - Exige `Idempotency-Key`: repetir el envío devuelve el mismo pago.
- **Anular**: solo el último pago sin anular, con motivo. Restaura el plan, el estado y la vigencia anteriores. Si
  alguien cambió la suscripción a mano después del pago, no la toca y lo dice. La fila nunca se borra: un disparador
  rechaza `DELETE` y cualquier `UPDATE` que no sea la anulación.
- Cada registro y cada anulación dejan su evento de auditoría.
- **Situación de pago**, calculada y no guardada:

| Situación | Cuándo |
|---|---|
| Gratis | El plan cuesta 0 |
| Sin fecha | Plan de pago sin `valid_until` |
| Al día | Vence en más de 7 días |
| Por vencer | Vence en 7 días o menos |
| Vencida | `valid_until` ya pasó |

- Rutas, solo de administración: `GET` y `POST /admin/subscriptions/{tenantId}/payments` y
  `POST /admin/subscriptions/{tenantId}/payments/{id}/void`. `GET /admin/subscriptions` añade la situación, el último
  pago y un filtro.

Al vencer sigue valiendo la regla de hoy: puede consultar, no emitir. No baja sola al plan Gratis.

### Panel

```
Plataforma
  Suscripciones     Planes

Empresa             Plan    Pago          Vigente hasta   Autorizados    
Comercial Andina    Pyme    Al día        30/06/2027      120 de 250     Editar · Pagos
Ferretería Sur      Pyme    Por vencer    28/12/2026      40 de 250      Editar · Pagos
Taller Rivas        Gratis  Gratis        —               0 de 15        Editar · Pagos
                                                          12 de pruebas
```

«Pagos» abre el historial de la empresa, con «Registrar pago» y, en el último, «Anular».

## Alternativas consideradas

- **Planes fijos en código, solo con pagos nuevos.** Menos trabajo, pero cada cambio de precio o cupo exige un despliegue.
  No cumple lo pedido.
- **Un solo campo «pagado: sí/no» en la suscripción.** No dice cuándo, cuánto ni hasta cuándo, y se olvida de marcar.
- **Pasarela de pago.** Automatiza el cobro, pero exige contrato, conciliación y reembolsos. Puede venir después: crearía
  las mismas filas de pago.

## Entrega

En pull requests separados y en este orden. Cada parte entra primero en la API y luego en la web, porque la web comprueba
que su copia del contrato sea la de la API:

1. Contador (y su corrección, si hay fallo).
2. Una empresa por cuenta.
3. Planes. `SubscriptionPlan` deja de ser una lista cerrada en el contrato: es un cambio incompatible, y la web debe
   actualizarse antes de crear el primer plan nuevo.
4. Pagos.

Cada parte lleva sus pruebas de integración: aislamiento entre cuentas, permisos de administración, dos pagos a la vez, reintento
con la misma clave, anulación, y cuentas que ya tenían varias empresas. Se actualizan `contracts/openapi.yaml` y los
documentos 04, 10 y 11.

## A criterio de quien lo construya

- Nombres internos, reparto en archivos y textos menores de la interfaz.
- Los 7 días de «Por vencer» van en una constante.
