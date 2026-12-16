/**
 * Reglas de la suscripción: planes, estados, submódulos y si se puede emitir. El plan, el estado y la
 * vigencia son de la cuenta del propietario y cubren todas sus empresas; los submódulos son de cada
 * empresa. Sin base ni Nest: las usan el servicio, el panel de administración, la emisión y el alta de
 * empresas.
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
 * Comprobantes autorizados en producción por mes de cada plan, sumando todas las empresas de la cuenta
 * (los de la portada); null, sin límite. Al llegar al cupo la cuenta no emite más en producción hasta el
 * mes siguiente o hasta subir de plan. El ambiente de pruebas no cuenta.
 */
export const PLAN_QUOTAS: Readonly<Record<Plan, number | null>> = {
  FREE: 15,
  ENTREPRENEUR: 80,
  SME: 250,
  ENTERPRISE: null,
};

/**
 * Empresas que puede crear la cuenta con cada plan. Si baja de plan, las que ya tenía siguen emitiendo;
 * solo no puede crear otra.
 */
export const PLAN_COMPANIES: Readonly<Record<Plan, number>> = {
  FREE: 1,
  ENTREPRENEUR: 1,
  SME: 3,
  ENTERPRISE: 10,
};

/**
 * Estados finales de un comprobante que no cuentan para el cupo: el SRI no lo autorizó o no pasó el
 * esquema. Los demás que no están autorizados siguen en trámite y apartan su lugar en el cupo.
 */
export const UNCOUNTED_FINAL_STATES = ['RETURNED', 'NOT_AUTHORIZED', 'XSD_INVALID'] as const;

/** Si con `used` comprobantes (autorizados en el mes más en trámite) la cuenta puede emitir otro. */
export function withinQuota(plan: Plan, used: number): boolean {
  const quota = PLAN_QUOTAS[plan];
  return quota === null || used < quota;
}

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

/** Primer día del mes de `today` (YYYY-MM-DD): desde su medianoche en Ecuador cuenta el cupo del mes. */
export function periodStart(today: string): string {
  return `${today.slice(0, 8)}01`;
}
