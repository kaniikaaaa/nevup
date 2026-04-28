import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 5_000,
});

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'pg pool error');
});

export async function checkDb() {
  try {
    const r = await pool.query('SELECT 1::int AS ok');
    return r.rows[0].ok === 1;
  } catch {
    return false;
  }
}
