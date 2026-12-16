import { JsonString } from '../common/constraints.js';
import { OptionalBody } from '../common/validation.js';

/** Cuerpo, opcional, de POST /documents/{id}/deliveries. */
@OptionalBody()
export class DeliveryRequestDto {
  @JsonString()
  email?: string | null;
}
