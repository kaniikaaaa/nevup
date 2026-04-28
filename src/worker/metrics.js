// Deterministic metric computations: same input → same output, no clocks/randomness.

import { redis } from '../queue.js';
import { config } from '../config.js';
import { logger } from '../logger.js';

const REVENGE_WINDOW_SEC = 90;
const OVERTRADING_WINDOW_MIN = 30;
const OVERTRADING_THRESHOLD = 10;
const REVENGE_EMOTIONS = new Set(['anxious', 'fearful']);

// ── Metric 2: Revenge Trade Flag ──
// Flags a trade if: emotionalState is anxious|fearful AND a losing close
// occurred within 90s before entry.
export async function recomputeRevengeFlag(client, tradeId) {
  const r = await client.query(
    `SELECT trade_id, user_id, entry_at, emotional_state FROM trades WHERE trade_id = $1`,
    [tradeId]
  );
  if (r.rowCount === 0) return false;
  const t = r.rows[0];
  if (!REVENGE_EMOTIONS.has(t.emotional_state)) return false;

  const prev = await client.query(
    `SELECT 1 FROM trades
     WHERE user_id = $1
       AND status = 'closed'
       AND outcome = 'loss'
       AND exit_at IS NOT NULL
       AND exit_at <= $2
       AND exit_at >= $2 - ($3 || ' seconds')::interval
     LIMIT 1`,
    [t.user_id, t.entry_at, REVENGE_WINDOW_SEC]
  );

  const flag = prev.rowCount > 0;
  if (flag) {
    await client.query(
      `UPDATE trades SET revenge_flag = true, updated_at = now() WHERE trade_id = $1`,
      [tradeId]
    );
  }
  return flag;
}

// ── Metric 5: Overtrading Detector ──
// >10 trades in any 30-minute sliding window anchored on the new entry.
// UNIQUE (user_id, window_start) makes the upsert atomic across worker replicas.
export async function detectOvertrading(client, userId, entryAt) {
  const win = await client.query(
    `SELECT COUNT(*)::int AS n,
            MIN(entry_at) AS window_start
     FROM trades
     WHERE user_id = $1
       AND entry_at <= $2
       AND entry_at >= $2 - ($3 || ' minutes')::interval`,
    [userId, entryAt, OVERTRADING_WINDOW_MIN]
  );
  if (win.rows[0].n <= OVERTRADING_THRESHOLD) return null;

  const ins = await client.query(
    `INSERT INTO overtrading_events(user_id, detected_at, trade_count, window_start, window_end)
     VALUES ($1, $2, $3, $4, $2)
     ON CONFLICT (user_id, window_start) DO NOTHING
     RETURNING event_id`,
    [userId, entryAt, win.rows[0].n, win.rows[0].window_start]
  );
  if (ins.rowCount === 0) return null;

  const eventId = ins.rows[0].event_id;
  // Best-effort emit — DB row is source of truth, don't roll the tx back on Redis fail.
  try {
    await redis.xadd(
      config.tradeEventsStream,
      'MAXLEN', '~', '100000',
      '*',
      'type', 'overtrading.detected',
      'userId', userId,
      'detectedAt', entryAt instanceof Date ? entryAt.toISOString() : String(entryAt),
      'tradeCount', String(win.rows[0].n),
      'eventId', String(eventId)
    );
  } catch (err) {
    logger.warn({ err: err.message, userId, eventId }, 'overtrading event bus emit failed');
  }
  return eventId;
}
