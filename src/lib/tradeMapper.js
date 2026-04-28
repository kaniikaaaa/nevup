/**
 * @typedef {object} Trade
 * @property {string} tradeId
 * @property {string} userId
 * @property {string} sessionId
 * @property {string} asset
 * @property {'equity'|'crypto'|'forex'} assetClass
 * @property {'long'|'short'} direction
 * @property {number} entryPrice
 * @property {number|null} exitPrice
 * @property {number} quantity
 * @property {string} entryAt        ISO-8601 UTC
 * @property {string|null} exitAt    ISO-8601 UTC | null
 * @property {'open'|'closed'|'cancelled'} status
 * @property {number|null} planAdherence  1..5 | null
 * @property {'calm'|'anxious'|'greedy'|'fearful'|'neutral'|null} emotionalState
 * @property {string|null} entryRationale
 * @property {'win'|'loss'|null} outcome
 * @property {number|null} pnl
 * @property {boolean} revengeFlag
 * @property {string} createdAt
 * @property {string} updatedAt
 */

export const iso = (v) => (v == null ? null : (v instanceof Date ? v.toISOString() : v));

/** @returns {Trade} */
export function rowToTrade(r) {
  return {
    tradeId: r.trade_id,
    userId: r.user_id,
    sessionId: r.session_id,
    asset: r.asset,
    assetClass: r.asset_class,
    direction: r.direction,
    entryPrice: Number(r.entry_price),
    exitPrice: r.exit_price === null ? null : Number(r.exit_price),
    quantity: Number(r.quantity),
    entryAt: iso(r.entry_at),
    exitAt: iso(r.exit_at),
    status: r.status,
    planAdherence: r.plan_adherence,
    emotionalState: r.emotional_state,
    entryRationale: r.entry_rationale,
    outcome: r.outcome,
    pnl: r.pnl === null ? null : Number(r.pnl),
    revengeFlag: r.revenge_flag,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}
