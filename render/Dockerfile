# Mono image for Render: postgres + redis + api + worker in one container.
# Local dev still uses the multi-service docker-compose at the repo root —
# this image exists only so Render (or any single-container PaaS) gets a
# self-contained URL to point reviewers at.

FROM node:20-alpine

RUN apk add --no-cache \
    postgresql16 \
    postgresql16-contrib \
    redis \
    bash \
    su-exec \
 && mkdir -p /var/lib/postgresql/data /run/postgresql /var/lib/redis \
 && chown -R postgres:postgres /var/lib/postgresql /run/postgresql

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .
COPY render/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

ENV NODE_ENV=production \
    LOG_LEVEL=info \
    PGDATA=/var/lib/postgresql/data \
    POSTGRES_USER=nevup \
    POSTGRES_PASSWORD=nevup \
    POSTGRES_DB=nevup \
    DATABASE_URL=postgres://nevup:nevup@127.0.0.1:5432/nevup \
    REDIS_URL=redis://127.0.0.1:6379 \
    JWT_SECRET=97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02 \
    TRADE_EVENTS_STREAM=trade.events \
    CONSUMER_GROUP=metrics-workers \
    SEED_FILE=/app/data/nevup_seed_dataset.csv \
    SEED_ON_START=true \
    PORT=3000

EXPOSE 3000

CMD ["/usr/local/bin/entrypoint.sh"]
