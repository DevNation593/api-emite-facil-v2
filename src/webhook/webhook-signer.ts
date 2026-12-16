import { createHmac, randomBytes } from 'node:crypto';

/*
 * Firma de los avisos según la convención Standard Webhooks, como webhook/WebhookSigner.java: HMAC-SHA256 sobre
 * "identificador.tiempo.cuerpo", con el secreto que solo conocen la aplicación y el receptor. El tiempo entra en la
 * firma para que un aviso capturado no se pueda repetir más tarde.
 */

const PREFIX = 'whsec_';
const KEY_BYTES = 32;
const BASE64_CHARACTER = /^[A-Za-z0-9+/]$/;

/** Un secreto nuevo, tal como se le entrega a la empresa. */
export function newWebhookSecret(): string {
  return PREFIX + randomBytes(KEY_BYTES).toString('base64');
}

/** La clave que hay dentro de un secreto. */
export function webhookKey(secret: string | null): Buffer {
  if (secret === null || !secret.startsWith(PREFIX)) throw new Error('El secreto no tiene el formato esperado');
  return javaBase64Decode(secret.slice(PREFIX.length));
}

/** La firma, con su versión delante: "v1,..." */
export function signWebhook(key: Buffer, id: string, timestampSeconds: number, body: Buffer): string {
  const mac = createHmac('sha256', key);
  mac.update(`${id}.${timestampSeconds}.`, 'utf8');
  mac.update(body);
  return `v1,${mac.digest('base64')}`;
}

/**
 * Decodifica como `Base64.getDecoder()`: el relleno es opcional, pero un carácter fuera del alfabeto o un final
 * imposible se rechazan con su mensaje (`Buffer.from` los ignoraría en silencio).
 */
function javaBase64Decode(text: string): Buffer {
  const padding = /=*$/.exec(text)?.[0].length ?? 0;
  const data = text.slice(0, text.length - padding);
  for (const character of data) {
    if (!BASE64_CHARACTER.test(character)) {
      throw new Error(`Illegal base64 character ${(character.codePointAt(0) ?? 0).toString(16)}`);
    }
  }
  if (data.length % 4 === 1) throw new Error('Last unit does not have enough valid bits');
  if (padding > 0 && (padding > 2 || (data.length + padding) % 4 !== 0)) {
    throw new Error('Input byte array has an incorrect ending byte');
  }
  return Buffer.from(data, 'base64');
}
