import {
  JsonEnum,
  JsonLocalDate,
  JsonStringList,
  NotNull,
  NotNullElements,
  PatternElements,
  Size,
} from '../common/constraints.js';
import { PLANS, STATUSES, SUBMODULES, type Plan, type SubscriptionStatus } from './subscription-rules.js';

/** Cuerpo de PUT /admin/subscriptions/{tenantId}. Los submódulos repetidos cuentan una vez. */
export class UpdateSubscriptionDto {
  @JsonEnum(PLANS)
  @NotNull()
  plan!: Plan;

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
