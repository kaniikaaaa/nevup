import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { pool } from '../db.js';
import { redis, ensureGroup, waitForReady } from '../queue.js';
import { UUID_RE } from '../jwt.js';
import { recomputeRevengeFlag, detectOvertrading } from './metrics.js';

const consumerName = process.env.WORKER_NAME || process.env.HOSTNAME || `worker-${randomUUID().slice(0, 8)}`;
const DLQ_STREAM = `${config.tradeEventsStream}.dlq`;
const MAX_DELIVERIES = 5;
const CLAIM_INTERVAL_MS = 30_000;
const CLAIM_IDLE_MS = 60_000;

function fieldsToObj(arr) {
  const o = {};
  for (let i = 0; i < arr.length; i += 2) o[arr[i]] = arr[i + 1];
  return o;
}

function parseDate(s) {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function processEvent(evt) {
  if (evt.type !== 'trade.opened' && evt.type !== 'trade.closed') return;
  if (!UUID_RE.test(evt.userId ?? '')) {
    logger.warn({ evt }, 'skipping event with invalid userId');
    return;
  }
  const entryAt = parseDate(evt.entryAt);
  if (!entryAt) {
    logger.warn({ evt }, 'skipping event with invalid entryAt');
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (evt.type === 'trade.closed') {
      const anchorAt = parseDate(evt.exitAt) ?? entryAt;
      const opened = await client.query(
        `SELECT trade_id FROM trades
         WHERE user_id = $1
           AND entry_at >= $2::timestamptz
           AND entry_at <= $2::timestamptz + interval '90 seconds'
           AND emotional_state IN ('anxious','fearful')`,
        [evt.userId, anchorAt]
      );
      for (const r of opened.rows) {
        await recomputeRevengeFlag(client, r.trade_id);
      }
      await detectOvertrading(client, evt.userId, entryAt);
    } else {
      if (UUID_RE.test(evt.tradeId ?? '')) {
        await recomputeRevengeFlag(client, evt.tradeId);
      }
      await detectOvertrading(client, evt.userId, entryAt);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// XAUTOCLAIM reclaim loop. Stranded entries (owner crashed/hung > CLAIM_IDLE_MS)
// get re-delivered; after MAX_DELIVERIES they go to the DLQ and are ACKed so
// the PEL does not accumulate poison.
async function reclaimAndDeadLetter() {
  try {
    let cursor = '0-0';
    while (true) {
      const res = await redis.xautoclaim(
        config.tradeEventsStream,
        config.consumerGroup,
        consumerName,
        CLAIM_IDLE_MS,
        cursor,
        'COUNT', 50
      );
      if (!res) break;
      const [next, claimed] = res;
      for (const [id, fields] of claimed || []) {
        if (!fields) continue;
        const evt = fieldsToObj(fields);
        try {
          await processEvent(evt);
          await redis.xack(config.tradeEventsStream, config.consumerGroup, id);
        } catch (err) {
          const pending = await redis.xpending(
            config.tradeEventsStream, config.consumerGroup, '-', '+', 1, consumerName
          );
          const deliveries = Array.isArray(pending) && pending[0] ? Number(pending[0][3] || 1) : 1;
          if (deliveries >= MAX_DELIVERIES) {
            await redis.xadd(DLQ_STREAM, 'MAXLEN', '~', '10000', '*',
              'originalId', id, 'error', err.message, 'payload', JSON.stringify(evt));
            await redis.xack(config.tradeEventsStream, config.consumerGroup, id);
            logger.error({ id, deliveries, err: err.message }, 'event dead-lettered');
          } else {
            logger.warn({ id, deliveries, err: err.message }, 'reclaimed event still failing');
          }
        }
      }
      if (next === '0-0' || !claimed || claimed.length === 0) break;
      cursor = next;
    }
  } catch (err) {
    logger.error({ err: err.message, stack: err.stack, code: err.code }, 'reclaim loop error');
  }
}

async function loop() {
  await waitForReady(10_000);
  await ensureGroup();
  logger.info({ consumer: consumerName, group: config.consumerGroup }, 'worker started');

  setInterval(() => { reclaimAndDeadLetter(); }, CLAIM_INTERVAL_MS).unref();

  while (true) {
    try {
      const res = await redis.xreadgroup(
        'GROUP', config.consumerGroup, consumerName,
        'COUNT', 50,
        'BLOCK', 5000,
        'STREAMS', config.tradeEventsStream, '>'
      );
      if (!res) continue;

      for (const [, entries] of res) {
        for (const [id, fields] of entries) {
          const evt = fieldsToObj(fields);
          try {
            await processEvent(evt);
            await redis.xack(config.tradeEventsStream, config.consumerGroup, id);
          } catch (err) {
            logger.error({ id, err: err.message }, 'event processing failed — leaving for retry');
            // Don't ack — XAUTOCLAIM will pick it up after CLAIM_IDLE_MS.
          }
        }
      }
    } catch (err) {
      logger.error({ err: err.message }, 'consumer loop error — retrying in 1s');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

loop().catch((err) => {
  logger.error({ err: err.message }, 'worker crashed');
  process.exit(1);
});
