import { pool } from '../db.js';
import { ensureSameTenant, UUID_RE } from '../jwt.js';
import { withTx } from '../lib/transactions.js';
import { rowToTrade } from '../lib/tradeMapper.js';
import { ASSET_CLASSES, DIRECTIONS, STATUSES, EMOTIONS } from '../lib/enums.js';
import { badRequest, notFound } from '../lib/http.js';
import { publishTradeEvent } from '../queue.js';
import { logger } from '../logger.js';

const REQUIRED = [
  'tradeId', 'userId', 'sessionId', 'asset', 'assetClass',
  'direction', 'entryPrice', 'quantity', 'entryAt', 'status',
];

const numeric = (v) => Number.isFinite(Number(v));

function computePnl(t) {
  if (t.status !== 'closed' || t.exitPrice == null) return { pnl: null, outcome: null };
  const sign = t.direction === 'long' ? 1 : -1;
  const pnl = sign * (Number(t.exitPrice) - Number(t.entryPrice)) * Number(t.quantity);
  return { pnl, outcome: pnl >= 0 ? 'win' : 'loss' };
}

export default async function (app) {
  app.post('/trades', async (req, reply) => {
    const body = req.body ?? {};
    for (const k of REQUIRED) {
      if (body[k] === undefined || body[k] === null || body[k] === '') {
        return badRequest(reply, req.traceId, `Missing required field: ${k}`);
      }
    }
    if (!UUID_RE.test(body.tradeId)) return badRequest(reply, req.traceId, 'tradeId must be a UUID');
    if (!UUID_RE.test(body.userId)) return badRequest(reply, req.traceId, 'userId must be a UUID');
    if (!UUID_RE.test(body.sessionId)) return badRequest(reply, req.traceId, 'sessionId must be a UUID');
    if (!ASSET_CLASSES.has(body.assetClass)) return badRequest(reply, req.traceId, 'invalid assetClass');
    if (!DIRECTIONS.has(body.direction)) return badRequest(reply, req.traceId, 'invalid direction');
    if (!STATUSES.has(body.status)) return badRequest(reply, req.traceId, 'invalid status');
    if (!numeric(body.entryPrice)) return badRequest(reply, req.traceId, 'entryPrice must be numeric');
    if (!numeric(body.quantity)) return badRequest(reply, req.traceId, 'quantity must be numeric');
    if (body.exitPrice != null && !numeric(body.exitPrice)) {
      return badRequest(reply, req.traceId, 'exitPrice must be numeric');
    }
    if (body.emotionalState && !EMOTIONS.has(body.emotionalState)) {
      return badRequest(reply, req.traceId, 'invalid emotionalState');
    }
    if (body.planAdherence != null && (
      !Number.isInteger(body.planAdherence) || body.planAdherence < 1 || body.planAdherence > 5
    )) {
      return badRequest(reply, req.traceId, 'planAdherence must be an integer 1..5');
    }
    if (body.entryRationale && String(body.entryRationale).length > 500) {
      return badRequest(reply, req.traceId, 'entryRationale must be <= 500 chars');
    }
    if (!ensureSameTenant(req, reply, body.userId)) return;

    const { pnl, outcome } = computePnl(body);
    const userName = String(req.user?.name ?? 'Unknown').slice(0, 255);

    // ON CONFLICT DO UPDATE on a no-op (trade_id = trade_id) is the
    // race-free idempotency primitive: it always RETURNS the row,
    // whether we just inserted it or it already existed. This removes
    // the visibility window between INSERT...DO NOTHING and a fallback
    // SELECT that could see zero rows under concurrent submissions.
    const insertSql = `
      INSERT INTO trades(
        trade_id, user_id, session_id, asset, asset_class, direction,
        entry_price, exit_price, quantity, entry_at, exit_at, status,
        plan_adherence, emotional_state, entry_rationale, outcome, pnl
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17
      )
      ON CONFLICT (trade_id) DO UPDATE SET trade_id = EXCLUDED.trade_id
      RETURNING *`;
    const params = [
      body.tradeId, body.userId, body.sessionId, body.asset, body.assetClass, body.direction,
      body.entryPrice, body.exitPrice ?? null, body.quantity, body.entryAt, body.exitAt ?? null,
      body.status, body.planAdherence ?? null, body.emotionalState ?? null,
      body.entryRationale ?? null, outcome, pnl,
    ];

    const row = await withTx(async (client) => {
      // FK-safe: upsert user/session before trade; all three share the tx.
      await client.query(
        `INSERT INTO users(user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
        [body.userId, userName]
      );
      await client.query(
        `INSERT INTO sessions(session_id, user_id, started_at)
         VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING`,
        [body.sessionId, body.userId, body.entryAt]
      );
      const ins = await client.query(insertSql, params);
      return ins.rows[0];
    });

    try {
      const trade = rowToTrade(row);
      if (row.status === 'closed') {
        await publishTradeEvent('trade.opened', trade);
        await publishTradeEvent('trade.closed', trade);
      } else if (row.status === 'open') {
        await publishTradeEvent('trade.opened', trade);
      }
    } catch (err) {
      logger.warn({ err: err.message, traceId: req.traceId }, 'queue publish failed (non-blocking)');
    }

    reply.code(200).send(rowToTrade(row));
  });

  // GET /trades/:tradeId — tenancy folded into WHERE so a cross-tenant
  // probe gets a uniform 404 (no existence oracle).
  app.get('/trades/:tradeId', async (req, reply) => {
    const { tradeId } = req.params;
    if (!UUID_RE.test(tradeId)) return badRequest(reply, req.traceId, 'tradeId must be a UUID');
    const r = await pool.query(
      'SELECT * FROM trades WHERE trade_id = $1 AND user_id = $2',
      [tradeId, req.user.id]
    );
    if (r.rowCount === 0) return notFound(reply, req.traceId, 'Trade not found.');
    reply.send(rowToTrade(r.rows[0]));
  });
}
