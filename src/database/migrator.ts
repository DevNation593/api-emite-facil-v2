import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseDatabaseUrl } from '../config/connection-urls.js';
import { sslOption } from './database.module.js';

/*
 * Aplica las migraciones de db/migration (V<n>__<descripción>.sql) en orden, cada una en su transacción, y guarda
 * en schema_migrations la versión y la huella de cada una. Una migración aplicada que cambia, o cuyo archivo falta,
 * detiene todo: una migración publicada no se edita, se añade otra. La primera vez sobre una base que migró Flyway
 * importa lo que Flyway aplicó sin volver a ejecutarlo. Los mensajes nunca repiten la URL ni la contraseña.
 */

/** Las migraciones del proyecto, tanto desde src/ (pruebas) como desde dist/ (npm run migrate). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../db/migration', import.meta.url));

const NAME = /^V(\d+)__(.+)\.sql$/;
/** Espacio del bloqueo consultivo ('MIGR'), distinto del de los webhooks y del de los objetos del bucket. */
const LOCK_SPACE = 0x4d494752;

export interface Migration {
  version: number;
  description: string;
  file: string;
  sql: string;
  checksum: string;
}

export type MigrationCommand = 'migrate' | 'validate' | 'info';

export interface MigrationOptions {
  databaseUrl: string;
  migrationsDir?: string;
  command?: MigrationCommand;
  /** Mandan sobre las credenciales de la URL (MIGRATE_DB_USER y MIGRATE_DB_PASSWORD). */
  user?: string;
  password?: string;
  log?: (line: string) => void;
}

/**
 * Con `migrate`, `applied` son las versiones aplicadas en esta ejecución; con `validate` e `info`, las que ya
 * estaban aplicadas. `pending`, las que quedan por aplicar.
 */
export interface MigrationResult {
  applied: number[];
  pending: number[];
}

/** Un fallo que se puede mostrar tal cual: no lleva la URL ni la contraseña. */
export class MigrationError extends Error {}

/** SHA-256 del contenido sin BOM y con saltos de línea \n: la misma huella en cualquier sistema. */
export function checksumOf(sql: string): string {
  const normalized = sql.replace(/^﻿/, '').replaceAll('\r\n', '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Las migraciones del directorio, ordenadas por versión. */
export async function readMigrations(dir: string): Promise<Migration[]> {
  const migrations: Migration[] = [];
  for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql'))) {
    const match = NAME.exec(file);
    if (match === null) {
      throw new MigrationError(`${file} no se llama V<número>__<descripción>.sql`);
    }
    const sql = await readFile(path.join(dir, file), 'utf8');
    migrations.push({
      version: Number(match[1]),
      description: match[2]!.replaceAll('_', ' '),
      file,
      sql,
      checksum: checksumOf(sql),
    });
  }
  migrations.sort((a, b) => a.version - b.version);
  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new MigrationError(
        `Hay dos migraciones con la versión ${migrations[i]!.version}: ${migrations[i - 1]!.file} y ${migrations[i]!.file}`,
      );
    }
  }
  return migrations;
}

interface AppliedRow {
  version: number;
  checksum: string;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const codeOf = (error: unknown) =>
  typeof (error as { code?: unknown })?.code === 'string'
    ? (error as { code: string }).code
    : error instanceof Error
      ? error.name
      : 'desconocido';

export async function runMigrations(options: MigrationOptions): Promise<MigrationResult> {
  const command = options.command ?? 'migrate';
  const log = options.log ?? (() => undefined);
  if (options.databaseUrl.trim() === '') throw new MigrationError('DATABASE_URL no está definida');
  let connection;
  try {
    connection = parseDatabaseUrl(options.databaseUrl);
  } catch (error) {
    // parseDatabaseUrl nombra la variable y nunca repite la URL.
    throw new MigrationError((error as Error).message);
  }
  const dir = options.migrationsDir ?? MIGRATIONS_DIR;
  const migrations = await readMigrations(dir);

  const client = new pg.Client({
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: options.user ?? connection.user,
    password: options.password ?? connection.password,
    ssl: sslOption(connection.params['sslmode']),
    application_name: 'einvoice-migrator',
  });
  // Un error de una conexión ya rota llega aquí en vez de tumbar el proceso; la consulta en curso falla con él.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (error) {
    // Solo el código: el mensaje de pg puede citar el servidor.
    throw new MigrationError(`No se pudo conectar con la base de datos (${codeOf(error)})`);
  }
  try {
    if (command === 'migrate') {
      await client.query('SELECT pg_advisory_lock($1, hashtext($2))', [LOCK_SPACE, connection.schema ?? '']);
    }
    if (connection.schema !== null) {
      const exists = await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [connection.schema]);
      if (exists.rowCount === 0 && command === 'migrate') {
        await client.query(`CREATE SCHEMA ${quote(connection.schema)}`);
      }
      await client.query(`SET search_path TO ${quote(connection.schema)}`);
    }

    const applied = await history(client, migrations, dir, command === 'migrate', log);
    const problems = check(applied, migrations, dir);
    const appliedVersions = new Set(applied.map((row) => row.version));
    const pending = migrations.filter((m) => !appliedVersions.has(m.version));

