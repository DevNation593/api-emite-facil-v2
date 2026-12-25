import type { Decimal } from 'decimal.js';
import { type Kysely, sql, type Transaction } from 'kysely';
import { BigDecimal } from '../common/big-decimal.js';
import { parseDecimal } from '../common/decimals.js';
import type { DB } from '../database/schema.js';

/** Código del IVA en la tabla 16 de la ficha. Identifica el impuesto, no una tarifa. */
export const IVA_TAX_CODE = '2';

export interface CodeName {
  code: string;
  name: string;
}

/** `idNumberPattern` es una expresión regular que la identificación debe cumplir completa. */
export interface IdentificationType {
  code: string;
  name: string;
  idNumberPattern: string;
  finalConsumer: boolean;
}

/** Fechas YYYY-MM-DD, como LocalDate. */
export interface PaymentMethod {
  code: string;
  name: string;
  validFrom: string;
  validTo: string | null;
}

export interface TaxRate {
  taxCode: string;
  rateCode: string;
  description: string;
  rate: Decimal;
}

type Db = Kysely<DB> | Transaction<DB>;

/** La expresión debe cubrir el texto entero. */
export function matchesWhole(pattern: string, value: string): boolean {
  return new RegExp(`^(?:${pattern})$`, 'u').test(value);
}

/**
 * Si la identificación tiene el formato de su tipo. La reservada para consumidor final solo vale con ese tipo: si no,
 * el monto máximo de consumidor final se evitaría registrando esos mismos dígitos como RUC.
 */
export function identificationFits(types: IdentificationType[], type: IdentificationType, idNumber: string): boolean {
  const borrowsFinalConsumerNumber =
    !type.finalConsumer && types.some((other) => other.finalConsumer && matchesWhole(other.idNumberPattern, idNumber));
  return matchesWhole(type.idNumberPattern, idNumber) && !borrowsFinalConsumerNumber;
}

/** numeric de PostgreSQL llega como texto; se lee sin perder dígitos. */
function decimal(value: string): Decimal {
  return parseDecimal(value, 1_000, 1_000);
}

/**
 * Catálogos tributarios del SRI. Son datos de la base, sembrados desde la ficha técnica: el código
 * de negocio pregunta aquí y nunca compara contra códigos o porcentajes escritos a mano.
 */
export class CatalogRepository {
  identificationTypes(db: Db): Promise<CodeName[]> {
    return db.selectFrom('identification_types').select(['code', 'name']).orderBy('code').execute();
  }

  async identificationType(db: Db, code: string): Promise<IdentificationType | null> {
    const row = await db
      .selectFrom('identification_types')
      .select(['code', 'name', 'id_number_pattern', 'final_consumer'])
      .where('code', '=', code)
      .executeTakeFirst();
    return row === undefined
      ? null
      : {
          code: row.code,
          name: row.name,
          idNumberPattern: row.id_number_pattern,
          finalConsumer: row.final_consumer,
        };
  }

  /** Todos los tipos con su formato, para validar identificaciones con identificationFits. */
  async identificationRules(db: Db): Promise<IdentificationType[]> {
    const rows = await db
      .selectFrom('identification_types')
      .select(['code', 'name', 'id_number_pattern', 'final_consumer'])
      .orderBy('code')
      .execute();
    return rows.map((row) => ({
      code: row.code,
      name: row.name,
      idNumberPattern: row.id_number_pattern,
      finalConsumer: row.final_consumer,
    }));
  }

  async paymentMethods(db: Db): Promise<PaymentMethod[]> {
    const rows = await db
      .selectFrom('payment_methods')
      .select(['code', 'name', 'valid_from', 'valid_to'])
      .orderBy('code')
      .execute();
    return rows.map((row) => ({
      code: row.code,
      name: row.name,
      validFrom: row.valid_from,
      validTo: row.valid_to,
    }));
  }

  async paymentMethodValidOn(db: Db, code: string, date: string): Promise<boolean> {
    // Un LocalDate del año 0 o anterior (un día de época muy negativo) es anterior a toda vigencia, y
    // PostgreSQL no lo leería: se responde sin preguntar.
    if (date.startsWith('-') || date.startsWith('0000-')) return false;
    const row = await db
      .selectFrom('payment_methods')
      .select(sql<string>`count(*)`.as('n'))
      .where('code', '=', code)
      .where('valid_from', '<=', date)
      .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', date)]))
      .executeTakeFirstOrThrow();
    return Number(row.n) > 0;
  }

  async taxRates(db: Db): Promise<TaxRate[]> {
    const rows = await db
      .selectFrom('tax_rates')
      .select(['tax_code', 'rate_code', 'description', 'rate'])
      .orderBy('tax_code')
      .orderBy(sql`CAST(rate_code AS integer)`)
      .execute();
    return rows.map((row) => ({
      taxCode: row.tax_code,
      rateCode: row.rate_code,
      description: row.description,
      rate: decimal(String(row.rate)),
    }));
  }

  /** Porcentaje de la tarifa con la escala 2 de la columna (15.00), como el BigDecimal de JDBC. */
  async ivaRate(db: Db, rateCode: string): Promise<BigDecimal | null> {
    const row = await db
      .selectFrom('tax_rates')
      .select('rate')
      .where('tax_code', '=', IVA_TAX_CODE)
      .where('rate_code', '=', rateCode)
      .executeTakeFirst();
    return row === undefined ? null : BigDecimal.of(String(row.rate));
  }
}
