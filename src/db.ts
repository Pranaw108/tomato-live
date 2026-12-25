import { readFile } from 'node:fs/promises';
import { attachDatabasePool } from '@vercel/functions';
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.serverless ? 5 : 20 });
// Lets Vercel close idle connections before it freezes an instance.
if (config.serverless) attachDatabasePool(pool);
pool.on('error', (err) => console.error('idle database connection failed', err));

export type Db = pg.PoolClient | pg.Pool;

/** Runs fn in one transaction, retrying on deadlock or serialization failure. */
export async function tx<T>(fn: (client: pg.PoolClient) => Promise<T>, attempt = 1): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    const code = (err as { code?: string }).code;
    if ((code === '40P01' || code === '40001') && attempt < 3) return tx(fn, attempt + 1);
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  // The lock stops two instances creating the schema at the same time.
  await tx(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(727001)');
    await client.query(sql);
  });
}