    if (command === 'info') {
      for (const row of applied) log(`V${row.version} aplicada`);
      for (const m of pending) log(`${m.file} pendiente`);
      for (const problem of problems) log(problem);
      return { applied: [...appliedVersions], pending: pending.map((m) => m.version) };
    }
    if (problems.length > 0) throw new MigrationError(problems.join('\n'));
    if (command === 'validate') {
      if (pending.length > 0) {
        throw new MigrationError(`Hay migraciones pendientes: ${pending.map((m) => m.file).join(', ')}`);
      }
      log(`Las ${applied.length} migraciones aplicadas coinciden con db/migration`);
      return { applied: [...appliedVersions], pending: [] };
    }

    if (pending.length === 0) log('No hay migraciones pendientes');
    const done: number[] = [];
    for (const migration of pending) {
      const started = Date.now();
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO schema_migrations (version, description, checksum, execution_ms) VALUES ($1, $2, $3, $4)`,
          [migration.version, migration.description, migration.checksum, Date.now() - started],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new MigrationError(`La migración ${migration.file} falló: ${(error as Error).message}`);
      }
      done.push(migration.version);
      log(`Aplicada ${migration.file} (${Date.now() - started} ms)`);
    }
    return { applied: done, pending: [] };
  } finally {
    // Al cerrar la sesión se suelta el bloqueo.
    await client.end().catch(() => undefined);
  }
}

/**
 * Lo aplicado según schema_migrations. Si no existe y la base la migró Flyway, lo que Flyway aplicó (con la huella
 * del archivo actual: se confía en él una vez). Con `write`, crea la tabla e importa ese historial en una
 * transacción: si el de Flyway tiene un fallo, no queda nada a medias.
 */
async function history(
  client: pg.Client,
  migrations: Migration[],
  dir: string,
  write: boolean,
  log: (line: string) => void,
): Promise<AppliedRow[]> {
  const regclass = async (name: string) =>
    (await client.query<{ oid: string | null }>('SELECT to_regclass($1) AS oid', [name])).rows[0]!.oid !== null;
  const ours = await regclass('schema_migrations');
  if (ours) {
    return (await client.query<AppliedRow>('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
  }

  let imported: AppliedRow[] = [];
  let importedRows: Array<{ version: number; description: string; installed_on: Date; execution_time: number }> = [];
  if (await regclass('flyway_schema_history')) {
    const rows = (
      await client.query<{
        version: string;
        description: string;
        installed_on: Date;
        execution_time: number;
        success: boolean;
      }>(
        `SELECT version, description, installed_on, execution_time, success FROM flyway_schema_history
          WHERE version IS NOT NULL ORDER BY installed_rank`,
      )
    ).rows;
    const failed = rows.find((row) => !row.success);
    if (failed !== undefined) {
      throw new MigrationError(
        `El historial de Flyway tiene la migración V${failed.version} que falló: repárala antes de seguir`,
      );
    }
    const byVersion = new Map(migrations.map((m) => [m.version, m]));
    importedRows = rows.map((row) => ({ ...row, version: Number(row.version) }));
    imported = importedRows.map((row) => {
      const local = byVersion.get(row.version);
      if (local === undefined) {
        throw new MigrationError(
          `La versión ${row.version}, aplicada por Flyway, no está en ${path.basename(dir)}: no se puede importar`,
        );
      }
      return { version: row.version, checksum: local.checksum };
    });
  }
  if (!write) return imported;

  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE schema_migrations (
      version integer PRIMARY KEY,
      description text NOT NULL,
      checksum char(64) NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      execution_ms integer NOT NULL
    )`);
    for (const [i, row] of importedRows.entries()) {
      await client.query(
        `INSERT INTO schema_migrations (version, description, checksum, applied_at, execution_ms)
         VALUES ($1, $2, $3, $4, $5)`,
        [row.version, row.description, imported[i]!.checksum, row.installed_on, row.execution_time],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  if (imported.length > 0) log(`Importadas ${imported.length} migraciones que había aplicado Flyway`);
  return imported;
}

/** Lo aplicado que ya no corresponde a db/migration, y lo pendiente que llegaría fuera de orden. */
function check(applied: AppliedRow[], migrations: Migration[], dir: string): string[] {
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  const problems: string[] = [];
  for (const row of applied) {
    const local = byVersion.get(row.version);
    if (local === undefined) {
      problems.push(`La versión ${row.version} está aplicada pero su archivo no está en ${path.basename(dir)}`);
    } else if (local.checksum !== row.checksum.trim()) {
      problems.push(
        `La migración ${local.file} cambió después de aplicarse: una migración aplicada no se edita, se añade otra`,
      );
    }
  }
  const appliedVersions = new Set(applied.map((row) => row.version));
  const last = Math.max(0, ...appliedVersions);
  for (const m of migrations) {
    if (!appliedVersions.has(m.version) && m.version < last) {
      problems.push(
        `La migración ${m.file} es anterior a la última aplicada (V${last}) y no se aplicó: dale una versión posterior`,
      );
    }
  }
  return problems;
}
