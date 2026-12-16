import { JsonBoolean } from '../common/bean-validation.js';

/** Cuerpo de POST /taxpayers/{id}/production-activation (`ActivationRequest` de Java): la declaración es opcional. */
export class ActivationRequestDto {
  @JsonBoolean()
  sriProductionAuthorized?: boolean | null;
}
