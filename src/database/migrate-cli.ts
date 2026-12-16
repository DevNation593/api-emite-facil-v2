import { pathToFileURL } from 'node:url';
import { MigrationError, runMigrations, type MigrationCommand } from './migrator.js';

/*
 * npm run migrate [-- validate|info]: aplica las migraciones pendientes con DATABASE_URL (y MIGRATE_DB_USER /
 * MIGRATE_DB_PASSWORD, si existen). Lo usa también el workflow de GitHub Actions que migra al llegar a main.
 */

const COMMANDS: readonly MigrationCommand[] = ['migrate', 'validate', 'info'];

/** Devuelve el código de salida: 0 si todo fue bien, 1 si no. */
export async function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<number> {
  const command = argv[0] ?? 'migrate';
  if (!COMMANDS.includes(command as MigrationCommand)) {
    log(`Comando desconocido: ${command} (admitidos: ${COMMANDS.join(', ')})`);
    return 1;
  }
  try {
    await runMigrations({
      databaseUrl: env['DATABASE_URL'] ?? '',
      command: command as MigrationCommand,
      user: env['MIGRATE_DB_USER'] || undefined,
      password: env['MIGRATE_DB_PASSWORD'] || undefined,
      log,
    });
    return 0;
  } catch (error) {
    // Un error que no es del migrador puede venir de pg con datos del servidor: solo su código.
    log(
      error instanceof MigrationError
        ? error.message
        : `El migrador falló (${(error as { code?: string }).code ?? (error as Error).name})`,
    );
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, (line) => console.log(line));
}
