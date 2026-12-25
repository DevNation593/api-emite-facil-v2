import { coverage } from '../../../src/subscription/payment-rules.js';

describe('coverage', () => {
  it.each([
    // Sin fecha, o vencida antes del pago: desde el día del pago.
    [null, '2026-12-24', 'MONTHLY', '2026-12-24', '2027-01-23'],
    ['2026-12-23', '2026-12-24', 'MONTHLY', '2026-12-24', '2027-01-23'],
    // Vigente el día del pago: a continuación, sin perder ni regalar días.
    ['2026-12-24', '2026-12-24', 'MONTHLY', '2026-12-25', '2027-01-24'],
    ['2027-06-30', '2026-12-24', 'YEARLY', '2027-07-01', '2028-06-30'],
    // Pagó el 10, venció el 15 y se registra después: cubre desde el 16.
    ['2026-12-15', '2026-12-10', 'MONTHLY', '2026-12-16', '2027-01-15'],
    // El mes final no tiene ese día: hasta fin de mes, y el siguiente pago sigue con el mes entero.
    [null, '2027-01-31', 'MONTHLY', '2027-01-31', '2027-02-28'],
    ['2027-02-28', '2027-02-20', 'MONTHLY', '2027-03-01', '2027-03-31'],
    [null, '2028-02-29', 'YEARLY', '2028-02-29', '2029-02-28'],
  ] as const)('vigente hasta %s y pagado el %s (%s) cubre del %s al %s', (validUntil, paidOn, period, from, to) => {
    expect(coverage(validUntil, paidOn, period)).toEqual({ from, to });
  });
});
