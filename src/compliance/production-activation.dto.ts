import { JsonBoolean } from '../common/constraints.js';

/** Cuerpo de POST /taxpayers/{id}/production-activation: la declaración es opcional. */
export class ActivationRequestDto {
  @JsonBoolean()
  sriProductionAuthorized?: boolean | null;
}
