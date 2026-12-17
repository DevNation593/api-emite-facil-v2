import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { ApiException } from '../common/api-exception.js';
import { isValidEmail } from '../common/constraints.js';
import { codePointLength } from '../common/text.js';
import { type DatabaseConnection, parseDatabaseUrl } from '../config/connection-urls.js';
import { sslOption } from '../database/database.module.js';
import { normalize } from './auth.service.js';
import { Passwords } from './passwords.js';

/*
 * npm run admin:create -- correo@ejemplo.com: crea en la base de DATABASE_URL una cuenta que administra la
 * plataforma (users.platform_admin). Es la única vía: ningún endpoint concede esa marca. Una cuenta que ya existe no
 * se toca: cualquiera pudo registrar antes ese correo con una contraseña suya. La contraseña se pide sin mostrarla, o
 * se lee de la entrada estándar; nunca es un argumento, que quedaría en el historial y en la lista de procesos.
 */

const USAGE = 'Uso: npm run admin:create -- correo@ejemplo.com (la contraseña se pide después)';
const MAX_EMAIL = 254;

export interface AdminCliIo {
  log(line: string): void;
  readPassword(): Promise<string>;
}

/** Un fallo que se puede mostrar tal cual: no lleva la URL ni la contraseña. */
class AdminCliError extends Error {}

/** Devuelve el código de salida: 0 si creó la cuenta, 1 si no. */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, io: AdminCliIo): Promise<number> {
  try {
    if (argv.length !== 1) throw new AdminCliError(USAGE);
    const email = normalize(argv[0]);
    if (email === '' || codePointLength(email) > MAX_EMAIL || !isValidEmail(email)) {
      throw new AdminCliError(`El correo no es válido. ${USAGE}`);
    }
    const connection = connectionOf(env['DATABASE_URL'] ?? '');
    const passwords = new Passwords();
    const password = await io.readPassword();
    passwords.requireAcceptable('password', password, email);
    await createAdmin(connection, email, await passwords.hash(password));
    io.log(`Creada la cuenta de administrador ${email}`);
    return 0;
  } catch (error) {
    io.log(messageOf(error));
    return 1;
  }
}

function connectionOf(databaseUrl: string): DatabaseConnection {
  if (databaseUrl.trim() === '') throw new AdminCliError('DATABASE_URL no está definida');
  try {
    return parseDatabaseUrl(databaseUrl);
  } catch (error) {
    // parseDatabaseUrl nombra la variable y nunca repite la URL.
    throw new AdminCliError((error as Error).message);
  }
}

async function createAdmin(connection: DatabaseConnection, email: string, passwordHash: string): Promise<void> {
  const client = new pg.Client({
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.user,
    password: connection.password,
    ssl: sslOption(connection.params['sslmode']),
    connectionTimeoutMillis: 30_000,
    application_name: 'einvoice-admin',
  });
  // Un error de una conexión ya rota llega aquí en vez de tumbar el proceso; la consulta en curso falla con él.
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (error) {
    throw new AdminCliError(`No se pudo conectar con la base de datos (${codeOf(error)})`);
  }
  try {
    // Dentro de una transacción para que el esquema valga también tras un pooler en modo transacción. Si algo
    // falla, cerrar la conexión la deshace.
    await client.query('BEGIN');
    if (connection.schema !== null) {
      await client.query("SELECT set_config('search_path', quote_ident($1), true)", [connection.schema]);
    }
    // El correo queda confirmado: lo da quien tiene acceso a la base, no un registro abierto.
    const created = await client.query(
      `INSERT INTO users (email, password_hash, email_verified_at, platform_admin)
       VALUES ($1, $2, now(), true) ON CONFLICT (email) DO NOTHING`,
      [email, passwordHash],
    );
    if (created.rowCount !== 1) {
      throw new AdminCliError(`Ya existe una cuenta con el correo ${email}: no se cambió nada. Usa otro correo`);
    }
    await client.query('COMMIT');
  } finally {
    await client.end().catch(() => undefined);
  }
}

const codeOf = (error: unknown): string => {
  const { code, name } = error as { code?: unknown; name?: string };
  return typeof code === 'string' ? code : (name ?? 'desconocido');
};

function messageOf(error: unknown): string {
  if (error instanceof AdminCliError) return error.message;
  if (error instanceof ApiException) return error.errors.map((e) => e.message).join('\n') || error.detail;
  const code = codeOf(error);
  // Falta la tabla o una columna: la base no está al día.
  if (code === '42P01' || code === '42703') return 'A la base le faltan migraciones: ejecuta antes npm run migrate';
  // Puede venir de pg con datos de la fila o del servidor: solo su código.
  return `No se pudo crear la cuenta (${code})`;
}

/** La primera línea de una entrada que no es una terminal, sin su salto. */
export async function firstLine(input: NodeJS.ReadableStream): Promise<string> {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) return line;
  return '';
}

/** Pide una línea en la terminal sin mostrar lo que se escribe. */
function askHidden(prompt: string, input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<string> {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const terminal = createInterface({ input, output: silent, terminal: true });
  output.write(prompt);
  return new Promise((resolve, reject) => {
    // Ctrl+C o Ctrl+D cierran sin respuesta; tras una respuesta, este rechazo ya no tiene efecto.
    terminal.once('close', () => {
      output.write('\n');
      reject(new AdminCliError('Cancelado: no se creó ninguna cuenta'));
    });
    terminal.question('', (answer) => {
      resolve(answer);
      terminal.close();
    });
  });
}

/** Pide la contraseña dos veces, para que un error al teclearla no deje una cuenta sin acceso. */
export async function askPassword(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Promise<string> {
  const password = await askHidden('Contraseña (12 a 128 caracteres, no se muestra): ', input, output);
  if ((await askHidden('Repite la contraseña: ', input, output)) !== password) {
    throw new AdminCliError('Las contraseñas no coinciden: no se creó ninguna cuenta');
  }
  return password;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, {
    log: (line) => console.log(line),
    readPassword: () => (process.stdin.isTTY ? askPassword(process.stdin, process.stdout) : firstLine(process.stdin)),
  });
}
