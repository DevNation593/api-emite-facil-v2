import { type Kysely, sql, type Transaction } from 'kysely';
import type { DB } from '../database/schema.js';

/*
 * Ordena a quien sube un objeto con quien borra huérfanos. El que escribe bloquea la clave antes de subir y la
 * mantiene hasta confirmar la fila que la referencia; la limpieza bloquea la misma clave, vuelve a comprobar si alguna
 * fila la referencia y solo entonces borra. Así la limpieza no puede borrar un objeto que una transacción acaba de
 * volver a subir (la clave depende del contenido: un reintento sube la misma) y referenciar. Es un bloqueo consultivo
 * de PostgreSQL que se suelta al terminar la transacción; fuera de una transacción no protege nada.
 */

/** Espacio propio de bloqueos ('OBJK'), distinto del de los avisos por empresa. */
const OBJECT_LOCK_SPACE = 0x4f424a4b;

export async function lockObjectKey(trx: Kysely<DB> | Transaction<DB>, key: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(${OBJECT_LOCK_SPACE}, hashtext(${key}))`.execute(trx);
}
