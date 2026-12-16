import { createHash } from 'node:crypto';
import type { ObjectStore } from './object-store.js';

/** El archivo falta en el bucket o ya no corresponde a su huella. El mensaje lleva solo identificadores. */
export class StoredFileCorruptException extends Error {
  constructor(description: string, reason: 'falta' | 'alterado') {
    super(
      reason === 'falta'
        ? `Archivo ausente del bucket: ${description}`
        : `Archivo alterado en el bucket: su contenido ya no corresponde a su huella. ${description}`,
    );
    this.name = 'StoredFileCorruptException';
  }
}

export function sha256Hex(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Lee el objeto y comprueba que su contenido es el de la huella. `description` identifica el archivo en el error
 * (identificadores, nunca contenido).
 */
export async function readVerified(
  objects: ObjectStore,
  key: string,
  sha256: string,
  description: string,
): Promise<Buffer> {
  const content = await objects.get(key);
  if (content === null) throw new StoredFileCorruptException(description, 'falta');
  if (sha256Hex(content) !== sha256) throw new StoredFileCorruptException(description, 'alterado');
  return content;
}
