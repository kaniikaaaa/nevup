import Redis from 'ioredis';
import { config } from './config.js';
import { logger } from './logger.js';

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 3,
  // enableOfflineQueue stays default (true): commands issued before connect
  // are queued, not thrown. Hot write path is also wrapped at routes/trades.js
  // so a Redis outage degrades gracefully without blocking the response.
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));

export function waitForReady(timeoutMs = 10_000) {
  if (redis.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('redis not ready in time')), timeoutMs);
    redis.once('ready', () => { clearTimeout(t); resolve(); });
  });
}

/**
 * Publish a trade lifecycle event to the trade.events stream.
 * Closed events carry exit/outcome/pnl fields the worker uses for
 * emotion-state aggregations; opened events carry only the entry context.
 *
 * @param {'trade.opened'|'trade.closed'} type
 * @param {import('./lib/tradeMapper.js').Trade} trade
 */
export async function publishTradeEvent(type, trade) {
  const fields = [
    'type', type,
    'tradeId', trade.tradeId,
    'userId', trade.userId,
    'sessionId', trade.sessionId,
    'entryAt', trade.entryAt,
    'emotionalState', trade.emotionalState ?? '',
  ];
  if (type === 'trade.closed') {
    fields.push(
      'exitAt', trade.exitAt ?? '',
      'outcome', trade.outcome ?? '',
      'pnl', String(trade.pnl ?? 0),
      'planAdherence', String(trade.planAdherence ?? '')
    );
  }
  return redis.xadd(config.tradeEventsStream, 'MAXLEN', '~', '100000', '*', ...fields);
}

export async function ensureGroup() {
  try {
    await redis.xgroup('CREATE', config.tradeEventsStream, config.consumerGroup, '$', 'MKSTREAM');
  } catch (err) {
    // BUSYGROUP = group already exists; any other error must propagate.
    if (!err.message?.startsWith('BUSYGROUP')) throw err;
  }
}

export async function queueLag() {
  try {
    const info = await redis.xpending(config.tradeEventsStream, config.consumerGroup);
    return Array.isArray(info) ? Number(info[0]) || 0 : 0;
  } catch {
    // null distinguishes "unavailable" from "no lag in queue".
    return null;
  }
}

export async function checkRedis() {
  try {
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}
