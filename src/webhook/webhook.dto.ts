import {
  JsonBoolean,
  JsonString,
  JsonStringList,
  NotBlank,
  NotEmpty,
  NotNull,
  NotNullElements,
  PatternElements,
  Size,
} from '../common/bean-validation.js';
import { MAX_URL_LENGTH } from './webhook-url-policy.js';

/** Los tipos de aviso a los que se puede suscribir (`WebhookController.EVENT_TYPE`). */
export const EVENT_TYPE = 'document\\.(received|authorized|rejected|delivered)';

/** Cuerpo de POST /webhooks/subscriptions (WebhookController.CreateSubscriptionRequest de Java). */
export class CreateSubscriptionDto {
  @JsonString()
  @NotBlank()
  @Size({ max: MAX_URL_LENGTH })
  url!: string;

  @JsonStringList()
  @NotEmpty()
  @Size({ max: 8 })
  @NotNullElements()
  @PatternElements(EVENT_TYPE)
  eventTypes!: string[];

  @JsonString()
  @Size({ max: 200 })
  description?: string | null;
}

/** Cuerpo de PUT /webhooks/subscriptions/{id} (WebhookController.UpdateSubscriptionRequest de Java). */
export class UpdateSubscriptionDto extends CreateSubscriptionDto {
  @JsonBoolean()
  @NotNull()
  enabled!: boolean;
}
