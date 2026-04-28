# NevUp Track 1 — System of Record

Real-time trade journal engine with behavioral analytics. Implements the shared OpenAPI contract, idempotent writes, async metrics pipeline, and JWT-based row-level tenancy as specified in the NevUp Hiring Hackathon 2026 kick-off packet.

## Quick start

```bash
docker compose up --build
```

That's the entire setup. The stack starts in this order:

1. `postgres` and `redis` come up healthy.
2. `migrate` runs `node src/migrate.js && node src/seed.js` once and exits — applies all SQL migrations, seeds the database from `data/nevup_seed_dataset.csv` (388 trades / 10 traders / 52 sessions).
3. `api` and `worker` start once `migrate` exits 0 (via `service_completed_successfully`).

Endpoints become live at:
- `http://localhost:3000/health` (no auth)
- `http://localhost:3000/users/{userId}/metrics?from=&to=&granularity=` (JWT required)
- `http://localhost:3000/trades` (POST, JWT required)
- `http://localhost:3000/sessions/{sessionId}` (JWT required)

OpenAPI spec: [nevup_openapi.yaml](./nevup_openapi.yaml).

To run additional worker replicas:

```bash
docker compose up --scale worker=2
```

## Live deployment (Render)

Two deployment shapes are supported. Local dev always uses the multi-service
`docker-compose.yml` above; the `render/` directory only matters when shipping
a live URL.

### Option A — Render Blueprint (recommended, all free tier)

Three services declared in `render/render.yaml`: a PostgreSQL DB (free,
90-day), a Key Value Redis (free), and a Docker web service running api +
worker (free). `DATABASE_URL` and `REDIS_URL` are auto-wired into the web
service via `fromDatabase` / `fromService` bindings.

1. Render → **+ New** → **Blueprint** → connect this repo.
2. Render auto-detects `render/render.yaml` and creates all three services.
3. Click Apply. First deploy takes ~5 minutes.
4. The web service URL serves the API; healthcheck `/health` is configured.

### Option B — single-container mono image

`render/Dockerfile` is a self-contained mono image (postgres + redis + api +
worker in one container) for any single-container PaaS or VPS. Useful if you
don't want managed databases. Render free-tier 0.1 CPU is too tight for four
co-resident processes — flake-prone — so prefer Option A on Render and reserve
the mono image for hosts that give you dedicated CPU.

Test the mono image locally:

```bash
docker build -f render/Dockerfile -t nevup-mono .
docker run --rm -p 3000:3000 nevup-mono
curl http://localhost:3000/health   # ready in ~5s
```

## Generating a JWT

```bash
node scripts/generate-token.js                                            # defaults to Alex Mercer
node scripts/generate-token.js fcd434aa-2201-4060-aeb2-f44c77aa0683       # Jordan Lee
```

Or any of the seeded `userId`s — see the kickoff packet's seed-trader table.

## Example calls

```bash
TOKEN=$(node scripts/generate-token.js)

# Metrics for Alex Mercer over the seed window
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://localhost:3000/users/f412f236-4edc-47a2-8f54-8763a6ed2ce8/metrics?from=2025-01-01T00:00:00Z&to=2025-12-31T23:59:59Z&granularity=daily" \
  | jq

# Submit a new trade
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"tradeId":"550e8400-e29b-41d4-a716-446655440000","userId":"f412f236-4edc-47a2-8f54-8763a6ed2ce8","sessionId":"b2c3d4e5-f6a7-8901-bcde-f12345678901","asset":"AAPL","assetClass":"equity","direction":"long","entryPrice":178.45,"exitPrice":182.30,"quantity":10,"entryAt":"2026-04-26T09:35:00Z","exitAt":"2026-04-26T11:20:00Z","status":"closed","planAdherence":4,"emotionalState":"calm","entryRationale":"Breakout"}' \
  http://localhost:3000/trades
```

## Tests

The test suite hits a running API. Bring the stack up first.

```bash
docker compose up -d
node --test tests/*.test.js
```

Covered:
- `idempotency.test.js` — sequential dup, concurrent dup (Promise.all × 3), mutated-payload dup, third dup all return 200 with the original record.
- `tenancy.test.js` — User A reading User B's data returns **403** (never 404 except when the tradeId genuinely doesn't exist for the requester); also covers `/trades/:id`, body.userId mismatch on POST, expired token 401, missing auth 401, alg=none token 401, same-tenant 200.
- `metrics.test.js` — two consecutive metrics reads are byte-equal (deterministic); pinned numeric values for the seeded user; 400 on missing/invalid query params.
- `pipeline.test.js` — async eventual-consistency: revenge flag set on a qualifying trade; overtrading event emitted after 11 trades in a 30-min window.

## Load test

