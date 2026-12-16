import {
  canonicalModules,
  isActive,
  moduleOfDocumentType,
  PLAN_COMPANIES,
  PLAN_QUOTAS,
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

it('los cupos y las empresas de cada plan son los de la portada', () => {
  expect(PLAN_QUOTAS).toEqual({ FREE: 15, ENTREPRENEUR: 80, SME: 250, ENTERPRISE: null });
  expect(PLAN_COMPANIES).toEqual({ FREE: 1, ENTREPRENEUR: 1, SME: 3, ENTERPRISE: 10 });
  expect(periodStart('2026-12-16')).toBe('2026-12-01');
});

it('se emite mientras lo usado no llegue al cupo; Empresa no tiene límite', () => {
  expect(withinQuota('FREE', 14)).toBe(true);
  expect(withinQuota('FREE', 15)).toBe(false);
  expect(withinQuota('SME', 249)).toBe(true);
  expect(withinQuota('SME', 250)).toBe(false);
  expect(withinQuota('ENTERPRISE', 1_000_000)).toBe(true);
});
