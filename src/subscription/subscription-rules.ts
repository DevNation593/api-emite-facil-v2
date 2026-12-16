/**
 * Reglas de la suscripción de una empresa: planes, estados, submódulos y si puede emitir. Sin base ni
 * Nest: las usan el servicio, el panel de administración y la emisión.
 */

/** Los submódulos de comprobantes que se asignan a una empresa, en el orden en que se muestran. */
export const SUBMODULES = [
  'INVOICE',
  'DEBIT_NOTE',
  'CREDIT_NOTE',
  'DELIVERY_GUIDE',
  'PURCHASE_SETTLEMENT',
  'WITHHOLDING',
] as const;
export type Submodule = (typeof SUBMODULES)[number];

export const PLANS = ['FREE', 'ENTREPRENEUR', 'SME', 'ENTERPRISE'] as const;
export type Plan = (typeof PLANS)[number];

/** TRIAL y ACTIVE emiten mientras estén vigentes; SUSPENDED y CANCELLED no. */
export const STATUSES = ['TRIAL', 'ACTIVE', 'SUSPENDED', 'CANCELLED'] as const;
export type SubscriptionStatus = (typeof STATUSES)[number];

/**
 * Comprobantes por mes de cada plan. Es un dato que se muestra para seguir el consumo: la emisión no
 * se corta al llegar al cupo.
 */
export const PLAN_QUOTAS: Readonly<Record<Plan, number>> = {
  FREE: 50,
  ENTREPRENEUR: 300,
  SME: 1500,
  ENTERPRISE: 10000,
};

/** El submódulo de cada tipo de comprobante del SRI. */
const MODULE_BY_DOCUMENT_TYPE: Readonly<Record<string, Submodule>> = {
  '01': 'INVOICE',
  '03': 'PURCHASE_SETTLEMENT',
  '04': 'CREDIT_NOTE',
  '05': 'DEBIT_NOTE',
  '06': 'DELIVERY_GUIDE',
  '07': 'WITHHOLDING',
};

export function moduleOfDocumentType(code: string): Submodule {
  const module = MODULE_BY_DOCUMENT_TYPE[code];
  if (module === undefined) throw new Error(`Tipo de comprobante sin submódulo: ${code}`);
  return module;
}

export function isPlan(value: string): value is Plan {
  return (PLANS as readonly string[]).includes(value);
}

export function isStatus(value: string): value is SubscriptionStatus {
  return (STATUSES as readonly string[]).includes(value);
}

/** Los submódulos sin repetir, en el orden de SUBMODULES; ignora los que no lo son. */
export function canonicalModules(modules: readonly string[]): Submodule[] {
  return SUBMODULES.filter((module) => modules.includes(module));
}

/**
 * Si la suscripción deja emitir el día `today` (fecha de Ecuador, YYYY-MM-DD): en prueba o activa, y
 * sin vencer. `validUntil` es el último día en que puede emitir; null, sin vencimiento.
 */
export function isActive(status: string, validUntil: string | null, today: string): boolean {
  if (status !== 'TRIAL' && status !== 'ACTIVE') return false;
  return validUntil === null || validUntil >= today;
}

/** Primer día del mes de `today` (YYYY-MM-DD): desde ahí se cuentan los comprobantes del período. */
export function periodStart(today: string): string {
  return `${today.slice(0, 8)}01`;
}
