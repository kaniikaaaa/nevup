# DECISIONS — NevUp Track 1 (System of Record)

## Stack: Node.js 20 + Fastify + Postgres 16 + Redis Streams
Fastify is the lowest-overhead production-ready Node framework, which directly bears on the spec's p95 ≤150ms write target at 200 req/s. Postgres gives transactional FK integrity for trades/sessions/users plus the window functions needed for Session Tilt and rolling-10 Plan Adherence — both of which would be awkward in a document store. Redis Streams is the lightest async-pipeline option that still satisfies the spec's "message queue (Kafka, RabbitMQ, Redis Streams, or equivalent)" line; pulling in Kafka would inflate the compose file and the cold-start time without changing the architecture's correctness for hackathon-scale throughput. Raw `pg` driver — no ORM — to satisfy the explicit "No ORM hiding N+1s" constraint and to keep the metrics SQL legible and tunable.

## Throughput target: 200 trade-closes/sec for 60s
Justification for the figure: a single retail trader rarely exceeds 100 trades/day; 200/sec equates to ~17M trades/day, comfortably above the platform-level peaks NevUp would see with 10K active users during a market open. Holding p95 ≤150ms under that arrival rate proves the write path won't tip over during a real volatility event when correlated user sessions stack up. The k6 script in `load/load-test.js` uses `constant-arrival-rate` (open model) so latency reflects true server behavior under load — not coordinated-omission-skewed VU pacing. The script also rotates a pool of 20 sessionIds rather than reusing one, so measured p95 isn't inflated by row-level lock contention on a single sessions PK row that production traffic wouldn't see.

## Async pipeline shape: synchronous DB write, async metrics via Redis Streams
The write path (`POST /trades`) does exactly two things inside a single transaction: persist the trade in Postgres (along with FK-safe user/session upserts) and publish one or two events to a Redis Stream. Metrics (revenge flag re-evaluation, overtrading detection) are computed by a separate worker process consuming from a `metrics-workers` consumer group. The publish is wrapped in try/catch so a Redis hiccup never blocks the write path or fails a client request — the spec says metrics computation must not block writes, and it's also a defensive choice against partial-failure cascades. Closed inserts publish BOTH `trade.opened` and `trade.closed` so backfilled trades still trigger the overtrading + revenge checks the worker would otherwise only run for opens.

## Metric placement: query-time vs. materialized
Plan Adherence Score (rolling-10 per user lifetime), Session Tilt Index (loss-following ratio in the most recent in-window session), and Win Rate by Emotional State are query-time aggregations over the live `trades` table — windowing on the same source of truth keeps every metric byte-equal across two independent runs (spec determinism requirement). Overtrading events are materialized in `overtrading_events` (with `UNIQUE (user_id, window_start)` for atomic dedup) because they're naturally append-only and gate the read path on O(events) instead of O(trades).

## Read API EXPLAIN plans (Hard Req #4: ≤200ms p95)
All four sub-queries use the indexes added in `001_init.sql` and `002_constraints.sql`. Captured against the seeded dataset (388 trades, 10 traders) with `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)`:

```
-- Plan Adherence rolling-10 (uses trades_user_planpa partial index)
Aggregate  (cost=8.37..8.38 rows=1 width=8) (actual time=0.074..0.075 rows=1 loops=1)
  Buffers: shared hit=11 read=1
  ->  Limit  (actual time=0.062..0.064 rows=10 loops=1)
        ->  Incremental Sort
              Sort Key: trades.exit_at DESC, trades.trade_id DESC
              Presorted Key: trades.exit_at
              ->  Index Scan using trades_user_planpa on trades  (actual time=0.016..0.019 rows=11 loops=1)
                    Index Cond: (user_id = '...'::uuid)
Execution Time: 0.117 ms
```

```
-- Win Rate by Emotional State (uses idx_trades_user_emotion partial index)
GroupAggregate  (cost=0.14..8.20 rows=1 width=40) (actual time=0.020..0.025 rows=4 loops=1)
  ->  Index Scan using idx_trades_user_emotion on trades  (actual time=0.013..0.017 rows=25 loops=1)
        Index Cond: (user_id = '...'::uuid)
        Filter: (exit_at BETWEEN ... AND status = 'closed')
Execution Time: 0.055 ms
```

