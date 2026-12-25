import { createHash, randomUUID } from 'node:crypto';
import { type Kysely, sql, type Transaction } from 'kysely';
import { ApiException } from '../common/api-exception.js';
import { type PageResponse, pageRequest } from '../common/pagination.js';
import { strip } from '../common/text.js';
import type { AuditLog } from '../compliance/audit-log.js';
import type { DB } from '../database/schema.js';
import { isUniqueViolation } from '../database/unique-violation.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';
import { customerTemplate, type ImportKind, productTemplate } from './catalog-import-columns.js';
import { type Existing, type ImportPlan, planCustomers, planProducts } from './catalog-import-plan.js';
import { type ParsedFile, parseCustomers, parseProducts, type RowError } from './catalog-import-rows.js';
import { type CatalogRepository, IVA_TAX_CODE, type TaxRate } from './catalog.repository.js';
import type { CustomerInput } from './customer.service.js';
import type { ProductInput } from './product.service.js';

/** Lo que haría una carga. Con errores no hay `review` ni nada que hacer. */
export interface CatalogImportPreview {
  rowCount: number;
  created: number;
  updated: number;
  unchanged: number;
  errorCount: number;
  /** Los primeros MAX_ERRORS. */
  errors: RowError[];
  review: string | null;
}

/** Una carga del historial. `createdBy` es el correo de quien la hizo. */
export interface CatalogImport {
  id: string;
  kind: ImportKind;
  fileName: string;
  createdBy: string | null;
  createdAt: Date;
  rowCount: number;
  created: number;
  updated: number;
  unchanged: number;
}

type Db = Kysely<DB> | Transaction<DB>;
type Counts = Pick<CatalogImport, 'created' | 'updated' | 'unchanged'>;

/** Un archivo ya leído: sus errores y, sin ellos, cómo planear y aplicar la carga. */
interface ParsedImport {
  rowCount: number;
  errors: RowError[];
  /** `lock` bloquea los registros existentes hasta el final de la transacción. */
  plan: (db: Db, lock: boolean) => Promise<Planned>;
}

interface Planned extends Counts {
  review: string;
  apply: (trx: Transaction<DB>, importId: string) => Promise<void>;
}

const MAX_ERRORS = 100;

const stale = () =>
  new ApiException(409, 'CATALOG_IMPORT_STALE', 'Los datos cambiaron desde la revisión. Revise el archivo de nuevo');

/**
 * Carga masiva de clientes y productos. Entre la revisión y la confirmación no se guarda nada: el archivo vuelve a
 * llegar y la huella `review` comprueba que se hará justo lo que se revisó. Altas, cambios, auditoría e historial van
 * en una transacción: o entra todo el archivo o no entra nada.
 */