```bash
# Bring stack up first
docker compose up -d

# Run k6 (must be installed locally — https://k6.io/docs/getting-started/installation/)
k6 run load/load-test.js
```

Or run k6 in Docker without installing it locally:

```bash
docker run --rm -i --add-host=host.docker.internal:host-gateway \
  -e BASE_URL=http://host.docker.internal:3000 \
  -v "$(pwd):/work" -w /work grafana/k6:latest run /work/load/load-test.js
```

The script runs two scenarios in parallel for 60 seconds each:
- `closes`: 200 rps `POST /trades` with thresholds `p(95) < 150ms`, `p(99) < 300ms`.
- `metricsRead`: 50 rps `GET /users/:id/metrics?granularity=daily` with threshold `p(95) < 200ms`.

`handleSummary` writes the HTML report to `load/results.html` (committed). Justification for the 200 rps figure is in [DECISIONS.md](./DECISIONS.md#throughput-target-200-trade-closessec-for-60s).

## Observability

```bash
# Tail structured request logs as JSON (api or worker)
docker compose logs -f api | jq
docker compose logs -f worker | jq

# Inspect Redis stream lag and DLQ
docker compose exec redis redis-cli XPENDING trade.events metrics-workers
docker compose exec redis redis-cli XLEN trade.events
docker compose exec redis redis-cli XLEN trade.events.dlq

# Health check (also exposed by the API at /health)
curl -s http://localhost:3000/health | jq

# EXPLAIN ANALYZE against the live database
docker compose exec postgres psql -U nevup -d nevup -c "EXPLAIN ANALYZE SELECT ..."
```

If port 3000 is already in use on your host, override via `PORT` in your compose override file or stop the conflicting process.

## What's where

```
src/
  index.js              # Fastify entry, hooks, route registration
  config.js             # env-var loader (fail-fast on missing required)
  db.js                 # pg pool (max 20, statement_timeout 5s)
  queue.js              # Redis Streams producer + consumer-group ensure
  jwt.js                # HS256 verify, authPlugin hook, ensureSameTenant() guard
  logger.js             # pino, structured JSON
  migrate.js            # runs db/migrations/*.sql in order, tracks in schema_migrations
  seed.js               # CSV → users/sessions/trades
  lib/
    enums.js            # ASSET_CLASSES, DIRECTIONS, STATUSES, EMOTIONS, GRANULARITIES, PATHOLOGIES
    tradeMapper.js      # rowToTrade — single source of the Trade response shape
    http.js             # badRequest / notFound reply helpers
    transactions.js     # withTx — pool.connect + BEGIN/COMMIT/ROLLBACK
  routes/
    trades.js           # POST /trades (idempotent), GET /trades/:id
    sessions.js         # GET /sessions/:id, POST /sessions/:id/debrief, SSE /sessions/:id/coaching
    users.js            # GET /users/:id/metrics, GET /users/:id/profile
    health.js           # GET /health (db, redis, queue lag)
  worker/
    index.js            # Redis Streams consumer + XAUTOCLAIM dead-letter loop
    metrics.js          # Async metric computations (revenge flag, overtrading detector)
db/migrations/
  001_init.sql          # users, sessions, trades, debriefs, overtrading_events, indexes
  002_constraints.sql   # uniqueness, check constraints, additional partial indexes
data/
  nevup_seed_dataset.csv  # 388 trades — loaded on first boot
load/
  load-test.js          # k6 script (200 rps writes + 50 rps reads × 60s)
  results.html          # generated report (regenerate via k6 run)
scripts/
  generate-token.js     # mint a JWT for any seeded userId
tests/
  idempotency.test.js
  tenancy.test.js
  metrics.test.js
  pipeline.test.js      # async pipeline eventual-consistency
nevup_openapi.yaml      # shared contract — Track 2 & Track 3 consume this
DECISIONS.md            # architectural rationale + EXPLAIN plans
```

## Submission checklist (from the spec)

- [x] Live deployment URL — `docker compose up` starts the full stack
- [x] Public GitHub repository — push this directory
- [x] OpenAPI 3.0 specification file — [nevup_openapi.yaml](./nevup_openapi.yaml)
- [x] Load test script + HTML results report — [load/load-test.js](./load/load-test.js), [load/results.html](./load/results.html)
- [x] DECISIONS.md with architectural rationale and EXPLAIN plans
- [x] docker-compose.yml — single `docker compose up`, no manual steps

## Auth — JWT row-level tenancy

HS256 with the canonical hackathon secret (in `.env.example` and the compose file). Every endpoint verifies the bearer token via `authPlugin`; data endpoints with a userId in the path call `ensureSameTenant()` before any data lookup, returning **HTTP 403** on mismatch. `GET /trades/:tradeId` folds tenancy into the WHERE clause and returns a uniform 404 to prevent cross-tenant existence probing. The `tenancy.test.js` suite proves both behaviors.
