import {
  JsonEnum,
  JsonLocalDate,
  JsonString,
  NoControlChars,
  NotBlank,
  NotNull,
  Pattern,
  Size,
} from '../common/constraints.js';
import { METHODS, type PaymentMethod, type PaymentPeriod, PERIODS } from './payment-rules.js';

/** Importe en dólares: hasta 8 enteros y 2 decimales, lo que cabe en subscription_payments.amount. */
const PAYMENT_AMOUNT = '[0-9]{1,8}(\\.[0-9]{1,2})?';

/** Cuerpo de POST /admin/subscriptions/{tenantId}/payments. */
export class RegisterPaymentDto {
  @JsonString()
  @NotNull()
  @Size({ max: 20 })
  plan!: string;

  @JsonEnum(PERIODS)
  @NotNull()
  period!: PaymentPeriod;

  /** Lo recibido; que sea mayor que cero lo comprueba el servicio. */
  @JsonString()
  @NotNull()
  @Pattern(PAYMENT_AMOUNT)
  amount!: string;

  @JsonLocalDate()
  @NotNull()
  paidOn!: string;

  @JsonEnum(METHODS)
  @NotNull()
  method!: PaymentMethod;

  @JsonString()
  @Size({ max: 100 })
  @NoControlChars()
  reference?: string | null;

  @JsonString()
  @Size({ max: 500 })
  @NoControlChars()
  note?: string | null;
}

/** Cuerpo de POST /admin/subscriptions/{tenantId}/payments/{paymentId}/void. */
export class VoidPaymentDto {
  @JsonString()
  @NotBlank()
  @Size({ max: 300 })
  @NoControlChars()
  reason!: string;
}
