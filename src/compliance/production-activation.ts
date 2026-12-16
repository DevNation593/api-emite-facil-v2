import { type Kysely, sql, type Transaction } from 'kysely';
import { ApiException, type FieldError } from '../common/api-exception.js';
import { isoInstant } from '../common/java-time.js';
import type { DB } from '../database/schema.js';
import { isEnabled, type SriConfig } from '../sri/sri-config.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';
import type { AuditLog } from './audit-log.js';

/*
 * Paso de un emisor a producción, como compliance/ProductionActivation.java. Solo ocurre con evidencia que el sistema
 * puede comprobar por sí mismo (certificado vigente y un comprobante que el SRI autorizó en pruebas) y con la
 * declaración de su propietario de que el SRI habilitó ese RUC para producción.
 */

export const CERTIFICATE = 'CERTIFICATE';
export const TEST_AUTHORIZATION = 'TEST_AUTHORIZATION';

/**
 * Qué tiene y qué le falta al emisor. `transmissionOpen` dice si la plataforma transmite hoy a producción: es decisión
 * del proveedor, no un requisito del emisor. El orden de las propiedades es el del `record` de Java.
 */
export interface Readiness {
  certificateValidUntil: string | null;
  authorizedTestDocuments: number;
  transmissionOpen: boolean;
  activatedAt: string | null;
  missing: string[];
}

type Db = Kysely<DB> | Transaction<DB>;

const utc = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`);

export class ProductionActivation {
  constructor(
    private readonly db: Kysely<DB>,
    private readonly sri: SriConfig,
    private readonly audit: AuditLog,
  ) {}

  readiness(access: TenantAccess, taxpayerId: string): Promise<Readiness> {
    return this.evaluate(this.db, access.tenantId, taxpayerId, false);
  }

  activate(access: TenantAccess, taxpayerId: string, sriProductionAuthorized: boolean): Promise<Readiness> {
    access.requireOwner();
    return this.db.transaction().execute(async (trx) => {
      // Bloquea al emisor: dos activaciones a la vez dejan un solo evento.
      const current = await this.evaluate(trx, access.tenantId, taxpayerId, true);
      if (current.activatedAt !== null) return current;
      const unmet: FieldError[] = [];
      if (current.missing.includes(CERTIFICATE)) {
        unmet.push({ field: 'certificate', message: 'El emisor no tiene un certificado de firma vigente' });
      }
      if (current.missing.includes(TEST_AUTHORIZATION)) {
        unmet.push({
          field: 'testAuthorization',
          message: 'El SRI aún no ha autorizado ningún comprobante de este emisor en el ambiente de pruebas',
        });
      }
      if (!sriProductionAuthorized) {
        unmet.push({
          field: 'sriProductionAuthorized',
          message: 'Debe declarar que el SRI habilitó este RUC para emitir en producción',
        });
      }
      if (unmet.length > 0) {
        throw new ApiException(
          422,
          'PRODUCTION_REQUIREMENTS_NOT_MET',
          'El emisor todavía no cumple los requisitos para pasar a producción',
          unmet,
        );
      }
      await sql`
        UPDATE taxpayers SET production_enabled_at = now(), production_enabled_by = ${access.userId},
               default_environment = '2'
         WHERE id = ${taxpayerId} AND tenant_id = ${access.tenantId}`.execute(trx);
      await this.audit.recordFor(trx, access, 'TAXPAYER_PRODUCTION_ENABLED', 'TAXPAYER', taxpayerId, {
        certificateValidUntil: current.certificateValidUntil,
        authorizedTestDocuments: current.authorizedTestDocuments,
      });
      return this.evaluate(trx, access.tenantId, taxpayerId, false);
    });
  }

  private async evaluate(db: Db, tenantId: string, taxpayerId: string, lock: boolean): Promise<Readiness> {
    // Un emisor de otra empresa se trata igual que uno inexistente.
    const taxpayer = (
      await sql<{ production_enabled_at: string | null }>`
        SELECT ${utc('production_enabled_at')} AS production_enabled_at FROM taxpayers
         WHERE id = ${taxpayerId} AND tenant_id = ${tenantId}${lock ? sql` FOR UPDATE` : sql``}`.execute(db)
    ).rows[0];
    if (taxpayer === undefined) throw ApiException.notFound();
    const certificate = (
      await sql<{ valid_to: string }>`
        SELECT ${utc('valid_to')} AS valid_to FROM certificates
         WHERE tenant_id = ${tenantId} AND taxpayer_id = ${taxpayerId} AND status = 'ACTIVE'
           AND valid_from <= now() AND valid_to > now()`.execute(db)
    ).rows[0];
    const authorized = Number(
      (
        await sql<{ n: string }>`
          SELECT count(*) AS n FROM fiscal_documents
           WHERE tenant_id = ${tenantId} AND taxpayer_id = ${taxpayerId} AND environment = '1'
             AND state = 'AUTHORIZED'`.execute(db)
      ).rows[0]?.n ?? 0,
    );
    const missing: string[] = [];
    if (certificate === undefined) missing.push(CERTIFICATE);
    if (authorized === 0) missing.push(TEST_AUTHORIZATION);
    return {
      certificateValidUntil: certificate === undefined ? null : isoInstant(certificate.valid_to),
      authorizedTestDocuments: authorized,
      transmissionOpen: isEnabled(this.sri, 'PRODUCTION'),
      activatedAt: taxpayer.production_enabled_at === null ? null : isoInstant(taxpayer.production_enabled_at),
      missing,
    };
  }
}
