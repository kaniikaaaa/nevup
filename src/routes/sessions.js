import { randomUUID } from 'node:crypto';
import { pool } from '../db.js';
import { ensureSameTenant, UUID_RE } from '../jwt.js';
import { rowToTrade, iso } from '../lib/tradeMapper.js';
import { EMOTIONS } from '../lib/enums.js';
import { badRequest, notFound, routePath } from '../lib/http.js';
import { logger } from '../logger.js';

export default async function (app) {
  app.get('/sessions/:sessionId', async (req, reply) => {
    const { sessionId } = req.params;
    if (!UUID_RE.test(sessionId)) return badRequest(reply, req.traceId, 'sessionId must be a UUID');
    const sess = await pool.query(
      `SELECT s.session_id, s.user_id, s.started_at, s.notes
       FROM sessions s WHERE s.session_id = $1`,
      [sessionId]
    );
    if (sess.rowCount === 0) {
      return notFound(reply, req.traceId, 'Session not found.');
    }
    if (!ensureSameTenant(req, reply, sess.rows[0].user_id)) return;

    const trades = await pool.query(
      `SELECT * FROM trades WHERE session_id = $1 ORDER BY entry_at ASC`,
      [sessionId]
    );
    const closed = trades.rows.filter((t) => t.status === 'closed' && t.outcome != null);
    const wins = closed.filter((t) => t.outcome === 'win').length;
    const totalPnl = closed.reduce((acc, t) => acc + Number(t.pnl ?? 0), 0);

    reply.send({
      sessionId: sess.rows[0].session_id,
      userId: sess.rows[0].user_id,
      date: iso(sess.rows[0].started_at),
      notes: sess.rows[0].notes,
      tradeCount: trades.rowCount,
      winRate: closed.length === 0 ? 0 : Number((wins / closed.length).toFixed(4)),
      totalPnl: Number(totalPnl.toFixed(2)),
      trades: trades.rows.map(rowToTrade),
    });
  });

  app.post('/sessions/:sessionId/debrief', async (req, reply) => {
    const { sessionId } = req.params;
    if (!UUID_RE.test(sessionId)) return badRequest(reply, req.traceId, 'sessionId must be a UUID');
    const body = req.body ?? {};
    if (!EMOTIONS.has(body.overallMood)) {
      return badRequest(reply, req.traceId, 'invalid overallMood');
    }
    if (!Number.isInteger(body.planAdherenceRating) || body.planAdherenceRating < 1 || body.planAdherenceRating > 5) {
      return badRequest(reply, req.traceId, 'planAdherenceRating must be 1..5');
    }
    if (body.keyMistake && String(body.keyMistake).length > 1000) {
      return badRequest(reply, req.traceId, 'keyMistake must be <= 1000 chars');
    }
    if (body.keyLesson && String(body.keyLesson).length > 1000) {
      return badRequest(reply, req.traceId, 'keyLesson must be <= 1000 chars');
    }

    const sess = await pool.query(`SELECT user_id FROM sessions WHERE session_id = $1`, [sessionId]);
    if (sess.rowCount === 0) {
      return notFound(reply, req.traceId, 'Session not found.');
    }
    if (!ensureSameTenant(req, reply, sess.rows[0].user_id)) return;

    const debriefId = randomUUID();
    const r = await pool.query(
      `INSERT INTO debriefs(debrief_id, session_id, user_id, overall_mood, key_mistake, key_lesson,
                            plan_adherence_rating, will_review_tomorrow)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING debrief_id, session_id, saved_at`,
      [
        debriefId, sessionId, sess.rows[0].user_id,
        body.overallMood, body.keyMistake ?? null, body.keyLesson ?? null,
        body.planAdherenceRating, body.willReviewTomorrow ?? false,
      ]
    );

    reply.code(201).send({
      debriefId: r.rows[0].debrief_id,
      sessionId: r.rows[0].session_id,
      savedAt: iso(r.rows[0].saved_at),
    });
  });

  app.get('/sessions/:sessionId/coaching', async (req, reply) => {
    const { sessionId } = req.params;
    if (!UUID_RE.test(sessionId)) return badRequest(reply, req.traceId, 'sessionId must be a UUID');

    const sess = await pool.query(
      `SELECT user_id, started_at FROM sessions WHERE session_id = $1`,
      [sessionId]
    );
    if (sess.rowCount === 0) {
      return notFound(reply, req.traceId, 'Session not found.');
    }
    if (!ensureSameTenant(req, reply, sess.rows[0].user_id)) return;

    const trades = await pool.query(
      `SELECT outcome, pnl, plan_adherence, emotional_state, revenge_flag
       FROM trades WHERE session_id = $1 AND status = 'closed'
       ORDER BY entry_at ASC`,
      [sessionId]
    );

    const closed = trades.rows;
    const wins = closed.filter((t) => t.outcome === 'win').length;
    const winRate = closed.length === 0 ? 0 : wins / closed.length;
    const totalPnl = closed.reduce((acc, t) => acc + Number(t.pnl ?? 0), 0);
    const avgPa = closed.length === 0
      ? 0
      : closed.reduce((acc, t) => acc + Number(t.plan_adherence ?? 0), 0) / closed.length;
    const revenge = closed.filter((t) => t.revenge_flag).length;

    const message = buildCoachingMessage({ winRate, totalPnl, avgPa, revenge, n: closed.length });

    // Must register before writeHead: a disconnect during DB query won't flip `aborted` otherwise.
    let aborted = false;
    req.raw.on('close', () => { aborted = true; });

    // SSE headers — disable Nagle so each token flushes immediately.
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Trace-Id': req.traceId,
    });

    const tokens = message.match(/\S+\s*/g) ?? [];

    for (let i = 0; i < tokens.length; i++) {
      if (aborted) break;
      reply.raw.write(`event: token\ndata: ${JSON.stringify({ token: tokens[i], index: i })}\n\n`);
      await new Promise((r) => setTimeout(r, 40));
    }

    if (!aborted) {
      reply.raw.write(`event: done\ndata: ${JSON.stringify({ fullMessage: message })}\n\n`);
    }
    reply.raw.end();

    // Fastify's onResponse hook does not fire on reply.raw writes — emit manually.
    logger.info({
      traceId: req.traceId,
      userId: req.user?.id ?? null,
      method: req.method,
      path: routePath(req),
      statusCode: aborted ? 499 : 200,
      latency: Math.round(reply.elapsedTime),
    }, 'request');
  });
}