export class CatalogImportService {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly catalogs: CatalogRepository,
    private readonly audit: AuditLog,
  ) {}

  async template(kind: ImportKind): Promise<Buffer> {
    return kind === 'CUSTOMERS'
      ? customerTemplate(await this.catalogs.identificationTypes(this.db))
      : productTemplate(await this.ivaRates());
  }

  async preview(access: TenantAccess, kind: ImportKind, file: Buffer): Promise<CatalogImportPreview> {
    requireImport(access, kind);
    const { rowCount, errors, plan } = await this.parse(access, kind, file);
    if (errors.length > 0) {
      return {
        rowCount,
        created: 0,
        updated: 0,
        unchanged: 0,
        errorCount: errors.length,
        errors: errors.slice(0, MAX_ERRORS),
        review: null,
      };
    }
    const { created, updated, unchanged, review } = await plan(this.db, false);
    return { rowCount, created, updated, unchanged, errorCount: 0, errors: [], review };
  }

  async confirm(
    access: TenantAccess,
    kind: ImportKind,
    fileName: string,
    file: Buffer,
    review: string,
  ): Promise<CatalogImport> {
    requireImport(access, kind);
    const { rowCount, errors, plan } = await this.parse(access, kind, file);
    if (errors.length > 0) {
      throw new ApiException(
        422,
        'CATALOG_IMPORT_HAS_ERRORS',
        'El archivo tiene filas con errores: corríjalas y revíselo de nuevo',
      );
    }
    try {
      return await this.db.transaction().execute(async (trx) => {
        const planned = await plan(trx, true);
        if (planned.review !== review) throw stale();
        if (planned.created + planned.updated === 0) {
          throw new ApiException(422, 'CATALOG_IMPORT_NO_CHANGES', 'Todo lo del archivo ya está registrado igual');
        }
        const id = randomUUID();
        await planned.apply(trx, id);
        await trx
          .insertInto('catalog_imports')
          .values({
            id,
            tenant_id: access.tenantId,
            kind,
            file_name: strip(fileName),
            file_sha256: sha256Hex(file),
            row_count: rowCount,
            created_count: planned.created,
            updated_count: planned.updated,
            unchanged_count: planned.unchanged,
            created_by: access.userId,
          })
          .execute();
        return importView(await this.imports(trx, access).where('i.id', '=', id).executeTakeFirstOrThrow());
      });
    } catch (error) {
      // Otra petición registró lo mismo mientras tanto.
      if (isUniqueViolation(error, 'customers_identification_key') || isUniqueViolation(error, 'products_sku_key')) {
        throw stale();
      }
      throw error;
    }
  }

  /** Las cargas de la empresa, de la más reciente a la más antigua. */
  async history(access: TenantAccess, page: number, size: number): Promise<PageResponse<CatalogImport>> {
    const request = pageRequest(page, size);
    const [rows, all] = await Promise.all([
      this.imports(this.db, access)
        .orderBy('i.created_at', 'desc')
        .orderBy('i.id')
        .limit(request.size)
        .offset(request.offset)
        .execute(),
      this.db
        .selectFrom('catalog_imports')
        .select(sql<string>`count(*)`.as('n'))
        .where('tenant_id', '=', access.tenantId)
        .executeTakeFirstOrThrow(),
    ]);
    return { items: rows.map(importView), page: request.page, size: request.size, total: Number(all.n) };
  }

  private imports(db: Db, access: TenantAccess) {
    return db
      .selectFrom('catalog_imports as i')
      .innerJoin('users as u', 'u.id', 'i.created_by')
      .select([
        'i.id',
        'i.kind',
        'i.file_name',
        'u.email',
        'i.created_at',
        'i.row_count',
        'i.created_count',
        'i.updated_count',
        'i.unchanged_count',
      ])
      .where('i.tenant_id', '=', access.tenantId);
  }

  private async ivaRates(): Promise<TaxRate[]> {
    return (await this.catalogs.taxRates(this.db)).filter((rate) => rate.taxCode === IVA_TAX_CODE);
  }

  private async parse(access: TenantAccess, kind: ImportKind, file: Buffer): Promise<ParsedImport> {
    const sha256 = sha256Hex(file);
    if (kind === 'CUSTOMERS') {
      const parsed = parseCustomers(file, await this.catalogs.identificationRules(this.db));
      return prepared(parsed, async (db, lock) => {
        const existing = await existingCustomers(db, access.tenantId, parsed, lock);
        const plan = planCustomers(access.tenantId, sha256, parsed.rows, existing);
        return planned(plan, (trx, importId) => this.saveCustomers(trx, access, plan, importId));
      });
    }
    const parsed = parseProducts(file, await this.ivaRates());
    return prepared(parsed, async (db, lock) => {
      const existing = await existingProducts(db, access.tenantId, parsed, lock);
      const plan = planProducts(access.tenantId, sha256, parsed.rows, existing);
      return planned(plan, (trx, importId) => this.saveProducts(trx, access, plan, importId));
    });
  }

  private async saveCustomers(
    trx: Transaction<DB>,
    access: TenantAccess,
    { creates, updates }: ImportPlan<CustomerInput>,
    importId: string,
  ): Promise<void> {
    const events = (rows: Array<{ id: string; id_type: string }>) =>
      rows.map((row) => ({ entityId: row.id, metadata: { idType: row.id_type, importId } }));
    if (creates.length > 0) {
      const rows = await trx
        .insertInto('customers')
        .values(
          inKeyOrder(creates, (input) => `${input.idType} ${input.idNumber}`).map((input) => ({
            tenant_id: access.tenantId,
            id_type: input.idType,
            id_number: input.idNumber,
            name: input.name,
            email: input.email ?? null,
            address: input.address ?? null,
            phone: input.phone ?? null,
          })),
        )
        .returning(['id', 'id_type'])
        .execute();
      await this.audit.recordManyFor(trx, access, 'CUSTOMER_CREATED', 'CUSTOMER', events(rows));
    }
    if (updates.length > 0) {
      const { rows } = await sql<{ id: string; id_type: string }>`
        UPDATE customers AS c
           SET name = v.name, email = v.email, address = v.address, phone = v.phone, version = c.version + 1
          FROM unnest(
                 CAST(${updates.map((u) => u.id)} AS uuid[]),
                 CAST(${updates.map((u) => u.version)} AS bigint[]),
                 CAST(${updates.map((u) => u.input.name)} AS text[]),
                 CAST(${updates.map((u) => u.input.email ?? null)} AS text[]),
                 CAST(${updates.map((u) => u.input.address ?? null)} AS text[]),
                 CAST(${updates.map((u) => u.input.phone ?? null)} AS text[])
               ) AS v(id, version, name, email, address, phone)
         WHERE c.id = v.id AND c.version = v.version AND c.tenant_id = ${access.tenantId} AND c.deleted_at IS NULL
        RETURNING c.id, c.id_type`.execute(trx);
      if (rows.length !== updates.length) throw stale();
      await this.audit.recordManyFor(trx, access, 'CUSTOMER_UPDATED', 'CUSTOMER', events(rows));
    }
  }

  private async saveProducts(
    trx: Transaction<DB>,
    access: TenantAccess,
    { creates, updates }: ImportPlan<ProductInput>,
    importId: string,
  ): Promise<void> {
    const events = (rows: Array<{ id: string; sku: string }>) =>
      rows.map((row) => ({ entityId: row.id, metadata: { sku: row.sku, importId } }));
    if (creates.length > 0) {
      const rows = await trx
        .insertInto('products')
        .values(
          inKeyOrder(creates, (input) => input.sku).map((input) => ({
            tenant_id: access.tenantId,
            sku: input.sku,
            name: input.name,
            // numeric(18,6): va el texto exacto, sin pasar por number.
            unit_price: input.unitPrice,
            iva_rate_code: input.ivaRateCode,
          })),
        )
        .returning(['id', 'sku'])
        .execute();
      await this.audit.recordManyFor(trx, access, 'PRODUCT_CREATED', 'PRODUCT', events(rows));
    }
    if (updates.length > 0) {
      const { rows } = await sql<{ id: string; sku: string }>`
        UPDATE products AS p
           SET name = v.name, unit_price = v.unit_price, iva_rate_code = v.iva_rate_code, version = p.version + 1
          FROM unnest(
                 CAST(${updates.map((u) => u.id)} AS uuid[]),
                 CAST(${updates.map((u) => u.version)} AS bigint[]),
                 CAST(${updates.map((u) => u.input.name)} AS text[]),
                 CAST(${updates.map((u) => u.input.unitPrice)} AS numeric[]),
                 CAST(${updates.map((u) => u.input.ivaRateCode)} AS text[])
               ) AS v(id, version, name, unit_price, iva_rate_code)
         WHERE p.id = v.id AND p.version = v.version AND p.tenant_id = ${access.tenantId} AND p.deleted_at IS NULL
        RETURNING p.id, p.sku`.execute(trx);
      if (rows.length !== updates.length) throw stale();
      await this.audit.recordManyFor(trx, access, 'PRODUCT_UPDATED', 'PRODUCT', events(rows));
    }
  }
}

