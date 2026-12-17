import { createHash, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ApiException } from '../common/api-exception.js';
import { ensureRedisReady, withRedisTimeout } from '../infrastructure/redis.module.js';
import { unauthenticated } from '../identity/request-identity.js';

const WINDOW_SECONDS = 60;
/** Fallos por minuto y cliente; superados, el cliente recibe 429 hasta el final de la ventana. */
export const MAX_FAILURES_PER_MINUTE = 10;
/** Llamadas válidas por minuto, de todos los clientes juntos. */
export const MAX_VALID_PER_MINUTE = 30;
/** Tras un fallo de Redis no se le vuelve a preguntar durante este tiempo. */
const REST_AFTER_FAILURE_MS = 10_000;

const BEARER = /^bearer (?<token>.+)$/is;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Compara la cabecera `Authorization: Bearer <secreto>` con el secreto. Se comparan los SHA-256 de ambos en tiempo
 * constante: la longitud del valor enviado no cambia ni el tiempo ni la excepción (timingSafeEqual exige igual longitud).
 */
export function matchesTickSecret(header: string | undefined, secret: string): boolean {
  const token = header === undefined ? undefined : BEARER.exec(header)?.groups?.['token'];
  // Siempre se hace la comparación, también sin cabecera, para no distinguir los casos por tiempo.
  const equal = timingSafeEqual(sha256(token ?? ''), sha256(secret));
  return token !== undefined && token !== '' && equal;
}

/**
 * Autenticación de la ruta del tick y su límite por cliente. Vive en Redis; si no responde, deja pasar a las
 * llamadas válidas (igual que AuthAttemptLimiter) y el secreto sigue siendo la protección.
 */
export class TickGuard {
  private readonly logger = new Logger(TickGuard.name);
  private restingUntil = 0;

  constructor(
    private readonly redis: Redis,
    private readonly secret: string,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Lanza 429 si la IP agotó sus fallos o se superó el tope de llamadas válidas; 401 si el secreto no vale. */
  async authorize(header: string | undefined, ip: string): Promise<void> {
    const now = Math.floor(this.clock() / 1000);
    const window = Math.floor(now / WINDOW_SECONDS);
    const retryAfter = WINDOW_SECONDS - (now % WINDOW_SECONDS);
    const attemptsKey = `einvoice:tick:fail:${digest(ip)}:${window}`;
    // El intento se reserva con un INCR atómico antes de mirar el secreto: en ráfaga solo los 10 primeros llegan a
    // compararse; el resto recibe 429 sin que se evalúe su secreto.
    const attempts = await this.guarded(() => this.count(attemptsKey), 0);
    if (attempts > MAX_FAILURES_PER_MINUTE) throw rateLimited(retryAfter);
    if (!matchesTickSecret(header, this.secret)) throw unauthenticated();
    // Un secreto correcto no gasta el cupo de fallos.
    if (attempts > 0) {
      await this.guarded(async () => {
        await this.redis.decr(attemptsKey);
        return 0;
      }, 0);
    }
    const valid = await this.guarded(() => this.count(`einvoice:tick:valid:${window}`), 0);
    if (valid > MAX_VALID_PER_MINUTE) throw rateLimited(retryAfter);
  }

  private async count(key: string): Promise<number> {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, WINDOW_SECONDS * 2);
    return count;
  }

  private async guarded(action: () => Promise<number>, fallback: number): Promise<number> {
    const millis = this.clock();
    if (millis < this.restingUntil) return fallback;
    try {
      return await withRedisTimeout(this.redis, async () => {
        await ensureRedisReady(this.redis);
        return action();
      });
    } catch (error) {
      this.restingUntil = millis + REST_AFTER_FAILURE_MS;
      // Solo el nombre del error: el mensaje podría arrastrar la URL con contraseña.
      this.logger.warn(
        `Límite del tick sin aplicar, Redis no responde: ${error instanceof Error ? error.name : 'error'}`,
      );
      return fallback;
    }
  }
}

function rateLimited(retryAfterSeconds: number): ApiException {
  return ApiException.tooManyRequests(
    'RATE_LIMITED',
    'Demasiadas peticiones en poco tiempo; espere unos segundos',
    retryAfterSeconds,
  );
}

/** Las claves no llevan la IP tal cual. */
function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);
}