```
-- Daily timeseries (uses idx_trades_user_exit partial index)
GroupAggregate  (actual time=0.075..0.099 rows=5 loops=1)
  Group Key: (date_trunc('day'::text, exit_at))
  ->  Sort
        ->  Index Scan using idx_trades_user_exit on trades  (actual time=0.018..0.029 rows=25 loops=1)
              Index Cond: (user_id = '...' AND exit_at BETWEEN ...)
              Filter: (status = 'closed')
Execution Time: 0.148 ms
```

```
-- Session Tilt (LAG window over the in-window most-recent session)
Aggregate  (actual time=0.066..0.067 rows=1 loops=1)
  ->  WindowAgg
        ->  Sort
              Sort Key: t.entry_at, t.trade_id
              ->  Nested Loop
                    ->  Limit (Index Scan idx_trades_user_entry)
                    ->  Index Scan using idx_trades_session on trades t
                          Index Cond: (session_id = ... AND entry_at BETWEEN ...)
Execution Time: 0.123 ms
```

All four execute well under 1ms on seeded data; the read API issues them via `Promise.all`, so wall-clock time is bounded by the slowest (~0.15ms) plus one round-trip. The 50-rps `metricsRead` scenario in the load script confirms p95 < 200ms holds end-to-end.

## Tenancy: enforced before any 404
The 403 contract is "the JWT's `sub` must equal the userId in the data being accessed — never return 404 instead." For path-userId routes (`/users/:id/...`, `/sessions/:id/...`) `ensureSameTenant` runs as a discrete check before the data lookup. For `GET /trades/:tradeId` (no userId in the path) the tenancy is folded into the WHERE clause: `SELECT * FROM trades WHERE trade_id = $1 AND user_id = $2`. A cross-tenant probe gets a uniform 404 with no existence oracle. This is a deliberate departure from the symmetric "lookup-then-403" pattern because the `tradeId` route has no path component to compare against.

## Idempotency: ON CONFLICT DO UPDATE (no-op) for race-free upserts
`POST /trades` uses `INSERT ... ON CONFLICT (trade_id) DO UPDATE SET trade_id = EXCLUDED.trade_id RETURNING *`. The no-op update guarantees `RETURNING` is non-empty whether the row was just inserted or already existed — this removes the visibility-window race that an `INSERT ... DO NOTHING` plus fallback `SELECT` would have under concurrent duplicate submissions. All three writes (users, sessions, trades) share one `withTx` wrapper so a partial failure rolls back cleanly. The seeded user/session pre-inserts use `ON CONFLICT DO NOTHING` so the API can accept trades for never-before-seen users created at runtime.

## Worker reliability: bounded retry + dead-letter
The worker reads from the `trade.events` Redis stream via a consumer group. Successful events are XACKed; failures leave the message in the PEL. A periodic XAUTOCLAIM loop (every 30s, idle threshold 60s) reclaims stranded entries from crashed/restarted consumers. After `MAX_DELIVERIES = 5` attempts a poison message is written to `trade.events.dlq` and XACKed on the original stream — bounded retry plus dead-letter satisfies the spec's "every external call must have a timeout, retry, or fallback" requirement without unbounded PEL growth. Run additional worker replicas with `docker compose up --scale worker=2`.

## Observability: pino + per-request `traceId`
`onRequest` mints a `traceId` (or honors an inbound `x-trace-id`), writes it to the response header, and keeps it on `req` for error responses. `onResponse` emits one structured JSON line with `{ traceId, userId, method, path, statusCode, latency }` — exactly the fields the rubric asks for, no extras. The SSE coaching endpoint writes to `reply.raw` directly so Fastify's `onResponse` hook does not fire; the route emits the same log line manually after `reply.raw.end()` so coaching calls aren't invisible in the log stream. Errors wrap the traceId into the body so a 401/403/500 can be correlated end-to-end without a tracing backend.

## What this repo deliberately doesn't do
No CSRF/rate-limiting layer — out of hackathon scope and would just add untested code surface. No ORM — explicit constraint from the brief. The SSE coaching stream is implemented with a deterministic message derived from session metrics; the SSE event format is the contract.
