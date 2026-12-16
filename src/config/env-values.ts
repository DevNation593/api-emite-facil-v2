import { parseDuration } from './durations.js';

// Cómo lee Spring Boot las variables de entorno que no son texto: los lectores que comparten la entrega y los
// avisos.

/** Valor de una variable; una vacía cuenta como ausente (como `${X:}` en Spring). */
export function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

export function envDuration(env: NodeJS.ProcessEnv, name: string, fallback: string): number {
  const raw = readEnv(env, name) ?? fallback;
  try {
    return parseDuration(raw);
  } catch {
    throw new Error(`${name} no es una duración válida (por ejemplo ${fallback})`);
  }
}

export function envInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = readEnv(env, name) ?? String(fallback);
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`${name} debe ser un entero`);
  return Number(raw);
}

/** Los textos que el conversor de Spring lee como booleano. */
export function envBoolean(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = (readEnv(env, name) ?? 'false').toLowerCase();
  if (['true', 'on', 'yes', '1'].includes(raw)) return true;
  if (['false', 'off', 'no', '0'].includes(raw)) return false;
  throw new Error(`${name} debe ser true o false`);
}
