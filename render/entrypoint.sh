#!/bin/bash
# Boot order:
#   1. initdb (cold) → start postgres → wait healthy → ensure db exists
#   2. start redis → wait healthy
#   3. node migrate → node seed
#   4. node worker (background) + node api (foreground)
# Container exits if any of (api | worker | postgres | redis) dies.

set -euo pipefail

PG_PORT=${PG_PORT:-5432}
PG_HOST=127.0.0.1
WAIT_SECONDS=${WAIT_SECONDS:-30}

log() { printf '[boot] %s\n' "$*"; }

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  log "initializing postgres data dir at $PGDATA"
  mkdir -p "$PGDATA"
  chown -R postgres:postgres "$PGDATA"
  PWFILE=$(mktemp)
  printf '%s' "$POSTGRES_PASSWORD" > "$PWFILE"
  chown postgres:postgres "$PWFILE"
  su-exec postgres initdb -D "$PGDATA" \
    --username="$POSTGRES_USER" --pwfile="$PWFILE" --auth-host=md5 --auth-local=trust
  rm -f "$PWFILE"
  echo "host all all 127.0.0.1/32 md5" >> "$PGDATA/pg_hba.conf"
  echo "listen_addresses = 'localhost'" >> "$PGDATA/postgresql.conf"
  echo "max_connections = 100" >> "$PGDATA/postgresql.conf"
  echo "unix_socket_directories = '/run/postgresql'" >> "$PGDATA/postgresql.conf"
fi

log "starting postgres"
su-exec postgres pg_ctl -D "$PGDATA" -l /tmp/pg.log -o "-h $PG_HOST -p $PG_PORT" -w start

for _ in $(seq 1 "$WAIT_SECONDS"); do
  if su-exec postgres pg_isready -h "$PG_HOST" -p "$PG_PORT" -q; then break; fi
  sleep 1
done

# Use the local Unix socket (trust auth) for the bootstrap commands so we
# don't have to fight md5 over TCP for an idempotent createdb.
DB_EXISTS=$(su-exec postgres psql -h /run/postgresql -U "$POSTGRES_USER" -tAc \
  "SELECT 1 FROM pg_database WHERE datname='$POSTGRES_DB'" postgres || true)
if [ "$DB_EXISTS" != "1" ]; then
  log "creating database $POSTGRES_DB"
  su-exec postgres createdb -h /run/postgresql -U "$POSTGRES_USER" "$POSTGRES_DB"
fi

log "starting redis"
mkdir -p /var/lib/redis
redis-server --daemonize yes --dir /var/lib/redis --appendonly no \
  --bind 127.0.0.1 --port 6379 --logfile /tmp/redis.log

for _ in $(seq 1 "$WAIT_SECONDS"); do
  if redis-cli -h 127.0.0.1 -p 6379 ping > /dev/null 2>&1; then break; fi
  sleep 1
done

log "running migrations"
node /app/src/migrate.js
log "seeding"
node /app/src/seed.js

shutdown() {
  log "shutdown signal received"
  [ -n "${WORKER_PID:-}" ] && kill "$WORKER_PID" 2>/dev/null || true
  [ -n "${API_PID:-}" ] && kill "$API_PID" 2>/dev/null || true
  redis-cli -h 127.0.0.1 -p 6379 shutdown nosave 2>/dev/null || true
  su-exec postgres pg_ctl -D "$PGDATA" stop -m fast 2>/dev/null || true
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
redis-cli -h 127.0.0.1 -p 6379 shutdown nosave 2>/dev/null || true
su-exec postgres pg_ctl -D "$PGDATA" stop -m fast 2>/dev/null || true
exit $EXIT
