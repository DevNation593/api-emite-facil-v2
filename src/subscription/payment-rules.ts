import { DateTime } from 'luxon';

/** Reglas de los pagos de las suscripciones, sin base ni Nest. Las fechas son de Ecuador, YYYY-MM-DD. */

export const PERIODS = ['MONTHLY', 'YEARLY'] as const;
export type PaymentPeriod = (typeof PERIODS)[number];

export const METHODS = ['TRANSFER', 'DEPOSIT', 'CASH', 'CARD', 'OTHER'] as const;
export type PaymentMethod = (typeof METHODS)[number];

/** Cómo va el pago de una cuenta: se calcula con su plan y su vigencia, no se guarda. */
export const PAYMENT_STATUSES = ['FREE', 'NO_DATE', 'CURRENT', 'DUE_SOON', 'OVERDUE'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** Días antes del vencimiento en que la cuenta pasa a «por vencer». */
export const DUE_SOON_DAYS = 7;

export function isPaymentStatus(value: string): value is PaymentStatus {
  return (PAYMENT_STATUSES as readonly string[]).includes(value);
}

/**
 * Los días que cubre un pago hecho el día `paidOn`. Si la cuenta estaba vigente ese día, empieza al siguiente
 * de su vigencia (también si se registra cuando ya venció: el cliente pagó a tiempo); si no, el mismo día
 * del pago.
 */
export function coverage(
  validUntil: string | null,
  paidOn: string,
  period: PaymentPeriod,
): { from: string; to: string } {
  const start =
    validUntil !== null && validUntil >= paidOn ? day(validUntil).plus({ days: 1 }) : day(paidOn);
  const next = start.plus(period === 'MONTHLY' ? { months: 1 } : { years: 1 });
  // Si el mes final no tiene ese día (del 31 de enero al 28 de febrero), cubre ese mes hasta su último día.
  const end = next.day === start.day ? next.minus({ days: 1 }) : next;
  return { from: start.toISODate()!, to: end.toISODate()! };
}

function day(date: string): DateTime {
  const parsed = DateTime.fromISO(date, { zone: 'utc' });
  if (!parsed.isValid) throw new Error(`Fecha inválida: ${date}`);
  return parsed;
}
