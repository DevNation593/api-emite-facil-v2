import { createPool } from '../../../src/database/database.module.js';
import { loadConfig } from '../../../src/config/app-config.js';

const database = (extra: string, searchPathFromRole: boolean) => ({
  ...loadConfig({
    DATABASE_URL: `postgresql://app:secreta@localhost:5432/einvoice${extra}`,
    RABBITMQ_URL: 'amqp://einvoice:secreta@localhost:5672',
    EINVOICE_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'),
    EINVOICE_JWT_SECRET: 'x'.repeat(32),
    EINVOICE_WEB_URL: 'http://localhost:3000',
    S3_BUCKET: 'b',
    S3_ACCESS_KEY_ID: 'k',
    S3_SECRET_ACCESS_KEY: 's',
  }).database,
  searchPathFromRole,
});

describe('createPool', () => {
  it('con esquema registra el manejador connect que fija el search_path', async () => {
    const pool = createPool(database('?currentSchema=einvoice', false));
    expect(pool.listenerCount('connect')).toBe(1);
    await pool.end();
  });

  it('con searchPathFromRole no registra el manejador connect', async () => {
    const pool = createPool(database('?currentSchema=einvoice', true));
    expect(pool.listenerCount('connect')).toBe(0);
    await pool.end();
  });
});
