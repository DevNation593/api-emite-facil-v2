import { waitUntil } from '@vercel/functions';

/**
 * En Vercel la función se congela al enviar la respuesta: lo que siga en marcha se queda a medias salvo que se
 * entregue a `waitUntil`. Fuera de Vercel no hace nada. No lanza: un fallo aquí nunca debe tumbar la petición.
 */
export function keepAlive(promise: Promise<unknown>): void {
  try {
    waitUntil(promise);
  } catch {
    // La promesa ya está en marcha: sin Vercel simplemente no se espera.
  }
}
