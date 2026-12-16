import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checksumOf, MIGRATIONS_DIR, readMigrations } from '../../../src/database/migrator.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'migraciones-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = (name: string, sql = 'SELECT 1;') => writeFile(path.join(dir, name), sql);

describe('readMigrations', () => {
  it('ordena por número de versión, no por nombre', async () => {
    await write('V10__decima.sql');
    await write('V2__segunda.sql');
    await write('V1__primera_tabla.sql');

    const migrations = await readMigrations(dir);

    expect(migrations.map((m) => [m.version, m.description])).toEqual([
      [1, 'primera tabla'],
      [2, 'segunda'],
      [10, 'decima'],
    ]);
  });

  it('ignora lo que no es un .sql', async () => {
    await write('V1__primera.sql');
    await write('LEEME.md', '# notas');

    expect((await readMigrations(dir)).map((m) => m.version)).toEqual([1]);
  });

  it.each(['V1_primera.sql', 'v1__primera.sql', 'V__primera.sql', 'V1.1__primera.sql', 'primera.sql'])(
    'rechaza el nombre %s',
    async (name) => {
      await write(name);
      await expect(readMigrations(dir)).rejects.toThrow(name);
    },
  );

  it('rechaza dos migraciones con la misma versión', async () => {
    await write('V3__una.sql');
    await write('V03__otra.sql');

    await expect(readMigrations(dir)).rejects.toThrow(/versión 3/);
  });

  it('las migraciones del proyecto se leen todas, de la 1 a la última sin huecos', async () => {
    const versions = (await readMigrations(MIGRATIONS_DIR)).map((m) => m.version);

    expect(versions).toEqual(Array.from({ length: versions.length }, (_, i) => i + 1));
  });
});

describe('checksumOf', () => {
  it('no depende de los saltos de línea ni del BOM', () => {
    const lf = 'CREATE TABLE t (id int);\nSELECT 1;\n';

    expect(checksumOf(lf)).toMatch(/^[0-9a-f]{64}$/);
    expect(checksumOf(lf.replaceAll('\n', '\r\n'))).toBe(checksumOf(lf));
    expect(checksumOf(`﻿${lf}`)).toBe(checksumOf(lf));
  });

  it('cambia con cualquier otro cambio del contenido', () => {
    expect(checksumOf('SELECT 1;\n')).not.toBe(checksumOf('SELECT 2;\n'));
    expect(checksumOf('SELECT 1;\n')).not.toBe(checksumOf('SELECT 1; \n'));
  });
});
