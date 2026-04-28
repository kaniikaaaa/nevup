CREATE TABLE IF NOT EXISTS users (
    user_id      UUID PRIMARY KEY,
    name         TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id   UUID PRIMARY KEY,
    user_id      UUID NOT NULL REFERENCES users(user_id),
    started_at   TIMESTAMPTZ NOT NULL,
    notes        TEXT,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, started_at DESC);

CREATE TABLE IF NOT EXISTS trades (
    trade_id          UUID PRIMARY KEY,
    user_id           UUID NOT NULL REFERENCES users(user_id),
    session_id        UUID NOT NULL REFERENCES sessions(session_id),
    asset             TEXT NOT NULL,
    asset_class       TEXT NOT NULL CHECK (asset_class IN ('equity','crypto','forex')),
    direction         TEXT NOT NULL CHECK (direction IN ('long','short')),
    entry_price       NUMERIC(18,8) NOT NULL,
    exit_price        NUMERIC(18,8),
    quantity          NUMERIC(18,8) NOT NULL,
    entry_at          TIMESTAMPTZ NOT NULL,
    exit_at           TIMESTAMPTZ,
    status            TEXT NOT NULL CHECK (status IN ('open','closed','cancelled')),
    plan_adherence    SMALLINT CHECK (plan_adherence BETWEEN 1 AND 5),
    emotional_state   TEXT CHECK (emotional_state IN ('calm','anxious','greedy','fearful','neutral')),
    entry_rationale   TEXT,
    outcome           TEXT CHECK (outcome IN ('win','loss')),
    pnl               NUMERIC(20,8),
    revenge_flag      BOOLEAN NOT NULL DEFAULT false,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Hot read paths for the metrics endpoint and worker
CREATE INDEX IF NOT EXISTS idx_trades_user_entry      ON trades(user_id, entry_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_user_exit       ON trades(user_id, exit_at DESC) WHERE exit_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_trades_session         ON trades(session_id, entry_at);
CREATE INDEX IF NOT EXISTS idx_trades_user_emotion    ON trades(user_id, emotional_state) WHERE emotional_state IS NOT NULL;

CREATE TABLE IF NOT EXISTS debriefs (
    debrief_id              UUID PRIMARY KEY,
    session_id              UUID NOT NULL REFERENCES sessions(session_id),
    user_id                 UUID NOT NULL REFERENCES users(user_id),
    overall_mood            TEXT NOT NULL CHECK (overall_mood IN ('calm','anxious','greedy','fearful','neutral')),
    key_mistake             TEXT,
    key_lesson              TEXT,
    plan_adherence_rating   SMALLINT NOT NULL CHECK (plan_adherence_rating BETWEEN 1 AND 5),
    will_review_tomorrow    BOOLEAN NOT NULL DEFAULT false,
    saved_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_debriefs_session ON debriefs(session_id);

-- Per-user rolling counters maintained by the async worker
CREATE TABLE IF NOT EXISTS user_emotion_winrate (
    user_id          UUID NOT NULL,
    emotional_state  TEXT NOT NULL,
    wins             INTEGER NOT NULL DEFAULT 0,
    losses           INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, emotional_state)
);

CREATE TABLE IF NOT EXISTS overtrading_events (
    event_id    BIGSERIAL PRIMARY KEY,
    user_id     UUID NOT NULL,
    detected_at TIMESTAMPTZ NOT NULL,
    trade_count INTEGER NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    window_end   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_overtrading_user_time ON overtrading_events(user_id, detected_at DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
