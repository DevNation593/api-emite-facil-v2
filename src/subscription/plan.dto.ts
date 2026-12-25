import {
  JsonBoolean,
  JsonInteger,
  JsonString,
  Max,
  Min,
  NoControlChars,
  NotBlank,
  NotNull,
  Pattern,
  Size,
} from '../common/constraints.js';

/** Precio en dólares: hasta 8 enteros y 2 decimales, lo que cabe en plans.monthly_price. */
const PLAN_PRICE = '[0-9]{1,8}(\\.[0-9]{1,2})?';

/** Cuerpo de POST /admin/plans y PUT /admin/plans/{code}: el plan completo, sin su código. */
export class PlanDto {
  @JsonString()
  @NotBlank()
  @Size({ max: 60 })
  @NoControlChars()
  name!: string;

  @JsonString()
  @Size({ max: 200 })
  @NoControlChars()
  description?: string | null;

  @JsonString()
  @NotNull()
  @Pattern(PLAN_PRICE)
  monthlyPrice!: string;

  /** Sin él, el plan solo se paga por mes. */
  @JsonString()
  @Pattern(PLAN_PRICE)
  yearlyPrice?: string | null;

  /** null, sin límite. Hay que enviarlo: olvidarlo no puede dejar un plan sin límite (lo comprueba el controlador). */
  @JsonInteger()
  @Min(1)
  @Max(1_000_000)
  documentsQuota?: number | null;

  @JsonBoolean()
  @NotNull()
  offered!: boolean;

  @JsonBoolean()
  @NotNull()
  featured!: boolean;

  @JsonInteger()
  @NotNull()
  @Min(0)
  @Max(999)
  position!: number;
}
