import { pool } from '../db.js';
import { logger } from '../logger.js';

export async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rbErr) => {
      logger.error({ rbErr: rbErr.message }, 'rollback failed');
    });
    throw err;
  } finally {
    client.release();
  }
}
