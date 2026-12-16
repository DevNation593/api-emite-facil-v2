import {
  canonicalModules,
  isActive,
  moduleOfDocumentType,
  PLAN_QUOTAS,
  PLANS,
  periodStart,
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

it('cada plan tiene su cupo y el período empieza el primero del mes', () => {
  expect(PLANS.every((plan) => PLAN_QUOTAS[plan] > 0)).toBe(true);
  expect(periodStart('2026-12-16')).toBe('2026-12-01');
});