function buildCoachingMessage({ winRate, totalPnl, avgPa, revenge, n }) {
  if (n === 0) {
    return 'No closed trades in this session yet — once you wrap a few, your debrief will surface the patterns to focus on.';
  }
  const parts = [];
  if (winRate >= 0.6) parts.push(`You showed strong selectivity today — ${Math.round(winRate * 100)}% of closed trades were winners.`);
  else if (winRate <= 0.3) parts.push(`Win rate landed at ${Math.round(winRate * 100)}% — worth reviewing whether your setups invalidated before entry.`);
  else parts.push(`A roughly even session at ${Math.round(winRate * 100)}% win rate.`);

  if (totalPnl > 0) parts.push(`P&L closed positive at ${totalPnl.toFixed(2)}.`);
  else if (totalPnl < 0) parts.push(`Session P&L was ${totalPnl.toFixed(2)} — protect tomorrow's capital and start small.`);

  if (avgPa >= 4) parts.push(`Plan adherence averaged ${avgPa.toFixed(1)}/5 — that discipline compounds.`);
  else if (avgPa > 0 && avgPa < 3) parts.push(`Plan adherence sat at ${avgPa.toFixed(1)}/5; the biggest unlock is probably journaling the rationale before each entry, not after.`);

  if (revenge > 0) parts.push(`We flagged ${revenge} revenge trade${revenge === 1 ? '' : 's'} — anxious entries within 90s of a loss. Consider a hard 5-minute cool-down rule.`);

  parts.push('Key takeaway for tomorrow: pick one of the above and write it on the screen.');
  return parts.join(' ');
}
