import type { ObjectPage, ObjectStore } from '../../src/storage/object-store.js';

/** Bucket en memoria para pruebas unitarias. `failNext` hace fallar la siguiente operación, como un bucket caído. */
export class InMemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { body: Buffer; lastModified: Date }>();
  private failure: Error | null = null;

  failNext(error: Error = new Error('Bucket no disponible')): void {
    this.failure = error;
  }

  private check(): void {
    const failure = this.failure;
    this.failure = null;
    if (failure !== null) throw failure;
  }

  async put(key: string, body: Buffer, lastModified = new Date()): Promise<void> {
    this.check();
    this.objects.set(key, { body: Buffer.from(body), lastModified });
  }

  async get(key: string): Promise<Buffer | null> {
    this.check();
    const found = this.objects.get(key);
    return found === undefined ? null : Buffer.from(found.body);
  }

  async list(prefix: string, after?: string, limit = 1000): Promise<ObjectPage> {
    this.check();
    const matching = [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
      .sort();
    const keys = matching.slice(0, limit).map((key) => ({ key, lastModified: this.objects.get(key)!.lastModified }));
    return { keys, next: matching.length > limit ? keys.at(-1)!.key : null };
  }

  async delete(key: string): Promise<void> {
    this.check();
    this.objects.delete(key);
  }
}
