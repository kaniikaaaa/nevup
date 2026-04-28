-- Atomic dedup for the worker's overtrading detector.
ALTER TABLE overtrading_events
    ADD CONSTRAINT uq_overtrading_user_window UNIQUE (user_id, window_start);

-- Closed trades must have an outcome — silently-null outcomes corrupt
-- win-rate, plan-adherence, and tilt aggregates.
ALTER TABLE trades
    ADD CONSTRAINT chk_closed_outcome
        CHECK (status <> 'closed' OR outcome IS NOT NULL);

-- Spec says decimal(18,8) for prices, quantity, and pnl — pnl drifted to (20,8).
ALTER TABLE trades ALTER COLUMN pnl TYPE NUMERIC(18,8);

-- Hot-path index for win-rate-by-emotional-state in the metrics endpoint.
CREATE INDEX IF NOT EXISTS trades_user_status_exit
    ON trades(user_id, status, exit_at DESC)
    WHERE emotional_state IS NOT NULL;

-- Hot-path index for the rolling-10 plan-adherence query.
CREATE INDEX IF NOT EXISTS trades_user_planpa
    ON trades(user_id, exit_at DESC)
    WHERE status = 'closed' AND plan_adherence IS NOT NULL;

-- Drop the unused materialized counter — the metrics endpoint re-derives
-- from `trades` directly with date-range filtering, making this table
-- dead weight that drifts on event replay.
DROP TABLE IF EXISTS user_emotion_winrate;