/** Carga cada tipo quien ya lo puede registrar uno por uno. */
function requireImport(access: TenantAccess, kind: ImportKind): void {
  if (kind === 'CUSTOMERS') access.requireBilling();
  else access.requireProductCreation();
}

const sha256Hex = (content: Buffer) => createHash('sha256').update(content).digest('hex');

/** Dos cargas a la vez insertan en el mismo orden: una espera a la otra en vez de bloquearse entre sí. */
function inKeyOrder<T>(inputs: T[], key: (input: T) => string): T[] {
  return inputs
    .map((input) => ({ input, key: key(input) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ input }) => input);
}

function prepared<T>({ rowCount, errors }: ParsedFile<T>, plan: ParsedImport['plan']): ParsedImport {
  return { rowCount, errors, plan };
}

function planned<T>({ creates, updates, unchanged, review }: ImportPlan<T>, apply: Planned['apply']): Planned {
  return { created: creates.length, updated: updates.length, unchanged, review, apply };
}

/** Los clientes activos de la empresa con alguna de esas identificaciones, sea cual sea su tipo. */
async function existingCustomers(
  db: Db,
  tenantId: string,
  { rows }: ParsedFile<CustomerInput>,
  lock: boolean,
): Promise<Existing<CustomerInput>[]> {
  const found = await db
    .selectFrom('customers')
    .select(['id', 'version', 'id_type', 'id_number', 'name', 'email', 'address', 'phone'])
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .where('id_number', 'in', rows.map((row) => row.input.idNumber))
    .orderBy('id')
    .$if(lock, (query) => query.forUpdate())
    .execute();
  return found.map((row) => ({
    id: row.id,
    version: row.version,
    input: {
      idType: row.id_type,
      idNumber: row.id_number,
      name: row.name,
      email: row.email,
      address: row.address,
      phone: row.phone,
    },
  }));
}

async function existingProducts(
  db: Db,
  tenantId: string,
  { rows }: ParsedFile<ProductInput>,
  lock: boolean,
): Promise<Existing<ProductInput>[]> {
  const found = await db
    .selectFrom('products')
    .select(['id', 'version', 'sku', 'name', 'unit_price', 'iva_rate_code'])
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .where('sku', 'in', rows.map((row) => row.input.sku))
    .orderBy('id')
    .$if(lock, (query) => query.forUpdate())
    .execute();
  return found.map((row) => ({
    id: row.id,
    version: row.version,
    input: { sku: row.sku, name: row.name, unitPrice: row.unit_price, ivaRateCode: row.iva_rate_code },
  }));
}

function importView(row: {
  id: string;
  kind: string;
  file_name: string;
  email: string | null;
  created_at: Date;
  row_count: number;
  created_count: number;
  updated_count: number;
  unchanged_count: number;
}): CatalogImport {
  return {
    id: row.id,
    kind: row.kind as ImportKind,
    fileName: row.file_name,
    createdBy: row.email,
    createdAt: row.created_at,
    rowCount: row.row_count,
    created: row.created_count,
    updated: row.updated_count,
    unchanged: row.unchanged_count,
  };
}
