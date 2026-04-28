import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function verifyToken(token) {
  return jwt.verify(token, config.jwtSecret, {
    algorithms: ['HS256'],
    clockTolerance: 0,
  });
}

export function authPlugin(app) {
  app.addHook('onRequest', async (req, reply) => {
    req.traceId = req.headers['x-trace-id'] || randomUUID();
    reply.header('x-trace-id', req.traceId);

    if (req.routeOptions?.config?.public) return;

    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Bearer ')) {
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: 'Missing Authorization header.',
        traceId: req.traceId,
      });
    }

    const token = auth.slice(7).trim();
    try {
      const payload = verifyToken(token);
      if (
        !payload.sub
        || !UUID_RE.test(payload.sub)
        || typeof payload.iat !== 'number'
        || payload.role !== 'trader'
      ) {
        return reply.code(401).send({
          error: 'UNAUTHORIZED',
          message: 'Token missing required claims.',
          traceId: req.traceId,
        });
      }
      req.user = { id: payload.sub, name: payload.name, role: payload.role };
    } catch {
      // Generic message — don't leak jsonwebtoken internals (jwt expired,
      // invalid signature, etc.) to callers.
      return reply.code(401).send({
        error: 'UNAUTHORIZED',
        message: 'Token is invalid or expired.',
        traceId: req.traceId,
      });
    }
  });
}

// Row-level tenancy guard: caller's sub must equal the userId in the path.
export function ensureSameTenant(req, reply, requestedUserId) {
  if (req.user?.id !== requestedUserId) {
    reply.code(403).send({
      error: 'FORBIDDEN',
      message: 'Cross-tenant access denied.',
      traceId: req.traceId,
    });
    return false;
  }
  return true;
}
