import type { Transaction } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '../database/schema.js';
import type { TenantAccess } from '../tenancy/tenant-access.js';

interface AuditEvent {
  tenantId: string | null;
  actorId: string;
  apiKeyId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadata: Record<string, unknown>;
}

/**
 * Bitácora de auditoría. Se escribe dentro de la transacción del cambio que registra: si el cambio
 * no se confirma, el evento tampoco. Por eso recibe siempre la transacción y nunca abre una propia.
 */
export class AuditLog {
  /** Registra el evento de quien llama; si entró con una key, queda dicha key junto a quien la creó. */
  async recordFor(
    trx: Transaction<DB>,
    access: TenantAccess,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.insert(
      trx,
      access.tenantId,
      access.userId,
      access.apiKeyId,
      action,
      entityType,
      entityId,
      metadata,
    );
  }

  /** Como recordFor, para muchos registros a la vez y en una sola escritura. Sin entradas no hace nada. */
  async recordManyFor(
    trx: Transaction<DB>,
    access: TenantAccess,
    action: string,
    entityType: string,
    entries: ReadonlyArray<{ entityId: string; metadata: Record<string, unknown> }>,
  ): Promise<void> {
    await this.insertAll(
      trx,
      entries.map(({ entityId, metadata }) => ({
        tenantId: access.tenantId,
        actorId: access.userId,
        apiKeyId: access.apiKeyId,
        action,
        entityType,
        entityId,
        metadata,
      })),
    );
  }

  /** Registra el evento de una persona con su sesión: no lleva key. */
  async record(
    trx: Transaction<DB>,
    tenantId: string,
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.insert(trx, tenantId, actorId, null, action, entityType, entityId, metadata);
  }

  /** Registra lo que hace la administración de la plataforma sobre algo que no es de ninguna empresa. */
  async recordPlatform(
    trx: Transaction<DB>,
    actorId: string,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.insert(trx, null, actorId, null, action, entityType, entityId, metadata);
  }

  private async insert(
    trx: Transaction<DB>,
    tenantId: string | null,
    actorId: string,
    apiKeyId: string | null,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.insertAll(trx, [{ tenantId, actorId, apiKeyId, action, entityType, entityId, metadata }]);
  }

  private async insertAll(trx: Transaction<DB>, events: AuditEvent[]): Promise<void> {
    // Una Kysely suelta no es una transacción: el evento podría confirmarse sin su cambio.
    if (!trx.isTransaction) {
      throw new Error('La auditoría se escribe dentro de la transacción del cambio que registra');
    }
    if (events.length === 0) return;
    await trx
      .insertInto('audit_events')
      .values(
        events.map((event) => ({
          tenant_id: event.tenantId,
          actor_id: event.actorId,
          api_key_id: event.apiKeyId,
          action: event.action,
          entity_type: event.entityType,
          entity_id: event.entityId,
          // jsonb: se pasa el texto JSON y se convierte en la base.
          metadata: sql<string>`CAST(${JSON.stringify(event.metadata)} AS jsonb)`,
        })),
      )
      .execute();
  }
}
