#!/bin/bash
# Render-managed deployment entrypoint:
#   1. node migrate (idempotent)
#   2. node seed (idempotent — skips if trades already exist)
#   3. node worker (background) + node api (foreground via wait -n)
# Container exits if either child dies; Render restarts.

set -euo pipefail

log() { printf '[boot] %s\n' "$*"; }

log "running migrations"
node /app/src/migrate.js

log "seeding"
node /app/src/seed.js

shutdown() {
  log "shutdown signal received"
  [ -n "${WORKER_PID:-}" ] && kill "$WORKER_PID" 2>/dev/null || true
  [ -n "${API_PID:-}" ] && kill "$API_PID" 2>/dev/null || true
  exit 0
}
trap shutdown SIGTERM SIGINT

log "starting worker"
node /app/src/worker/index.js &
WORKER_PID=$!

log "starting api on :$PORT"
node /app/src/index.js &
API_PID=$!

wait -n "$WORKER_PID" "$API_PID"
EXIT=$?
log "child exited with $EXIT — tearing down"
kill "$WORKER_PID" "$API_PID" 2>/dev/null || true
exit $EXIT
