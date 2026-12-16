import { randomUUID } from 'node:crypto';
import { S3ObjectStore } from '../../../src/storage/s3-object-store.js';
import { type S3Handle, startS3, storageConfig } from '../../support/containers.js';

let s3: S3Handle;
let store: S3ObjectStore;

beforeAll(async () => {
  s3 = await startS3();
  store = new S3ObjectStore(storageConfig(s3));
}, 300_000);
afterAll(async () => {
  await s3?.stop();
});

it('guarda y devuelve los mismos bytes', async () => {
  const key = `tenants/${randomUUID()}/a`;
  const body = Buffer.from([0, 1, 2, 255, 0x3c]);
  await store.put(key, body);
  expect(await store.get(key)).toEqual(body);
});

it('una clave que no existe devuelve null', async () => {
  expect(await store.get(`tenants/${randomUUID()}/nada`)).toBeNull();
});

it('lista por prefijo, por páginas y sin claves de otro prefijo', async () => {
  const prefix = `tenants/${randomUUID()}/`;
  for (const name of ['a', 'b', 'c']) await store.put(`${prefix}${name}`, Buffer.from(name));
  await store.put(`tenants/${randomUUID()}/x`, Buffer.from('x'));

  const first = await store.list(prefix, undefined, 2);
  expect(first.keys.map((o) => o.key)).toEqual([`${prefix}a`, `${prefix}b`]);
  expect(first.keys[0]!.lastModified).toBeInstanceOf(Date);
  expect(first.next).toBe(`${prefix}b`);
  const second = await store.list(prefix, first.next!, 2);
  expect(second.keys.map((o) => o.key)).toEqual([`${prefix}c`]);
  expect(second.next).toBeNull();
});

it('borra un objeto', async () => {
  const key = `tenants/${randomUUID()}/borrar`;
  await store.put(key, Buffer.from('x'));
  await store.delete(key);
  expect(await store.get(key)).toBeNull();
});
