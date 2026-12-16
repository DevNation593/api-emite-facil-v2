import { Readable } from 'node:stream';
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

/** Límites de cada llamada al bucket. */
export interface ObjectStoreTimeouts {
  /** Cuánto puede tardar en abrirse la conexión. */
  connectionTimeoutMs: number;
  /** Cuánto puede tardar una petición completa (con su respuesta). */
  requestTimeoutMs: number;
  /** Intentos por llamada, contando el primero; el SDK reintenta los fallos transitorios con espera. */
  maxAttempts: number;
}

/**
 * Prudentes para archivos de comprobantes (de pocos KB a algunos MB). Una subida ocurre con la transacción del
 * comprobante abierta: un bucket que no responde no debe retenerla más de unos dos minutos en el peor caso.
 */
export const DEFAULT_TIMEOUTS: ObjectStoreTimeouts = {
  connectionTimeoutMs: 5_000,
  requestTimeoutMs: 30_000,
  maxAttempts: 3,
};

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;
  /** Plazo total de una llamada: todos sus intentos y la lectura completa de la respuesta. */
  private readonly deadlineMs: number;

  constructor(config: StorageConfig, timeouts: ObjectStoreTimeouts = DEFAULT_TIMEOUTS) {
    this.bucket = config.bucket;
    this.deadlineMs = (timeouts.connectionTimeoutMs + timeouts.requestTimeoutMs) * timeouts.maxAttempts;
    this.client = new S3Client({
      region: config.region,
      ...(config.endpoint === null ? {} : { endpoint: config.endpoint }),
      forcePathStyle: config.forcePathStyle,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      // Las sumas CRC que el SDK añade por defecto no las aceptan GCS ni otros servicios compatibles.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: timeouts.maxAttempts,
      // Sin esto el SDK espera sin límite; throwOnRequestTimeout hace que el tiempo agotado sea un error y no un aviso.
      requestHandler: {
        connectionTimeout: timeouts.connectionTimeoutMs,
        requestTimeout: timeouts.requestTimeoutMs,
        throwOnRequestTimeout: true,
      },
    });
  }

  async put(key: string, body: Buffer): Promise<void> {
    await this.withDeadline((signal) =>
      this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body }), { abortSignal: signal }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await this.withDeadline(async (signal, track) => {
        const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: signal,
        });
        // El cuerpo se lee después de las cabeceras, cuando el tiempo límite del SDK ya no corre: el plazo lo corta.
        track(response.Body);
        return Buffer.from(await response.Body!.transformToByteArray());
      });
    } catch (error) {
      if (error instanceof NoSuchKey) return null;
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return null;
      throw error;
    }
  }

  async list(prefix: string, after?: string, limit = PAGE): Promise<ObjectPage> {
    const response = await this.withDeadline((signal) =>
      this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: limit,
          ...(after === undefined ? {} : { StartAfter: after }),
        }),
        { abortSignal: signal },
      ),
    );
    const keys = (response.Contents ?? []).map((object) => ({
      key: object.Key!,
      lastModified: object.LastModified ?? new Date(0),
    }));
    return { keys, next: response.IsTruncated === true && keys.length > 0 ? keys.at(-1)!.key : null };
  }

  async delete(key: string): Promise<void> {
    await this.withDeadline((signal) =>
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal }),
    );
  }

  /**
   * Corre la llamada con un plazo total. El tiempo límite del SDK se cancela al llegar las cabeceras: un cuerpo que
   * llega a cuentagotas lo esquivaría. Al vencer el plazo se aborta la petición y se destruye el cuerpo que se esté
   * leyendo, y la llamada falla.
   */
  private async withDeadline<T>(run: (signal: AbortSignal, track: (body: unknown) => void) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let body: Readable | null = null;
    const expired = new Error(`La llamada al bucket superó su plazo de ${this.deadlineMs} ms`);
    const timer = setTimeout(() => {
      controller.abort(expired);
      body?.destroy(expired);
    }, this.deadlineMs);
    timer.unref();
    try {
      return await run(controller.signal, (stream) => {
        if (stream instanceof Readable) body = stream;
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Cierra las conexiones del cliente. */
  destroy(): void {
    this.client.destroy();
  }
}
