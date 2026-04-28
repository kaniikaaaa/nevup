import { checkDb } from '../db.js';
import { checkRedis, queueLag } from '../queue.js';

export default async function (app) {
  app.get('/health', { config: { public: true } }, async (req, reply) => {
    const [db, rd, lag] = await Promise.all([checkDb(), checkRedis(), queueLag()]);
    const ok = db && rd;
    reply.code(ok ? 200 : 503).send({
      status: ok ? 'ok' : 'degraded',
      dbConnection: db ? 'connected' : 'disconnected',
      redisConnection: rd ? 'connected' : 'disconnected',
      queueLag: lag,
      timestamp: new Date().toISOString(),
    });
  });
}
