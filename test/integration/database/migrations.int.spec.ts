import { Test } from '@nestjs/testing';
import { Global, Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Kysely, sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { APP_CONFIG, loadConfig } from '../../../src/config/app-config.js';
import { DATABASE, DatabaseModule } from '../../../src/database/database.module.js';
import { MIGRATIONS_DIR, readMigrations, runMigrations } from '../../../src/database/migrator.js';
import type { DB } from '../../../src/database/schema.js';
import { runMigrationCli, startPostgres, type PostgresHandle } from '../../support/containers.js';
import { testEnv } from '../../support/test-env.js';

async function query<Row extends Record<string, unknown>>(url: string, text: string): Promise<Row[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<Row>(text)).rows;
  } finally {
    await client.end();
  }
}

/** Módulo de prueba que da APP_CONFIG con la DATABASE_URL del contenedor. */
function configFor(databaseUrl: string) {
  @Global()
  @Module({
    providers: [{ provide: APP_CONFIG, useValue: loadConfig({ ...testEnv, DATABASE_URL: databaseUrl }) }],
    exports: [APP_CONFIG],
  })
  class TestConfigModule {}
  return TestConfigModule;
}

let postgres: PostgresHandle;
const cleanups: Array<() => Promise<unknown>> = [];
beforeAll(async () => {
  postgres = await startPostgres();
}, 120_000);
afterAll(async () => {
  await postgres?.stop();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Una base vacía nueva en el mismo servidor; devuelve su URL. */
async function freshDatabase(): Promise<string> {
  const name = `m_${randomUUID().replaceAll('-', '')}`;
  await query(postgres.databaseUrl, `CREATE DATABASE ${name}`);
  const url = new URL(postgres.databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** Un directorio de migraciones propio de la prueba, con esos archivos. */
async function migrationsWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'migraciones-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), content);
  return dir;
}

const tables = async (url: string) =>
  (
    await query<{ table_name: string }>(
      url,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
    )
  ).map((row) => row.table_name);

const applied = async (url: string) =>
  (await query<{ version: number }>(url, 'SELECT version FROM schema_migrations ORDER BY version')).map(
    (row) => row.version,
  );

describe('migraciones del proyecto', () => {
  it('aplica todas sobre una base vacía y validate las da por buenas', async () => {
    const url = await freshDatabase();
    const all = (await readMigrations(MIGRATIONS_DIR)).map((m) => m.version);

    const run = await runMigrationCli(url, 'migrate');

    expect(run.exitCode, run.output).toBe(0);
    expect(all.length).toBeGreaterThanOrEqual(22);
    expect(await applied(url)).toEqual(all);
    expect((await runMigrationCli(url, 'validate')).exitCode).toBe(0);
    // Otra vez no hace nada.
    const again = await runMigrationCli(url, 'migrate');
    expect(again.exitCode, again.output).toBe(0);
    expect(again.output).toContain('No hay migraciones pendientes');
  });

  it('V21 deja las columnas de archivos vacías y prepara huellas y traslados', async () => {
    const url = await freshDatabase();
    expect((await runMigrationCli(url, 'migrate')).exitCode).toBe(0);
    const columns = await query<{ table_name: string; column_name: string; is_nullable: string }>(
      url,
      `SELECT table_name, column_name, is_nullable FROM information_schema.columns
        WHERE (table_name, column_name) IN (
         ('document_artifacts', 'content'), ('certificates', 'encrypted_p12'),
         ('certificates', 'encrypted_p12_sha256'), ('sri_attempts', 'response_sha256'),
         ('document_artifact_moves', 'artifact_id'), ('document_artifact_moves', 'moved_at'))
        ORDER BY table_name, column_name`,
    );
    expect(columns.map((c) => `${c.table_name}.${c.column_name}=${c.is_nullable}`)).toEqual([
      'certificates.encrypted_p12=YES',
      'certificates.encrypted_p12_sha256=YES',
      'document_artifact_moves.artifact_id=NO',
      'document_artifact_moves.moved_at=NO',
      'document_artifacts.content=YES',
      'sri_attempts.response_sha256=YES',
    ]);
  });

  it('con currentSchema crea el esquema, migra en él y la aplicación consulta allí', async () => {
    const base = await freshDatabase();
    const withSchema = `${base}?currentSchema=einvoice&sslmode=disable`;

    const run = await runMigrationCli(withSchema, 'migrate');

    expect(run.exitCode, run.output).toBe(0);
    const schemas = await query<{ table_schema: string }>(
      base,
      "SELECT table_schema FROM information_schema.tables WHERE table_name IN ('tenants', 'schema_migrations') ORDER BY 1",
    );
    expect(schemas.map((t) => t.table_schema)).toEqual(['einvoice', 'einvoice']);
    const moduleRef = await Test.createTestingModule({
      imports: [configFor(withSchema), DatabaseModule],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    cleanups.push(() => app.close());
    const db = app.get<Kysely<DB>>(DATABASE);
    expect(await db.selectFrom('tenants').select('id').execute()).toEqual([]);
  });

  it('sin credenciales en la URL usa MIGRATE_DB_USER y MIGRATE_DB_PASSWORD y no las imprime', async () => {
    const url = new URL(await freshDatabase());
    // Un usuario propio, dueño de la base, con una contraseña que no puede salir por casualidad en la salida.
    const user = `migrador_${randomUUID().slice(0, 8)}`;
    const password = `clave-${randomUUID()}`;
    await query(postgres.databaseUrl, `CREATE ROLE ${user} LOGIN PASSWORD '${password}'`);
    await query(postgres.databaseUrl, `ALTER DATABASE ${url.pathname.slice(1)} OWNER TO ${user}`);
    url.username = '';
    url.password = '';

    const run = await runMigrationCli(url.toString(), 'migrate', {
      MIGRATE_DB_USER: user,
      MIGRATE_DB_PASSWORD: password,
    });

    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).not.toContain(password);
    expect(
      (
        await query<{ owner: string }>(
          url.toString().replace('//', `//${user}:${password}@`),
          "SELECT tableowner AS owner FROM pg_tables WHERE tablename = 'tenants'",
        )
      )[0]!.owner,
    ).toBe(user);
  });

  it('con una contraseña errónea falla sin imprimir la URL ni la contraseña', async () => {
    const url = new URL(await freshDatabase());
    url.password = 'contraseña-equivocada';

    const run = await runMigrationCli(url.toString(), 'migrate');

    expect(run.exitCode).toBe(1);
    expect(run.output).not.toContain('contraseña-equivocada');
    expect(run.output).not.toContain(url.host);
  });

  it.each(['a,b', '', '%20', 'a%2Cb'])('rechaza currentSchema=%j sin migrar ni imprimir la URL', async (schema) => {
    const base = await freshDatabase();
    const url = `${base}?currentSchema=${schema}&sslmode=disable`;

    const run = await runMigrationCli(url, 'migrate');

    expect(run.exitCode).toBe(1);
    expect(run.output).toContain('currentSchema');
    expect(run.output).not.toContain(base);
    expect(await tables(base)).toEqual([]);
  });

  it('sin DATABASE_URL falla y lo dice', async () => {
    const run = await runMigrationCli('', 'migrate');

    expect(run.exitCode).toBe(1);
    expect(run.output).toContain('DATABASE_URL');
  });

  it('DatabaseModule ejecuta SELECT 1 y cierra el pool al cerrar la app', async () => {
    const url = await freshDatabase();
    expect((await runMigrationCli(url, 'migrate')).exitCode).toBe(0);
    const moduleRef = await Test.createTestingModule({
      imports: [configFor(url), DatabaseModule],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    const db = app.get<Kysely<DB>>(DATABASE);
    const { rows } = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db);
    expect(rows).toEqual([{ ok: 1 }]);
    await app.close();
    await expect(db.selectFrom('tenants').select('id').execute()).rejects.toThrow();
  });
});

describe('el migrador', () => {
  it('una migración que falla se deshace entera, no se registra y detiene las siguientes', async () => {
    const url = await freshDatabase();
    const dir = await migrationsWith({
      'V1__uno.sql': 'CREATE TABLE uno (id int);',
      'V2__falla.sql': 'CREATE TABLE dos (id int);\nSELECT 1 / 0;',
      'V3__tres.sql': 'CREATE TABLE tres (id int);',
    });

    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir })).rejects.toThrow(/V2__falla\.sql/);

    expect(await applied(url)).toEqual([1]);
    expect(await tables(url)).toEqual(['schema_migrations', 'uno']);
  });

  it('una migración aplicada que cambia, o cuyo archivo falta, detiene todo', async () => {
    const url = await freshDatabase();
    const dir = await migrationsWith({ 'V1__uno.sql': 'CREATE TABLE uno (id int);' });
    await runMigrations({ databaseUrl: url, migrationsDir: dir });
    await writeFile(path.join(dir, 'V2__dos.sql'), 'CREATE TABLE dos (id int);');

    await writeFile(path.join(dir, 'V1__uno.sql'), 'CREATE TABLE uno (id bigint);');
    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir })).rejects.toThrow(/V1.*cambió/);
    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir, command: 'validate' })).rejects.toThrow(
      /V1.*cambió/,
    );

    await unlink(path.join(dir, 'V1__uno.sql'));
    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir })).rejects.toThrow(/versión 1.*no está/);

    // La pendiente no se aplicó.
    expect(await applied(url)).toEqual([1]);
  });

  it('una migración nueva anterior a la última aplicada no se aplica fuera de orden', async () => {
    const url = await freshDatabase();
    const dir = await migrationsWith({
      'V1__uno.sql': 'CREATE TABLE uno (id int);',
      'V3__tres.sql': 'CREATE TABLE tres (id int);',
    });
    await runMigrations({ databaseUrl: url, migrationsDir: dir });
    await writeFile(path.join(dir, 'V2__dos.sql'), 'CREATE TABLE dos (id int);');

    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir })).rejects.toThrow(/V2.*anterior/);
    expect(await applied(url)).toEqual([1, 3]);
  });

  it('validate falla con migraciones pendientes; info las lista sin aplicarlas', async () => {
    const url = await freshDatabase();
    const dir = await migrationsWith({ 'V1__uno.sql': 'CREATE TABLE uno (id int);' });
    await runMigrations({ databaseUrl: url, migrationsDir: dir });
    await writeFile(path.join(dir, 'V2__dos.sql'), 'CREATE TABLE dos (id int);');

    await expect(runMigrations({ databaseUrl: url, migrationsDir: dir, command: 'validate' })).rejects.toThrow(
      /pendiente.*V2/,
    );
    const lines: string[] = [];
    const info = await runMigrations({
      databaseUrl: url,
      migrationsDir: dir,
      command: 'info',
      log: (l) => lines.push(l),
    });

    expect(info).toEqual({ applied: [1], pending: [2] });
    expect(lines.join('\n')).toMatch(/V2.*pendiente/);
    expect(await applied(url)).toEqual([1]);
  });

  it('dos migradores a la vez aplican cada versión una sola vez', async () => {
    const url = await freshDatabase();

    const runs = await Promise.all([
      runMigrations({ databaseUrl: url, migrationsDir: MIGRATIONS_DIR }),
      runMigrations({ databaseUrl: url, migrationsDir: MIGRATIONS_DIR }),
    ]);

    const all = (await readMigrations(MIGRATIONS_DIR)).map((m) => m.version);
    expect([...runs[0].applied, ...runs[1].applied].sort((a, b) => a - b)).toEqual(all);
    expect(await applied(url)).toEqual(all);
  });
});

