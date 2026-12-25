import {
  JsonEnum,
  JsonLocalDate,
  JsonString,
  JsonStringList,
  NotNull,
  NotNullElements,
  PatternElements,
  Size,
} from '../common/constraints.js';
import { STATUSES, SUBMODULES, type SubscriptionStatus } from './subscription-rules.js';

/** Cuerpo de PUT /admin/subscriptions/{tenantId}. Los submódulos repetidos cuentan una vez. */
export class UpdateSubscriptionDto {
  /** El código de un plan; que exista y se ofrezca lo comprueba el servicio. */
  @JsonString()
  @NotNull()
  @Size({ max: 20 })
  plan!: string;

  @JsonEnum(STATUSES)
  @NotNull()
  status!: SubscriptionStatus;

  @JsonLocalDate()
  validUntil?: string | null;

  @JsonStringList()
  @NotNull()
  @Size({ max: 12 })
  @NotNullElements()
  @PatternElements(SUBMODULES.join('|'))
  modules!: string[];
}
