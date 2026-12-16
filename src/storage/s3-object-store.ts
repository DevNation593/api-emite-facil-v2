import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { ObjectPage, ObjectStore, StorageConfig } from './object-store.js';

/*
 * El bucket por el protocolo S3: vale para Google Cloud Storage (API XML con clave HMAC), Supabase Storage, R2, AWS y
 * servidores locales. Los errores del SDK no llevan las credenciales; aun así, nadie aquí los amplía con la
 * configuración.
 */

const PAGE = 1000;

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: StorageConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      ...(config.endpoint === null ? {} : { endpoint: config.endpoint }),
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // Las sumas CRC que el SDK añade por defecto no las aceptan GCS ni otros servicios compatibles.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async put(key: string, body: Buffer): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }));
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return Buffer.from(await response.Body!.transformToByteArray());
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return null;
      throw error;
    }
  }

  async list(prefix: string, after?: string, limit = PAGE): Promise<ObjectPage> {
    const response = await this.client.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        MaxKeys: limit,
        ...(after === undefined ? {} : { StartAfter: after }),
      }),
    );
    const keys = (response.Contents ?? []).map((object) => ({
      key: object.Key!,
      lastModified: object.LastModified ?? new Date(0),
    }));
    return { keys, next: response.IsTruncated === true && keys.length > 0 ? keys.at(-1)!.key : null };
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Cierra las conexiones del cliente. */
  destroy(): void {
    this.client.destroy();
  }
}