describe('una base migrada antes con Flyway', () => {
  /** Migra hasta V20 y deja el historial como lo habría dejado Flyway, sin schema_migrations. */
  async function migratedWithFlyway(url: string, failedVersion?: number): Promise<void> {
    const dir = await mkdtemp(path.join(tmpdir(), 'flyway-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const name of await readdir(MIGRATIONS_DIR)) {
      const version = Number(/^V(\d+)__/.exec(name)?.[1]);
      if (version <= 20) await copyFile(path.join(MIGRATIONS_DIR, name), path.join(dir, name));
    }
    await runMigrations({ databaseUrl: url, migrationsDir: dir });
    await query(
      url,
      `CREATE TABLE flyway_schema_history (
         installed_rank int PRIMARY KEY, version varchar(50), description varchar(200) NOT NULL,
         type varchar(20) NOT NULL, script varchar(1000) NOT NULL, checksum int, installed_by varchar(100) NOT NULL,
         installed_on timestamp NOT NULL DEFAULT now(), execution_time int NOT NULL, success boolean NOT NULL);
       INSERT INTO flyway_schema_history
         SELECT version, version::text, description, 'SQL', 'V' || version || '__x.sql', 0, 'test',
                applied_at, execution_ms, ${failedVersion === undefined ? 'true' : `version <> ${failedVersion}`}
           FROM schema_migrations;
       DROP TABLE schema_migrations;`,
    );
  }

  it('importa lo que Flyway aplicó sin volver a ejecutarlo y aplica solo lo nuevo', async () => {
    const url = await freshDatabase();
    await migratedWithFlyway(url);

    const lines: string[] = [];
    const result = await runMigrations({ databaseUrl: url, migrationsDir: MIGRATIONS_DIR, log: (l) => lines.push(l) });

    const all = (await readMigrations(MIGRATIONS_DIR)).map((m) => m.version);
    expect(result.applied).toEqual(all.filter((v) => v > 20));
    expect(await applied(url)).toEqual(all);
    expect(lines.join('\n')).toContain('Flyway');
    // El historial de Flyway queda como estaba.
    expect((await query<{ n: string }>(url, 'SELECT count(*) AS n FROM flyway_schema_history'))[0]!.n).toBe('20');
    expect((await runMigrationCli(url, 'validate')).exitCode).toBe(0);
  });

  it('con una migración fallida en el historial de Flyway se niega a seguir', async () => {
    const url = await freshDatabase();
    await migratedWithFlyway(url, 20);

    await expect(runMigrations({ databaseUrl: url, migrationsDir: MIGRATIONS_DIR })).rejects.toThrow(
      /Flyway.*V20.*falló/,
    );
    expect(await tables(url)).not.toContain('schema_migrations');
  });
});
