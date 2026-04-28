import { createReadStream } from 'node:fs';
import { parse } from 'csv-parse';
import { pool } from './db.js';
import { config } from './config.js';
import { logger } from './logger.js';

function nullable(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function num(v) {
  const s = nullable(v);
  return s === null ? null : Number(s);
}

function int(v) {
  const s = nullable(v);
  return s === null ? null : parseInt(s, 10);
}

function bool(v) {
  const s = nullable(v);
  if (s === null) return false;
  return s.toLowerCase() === 'true' || s === '1';
}

async function loadCsv(filepath) {
  const records = [];
  const parser = createReadStream(filepath).pipe(
    parse({
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_quotes: true,
    })
  );
  for await (const row of parser) records.push(row);
  return records;
}

async function run() {
  // Idempotency: skip seeding if trades already exist.
  const existing = await pool.query('SELECT COUNT(*)::int AS n FROM trades');
  if (existing.rows[0].n > 0) {
    logger.info({ existingTrades: existing.rows[0].n }, 'trades already seeded — skipping');
    return;
  }

  const rows = await loadCsv(config.seedFile);
  logger.info({ count: rows.length, file: config.seedFile }, 'loading seed CSV');

  // Build distinct users and sessions in memory.
  const users = new Map();   // userId -> name
  const sessions = new Map(); // sessionId -> { userId, startedAt }

  for (const r of rows) {
    if (!users.has(r.userId)) users.set(r.userId, r.traderName);
    const startedAt = r.entryAt;
    const cur = sessions.get(r.sessionId);
    if (!cur || startedAt < cur.startedAt) {
      sessions.set(r.sessionId, { userId: r.userId, startedAt });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const [userId, name] of users) {
      await client.query(
        `INSERT INTO users(user_id, name) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING`,
        [userId, name]
      );
    }

    for (const [sessionId, s] of sessions) {
      await client.query(
        `INSERT INTO sessions(session_id, user_id, started_at)
         VALUES ($1,$2,$3) ON CONFLICT (session_id) DO NOTHING`,
        [sessionId, s.userId, s.startedAt]
      );
    }

    // Bulk insert trades — multi-row VALUES in batches of 100 to keep statements small.
    const cols = [
      'trade_id', 'user_id', 'session_id', 'asset', 'asset_class', 'direction',
      'entry_price', 'exit_price', 'quantity', 'entry_at', 'exit_at', 'status',
      'plan_adherence', 'emotional_state', 'entry_rationale', 'outcome', 'pnl', 'revenge_flag',
    ];

    const batchSize = 100;
    for (let i = 0; i < rows.length; i += batchSize) {
      const slice = rows.slice(i, i + batchSize);
      const values = [];
      const placeholders = [];
      slice.forEach((r, idx) => {
        const base = idx * cols.length;
        placeholders.push(`(${cols.map((_, k) => `$${base + k + 1}`).join(',')})`);
        values.push(
          r.tradeId, r.userId, r.sessionId, r.asset, r.assetClass, r.direction,
          num(r.entryPrice), num(r.exitPrice), num(r.quantity),
          r.entryAt, nullable(r.exitAt), r.status,
          int(r.planAdherence), nullable(r.emotionalState), nullable(r.entryRationale),
          nullable(r.outcome), num(r.pnl), bool(r.revengeFlag)
        );
      });
      await client.query(
        `INSERT INTO trades(${cols.join(',')}) VALUES ${placeholders.join(',')}
         ON CONFLICT (trade_id) DO NOTHING`,
        values
      );
    }

    await client.query('COMMIT');
    logger.info({ users: users.size, sessions: sessions.size, trades: rows.length }, 'seed complete');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

if (config.seedOnStart || process.argv[1].endsWith('seed.js')) {
  run()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err: err.message, stack: err.stack }, 'seed failed');
      process.exit(1);
    });
}
