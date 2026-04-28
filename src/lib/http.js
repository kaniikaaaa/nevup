export function badRequest(reply, traceId, message) {
  return reply.code(400).send({ error: 'BAD_REQUEST', message, traceId });
}

export function notFound(reply, traceId, message) {
  return reply.code(404).send({ error: 'NOT_FOUND', message, traceId });
}

export function routePath(req) {
  return req.routeOptions?.url ?? req.url;
}
