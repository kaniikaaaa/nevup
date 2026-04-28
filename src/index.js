import Fastify from 'fastify';
import { config } from './config.js';
import { logger } from './logger.js';
import { authPlugin } from './jwt.js';
import { ensureGroup, waitForReady } from './queue.js';
import { routePath } from './lib/http.js';
import tradesRoutes from './routes/trades.js';
import sessionsRoutes from './routes/sessions.js';
import usersRoutes from './routes/users.js';
import healthRoutes from './routes/health.js';
import reportsRoutes from './routes/reports.js';

const app = Fastify({
  logger: false,
  disableRequestLogging: true,
  bodyLimit: 256 * 1024,
});

// Per-request structured log: traceId, userId, latency, statusCode (per spec).
app.addHook('onResponse', async (req, reply) => {
  logger.info({
    traceId: req.traceId,
    userId: req.user?.id ?? null,
    method: req.method,
    path: routePath(req),
    statusCode: reply.statusCode,
    latency: Math.round(reply.elapsedTime),
  }, 'request');
});

app.setErrorHandler((err, req, reply) => {
  const status = err.statusCode || 500;
  logger.error({ traceId: req.traceId, err: err.message, status }, 'request error');
  reply.code(status).send({
    error: status === 500 ? 'INTERNAL' : (err.code || 'ERROR'),
    message: status === 500 ? 'Internal server error' : err.message,
    traceId: req.traceId,
  });
});

authPlugin(app);

await app.register(tradesRoutes, { prefix: '' });
await app.register(sessionsRoutes, { prefix: '' });
await app.register(usersRoutes, { prefix: '' });
await app.register(healthRoutes, { prefix: '' });
await app.register(reportsRoutes, { prefix: '' });

// Ensure consumer group exists so XREADGROUP in the worker doesn't fail cold.
try {
  await waitForReady(5_000);
  await ensureGroup();
} catch (err) {
  logger.warn({ err: err.message }, 'could not ensure consumer group on startup');
}

const close = async (signal) => {
  logger.info({ signal }, 'shutting down');
  try { await app.close(); } catch (err) {
    logger.error({ err: err.message }, 'error during shutdown');
  }
  process.exit(0);
};
process.on('SIGTERM', () => close('SIGTERM'));
process.on('SIGINT', () => close('SIGINT'));

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
  logger.info({ port: config.port }, 'API listening');
} catch (err) {
  logger.error({ err: err.message }, 'failed to bind listener');
  await app.close().catch(() => {});
  process.exit(1);
}
