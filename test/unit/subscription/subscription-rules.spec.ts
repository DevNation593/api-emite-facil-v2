import {
  canonicalModules,
  isActive,
  moduleOfDocumentType,
  periodStart,
  withinQuota,
} from '../../../src/subscription/subscription-rules.js';

describe('isActive', () => {
  it('en prueba o activa emite sin vencimiento o hasta el último día de la vigencia', () => {
    for (const status of ['TRIAL', 'ACTIVE']) {
      expect(isActive(status, null, '2026-12-16')).toBe(true);
      expect(isActive(status, '2026-12-16', '2026-12-16')).toBe(true);
      expect(isActive(status, '2026-12-15', '2026-12-16')).toBe(false);
    }
  });

  it('suspendida o cancelada no emite, aunque siga vigente', () => {
    for (const status of ['SUSPENDED', 'CANCELLED', 'OTRO']) {
      expect(isActive(status, null, '2026-12-16')).toBe(false);
      expect(isActive(status, '2027-01-01', '2026-12-16')).toBe(false);
    }
  });
});

it('cada tipo de comprobante del SRI tiene su submódulo', () => {
  expect(['01', '03', '04', '05', '06', '07'].map(moduleOfDocumentType)).toEqual([
    'INVOICE',
    'PURCHASE_SETTLEMENT',
    'CREDIT_NOTE',
    'DEBIT_NOTE',
    'DELIVERY_GUIDE',
    'WITHHOLDING',
  ]);
  expect(() => moduleOfDocumentType('02')).toThrow();
});

it('los submódulos quedan en su orden, sin repetir ni colar desconocidos', () => {
  expect(canonicalModules(['WITHHOLDING', 'INVOICE', 'X', 'INVOICE', 'CREDIT_NOTE'])).toEqual([
    'INVOICE',
    'CREDIT_NOTE',
    'WITHHOLDING',
  ]);
});

it('el mes del cupo empieza el día primero', () => {
  expect(periodStart('2026-12-16')).toBe('2026-12-01');
});

it('se emite mientras lo usado no llegue al cupo; sin cupo no hay límite', () => {
  expect(withinQuota(15, 14)).toBe(true);
  expect(withinQuota(15, 15)).toBe(false);
  // El cupo del plan bajó con la cuenta ya por encima.
  expect(withinQuota(10, 14)).toBe(false);
  expect(withinQuota(null, 1_000_000)).toBe(true);
});
