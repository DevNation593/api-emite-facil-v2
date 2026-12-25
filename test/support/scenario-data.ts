import { randomInt } from 'node:crypto';

/* Cuerpos de las peticiones de alta, sin depender de la aplicación: los usa también la siembra de test/load. */

/** Un RUC al azar con el sufijo 001 del establecimiento principal (TestData.ruc). */
export function randomRuc(): string {
  return `${String(randomInt(1_000_000_000, 9_999_999_999)).padStart(10, '0')}001`;
}

export function taxpayerJson(ruc: string): Record<string, unknown> {
  return {
    ruc,
    legalName: 'Comercial Andina S.A.',
    tradeName: 'Andina',
    headOfficeAddress: 'Av. Amazonas N34-12, Quito',
    defaultEnvironment: '1',
  };
}

export function customerJson(idType: string, idNumber: string, name: string): Record<string, unknown> {
  return {
    idType,
    idNumber,
    name,
    email: 'cliente@example.test',
    address: 'Av. República, Quito',
    phone: '022345678',
  };
}

export function productJson(sku: string, unitPrice: string, ivaRateCode: string): Record<string, unknown> {
  return { sku, name: 'Servicio de consultoría', unitPrice, ivaRateCode };
}
