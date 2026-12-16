/*
 * Almacén de objetos donde viven los archivos (XML, RIDE, certificados cifrados, respuestas del SRI): la base solo
 * guarda su huella. Las claves llevan la empresa delante y la huella al final, así que una clave siempre tiene los
 * mismos bytes y volver a escribirla no cambia nada.
 */

/** Token de Nest para el almacén de objetos. */
export const OBJECT_STORE = Symbol('OBJECT_STORE');

/** Configuración del bucket (S3_*). La clave secreta nunca se registra. */
export interface StorageConfig {
  bucket: string;
  /** Dirección de un servicio compatible con S3; null para AWS. */
  endpoint: string | null;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Rutas `endpoint/bucket/clave` en vez de `bucket.endpoint/clave` (servidores locales). */
  forcePathStyle: boolean;
}

/** Un objeto listado. */
export interface ListedObject {
  key: string;
  lastModified: Date;
}

/** Una página de un listado; `next` es la última clave vista, o null si no hay más. */
export interface ObjectPage {
  keys: ListedObject[];
  next: string | null;
}

export interface ObjectStore {
  /** Guarda el objeto; si ya existe, lo reemplaza. */
  put(key: string, body: Buffer): Promise<void>;
  /** El contenido del objeto, o null si no existe. */
  get(key: string): Promise<Buffer | null>;
  /** Hasta `limit` objetos cuya clave empieza por `prefix`, por orden de clave, a partir de la siguiente a `after`. */
  list(prefix: string, after?: string, limit?: number): Promise<ObjectPage>;
  delete(key: string): Promise<void>;
}
