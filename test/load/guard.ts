/** La base de carga debe llamarse así: sus comprobantes no se pueden borrar. */
const DATABASE_SUFFIX = '_load';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** El valor de la variable; falla si falta. */
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Falta ${name}: use test/load/run.sh`);
  return value;
}

/** Un entero no negativo de una variable de entorno. */
export function integerEnv(name: string): number {
  const value = requiredEnv(name);
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} debe ser un entero`);
  return Number(value);
}

/**
 * Se niega a seguir si la API o la base no son las locales y desechables: la carga crea comprobantes, que la base no
 * deja borrar. El error no lleva la URL, que contiene la contraseña.
 */
export function requireDisposableTarget(baseUrl: string, databaseUrl: string): void {
  if (!LOOPBACK.has(new URL(baseUrl).hostname)) throw new Error('La API de la prueba de carga debe ser local');
  const database = new URL(databaseUrl);
  if (!LOOPBACK.has(database.hostname)) throw new Error('La base de la prueba de carga debe ser local');
  if (!database.pathname.endsWith(DATABASE_SUFFIX)) {
    throw new Error(`El nombre de la base de la prueba de carga debe terminar en ${DATABASE_SUFFIX}`);
  }
}
