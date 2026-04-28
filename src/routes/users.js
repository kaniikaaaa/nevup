import { pool } from '../db.js';
import { ensureSameTenant, UUID_RE } from '../jwt.js';
import { iso } from '../lib/tradeMapper.js';
import { GRANULARITIES } from '../lib/enums.js';
import { badRequest, notFound } from '../lib/http.js';

const TRUNC_BY_GRANULARITY = { hourly: 'hour', daily: 'day' };
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.Z+-]+)?$/;

export default async function (app) {
  app.get('/users/:userId/metrics', async (req, reply) => {
    const { userId } = req.params;
    const { from, to, granularity } = req.query;
    if (!UUID_RE.test(userId)) return badRequest(reply, req.traceId, 'userId must be a UUID');
    if (!from || !to || !granularity) {
      return badRequest(reply, req.traceId, 'from, to, granularity are required');
    }
    if (!ISO_DATETIME_RE.test(from) || !ISO_DATETIME_RE.test(to)) {
      return badRequest(reply, req.traceId, 'from and to must be ISO 8601 date-times');
    }
    if (!GRANULARITIES.has(granularity)) {
      return badRequest(reply, req.traceId, 'granularity must be hourly|daily|rolling30d');
    }
    if (!ensureSameTenant(req, reply, userId)) return;

    // Per spec: rolling-10 is lifetime, not scoped to from/to.
    // Tiebreaker on trade_id keeps results deterministic on shared exit_at.
    const planSql = `
      WITH recent AS (
        SELECT plan_adherence
        FROM trades
        WHERE user_id = $1
          AND status = 'closed'
          AND plan_adherence IS NOT NULL
        ORDER BY exit_at DESC, trade_id DESC
        LIMIT 10
      )
      SELECT AVG(plan_adherence)::float AS avg_pa FROM recent`;

    // Session tilt — most-recent session in window: (loss-following trades) / (total).
    // The inner CTE re-applies the window so tilt is consistent with the declared range.
    const tiltSql = `
      WITH last_session AS (
        SELECT session_id
        FROM trades
        WHERE user_id = $1 AND entry_at BETWEEN $2 AND $3
        ORDER BY entry_at DESC, trade_id DESC LIMIT 1
      ),
      ordered AS (
        SELECT t.outcome,
               LAG(t.outcome) OVER (ORDER BY t.entry_at, t.trade_id) AS prev_outcome
        FROM trades t JOIN last_session ls ON t.session_id = ls.session_id
        WHERE t.status = 'closed'
          AND t.entry_at BETWEEN $2 AND $3
      )
      SELECT
        COUNT(*)::float AS total,
        COUNT(*) FILTER (WHERE prev_outcome = 'loss')::float AS loss_following
      FROM ordered`;

    // Win rate by emotional state (in window).
    const emoSql = `
      SELECT emotional_state,
             COUNT(*) FILTER (WHERE outcome = 'win')::int  AS wins,
             COUNT(*) FILTER (WHERE outcome = 'loss')::int AS losses
      FROM trades
      WHERE user_id = $1 AND status = 'closed'
        AND emotional_state IS NOT NULL
        AND exit_at BETWEEN $2 AND $3
      GROUP BY emotional_state`;

    const revengeSql = `
      SELECT COUNT(*)::int AS n FROM trades
      WHERE user_id = $1 AND revenge_flag = true
        AND entry_at BETWEEN $2 AND $3`;

    const overSql = `
      SELECT COUNT(*)::int AS n FROM overtrading_events
      WHERE user_id = $1 AND detected_at BETWEEN $2 AND $3`;

    const [planRes, tiltRes, emoRes, revengeRes, overRes] = await Promise.all([
      pool.query(planSql, [userId]),
      pool.query(tiltSql, [userId, from, to]),
      pool.query(emoSql, [userId, from, to]),
      pool.query(revengeSql, [userId, from, to]),
      pool.query(overSql, [userId, from, to]),
    ]);

    const planAdherenceScore = planRes.rows[0].avg_pa ?? 0;

    const tiltRow = tiltRes.rows[0];
    const sessionTiltIndex = Number(tiltRow.total) === 0
      ? 0
      : Number((tiltRow.loss_following / tiltRow.total).toFixed(4));

    const winRateByEmotionalState = {};
    for (const row of emoRes.rows) {
      const total = row.wins + row.losses;
      winRateByEmotionalState[row.emotional_state] = {
        wins: row.wins,
        losses: row.losses,
        winRate: total === 0 ? 0 : Number((row.wins / total).toFixed(4)),
      };
    }

    // `trunc` is validated against the GRANULARITIES whitelist — safe to interpolate.
    let timeseries = [];
    if (granularity === 'rolling30d') {
      const r = await pool.query(
        `SELECT
           COUNT(*)::int AS trade_count,
           COALESCE(AVG(CASE WHEN outcome = 'win' THEN 1.0 ELSE 0.0 END), 0)::float AS win_rate,
           COALESCE(SUM(pnl), 0)::float AS pnl,
           COALESCE(AVG(plan_adherence), 0)::float AS avg_pa
         FROM trades
         WHERE user_id = $1 AND status = 'closed' AND exit_at BETWEEN $2 AND $3`,
        [userId, from, to]
      );
      timeseries = [{
        bucket: from,
        tradeCount: r.rows[0].trade_count,
        winRate: Number(r.rows[0].win_rate.toFixed(4)),
        pnl: Number(r.rows[0].pnl.toFixed(2)),
        avgPlanAdherence: Number(r.rows[0].avg_pa.toFixed(2)),
      }];
    } else {
      const trunc = TRUNC_BY_GRANULARITY[granularity];
      const r = await pool.query(
        `SELECT
           date_trunc('${trunc}', exit_at) AS bucket,
           COUNT(*)::int AS trade_count,
           AVG(CASE WHEN outcome = 'win' THEN 1.0 ELSE 0.0 END)::float AS win_rate,
           COALESCE(SUM(pnl), 0)::float AS pnl,
           COALESCE(AVG(plan_adherence), 0)::float AS avg_pa
         FROM trades
         WHERE user_id = $1 AND status = 'closed' AND exit_at BETWEEN $2 AND $3
         GROUP BY 1 ORDER BY 1`,
        [userId, from, to]
      );
      timeseries = r.rows.map((b) => ({
        bucket: iso(b.bucket),
        tradeCount: b.trade_count,
        winRate: Number((b.win_rate ?? 0).toFixed(4)),
        pnl: Number((b.pnl ?? 0).toFixed(2)),
        avgPlanAdherence: Number((b.avg_pa ?? 0).toFixed(2)),
      }));
    }

    reply.send({
      userId,
      granularity,
      from,
      to,
      planAdherenceScore: Number(planAdherenceScore.toFixed(2)),
      sessionTiltIndex,
      winRateByEmotionalState,
      revengeTrades: revengeRes.rows[0].n,
      overtradingEvents: overRes.rows[0].n,
      timeseries,
    });
  });

  app.get('/users/:userId/profile', async (req, reply) => {
    const { userId } = req.params;
    if (!UUID_RE.test(userId)) return badRequest(reply, req.traceId, 'userId must be a UUID');
    if (!ensureSameTenant(req, reply, userId)) return;

    const userRes = await pool.query('SELECT name FROM users WHERE user_id = $1', [userId]);
    if (userRes.rowCount === 0) {
      return notFound(reply, req.traceId, 'User not found.');
    }

    // Pathology hints from the data itself (purely descriptive, never claimed without evidence).
    const revengeRes = await pool.query(
      `SELECT COUNT(*)::int AS n FROM trades WHERE user_id = $1 AND revenge_flag = true`,
      [userId]
    );
    const dominant = [];
    if (revengeRes.rows[0].n > 0) {
      const ev = await pool.query(
        `SELECT trade_id, session_id FROM trades
         WHERE user_id = $1 AND revenge_flag = true
         ORDER BY entry_at ASC LIMIT 5`,
        [userId]
      );
      dominant.push({
        pathology: 'revenge_trading',
        confidence: Math.min(1, revengeRes.rows[0].n / 5),
        evidenceSessions: [...new Set(ev.rows.map((r) => r.session_id))],
        evidenceTrades: ev.rows.map((r) => r.trade_id),
      });
    }

    // Peak window: hour-of-day with highest closed-trade win rate (min 3 trades).
    const peak = await pool.query(
      `SELECT EXTRACT(HOUR FROM entry_at AT TIME ZONE 'UTC')::int AS hr,
              COUNT(*)::int AS n,
              AVG(CASE WHEN outcome = 'win' THEN 1.0 ELSE 0.0 END)::float AS wr
       FROM trades WHERE user_id = $1 AND status = 'closed'
       GROUP BY 1 HAVING COUNT(*) >= 3 ORDER BY wr DESC LIMIT 1`,
      [userId]
    );

    reply.send({
      userId,
      generatedAt: new Date().toISOString(),
      dominantPathologies: dominant,
      strengths: [],
      peakPerformanceWindow: peak.rowCount === 0 ? null : {
        startHour: peak.rows[0].hr,
        endHour: peak.rows[0].hr + 1,
        winRate: Number((peak.rows[0].wr ?? 0).toFixed(4)),
      },
    });
  });
}
