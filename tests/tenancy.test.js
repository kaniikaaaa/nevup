// Cross-tenant isolation tests: a JWT issued for User A reading User B's
// data must return HTTP 403 (or 404 for the tradeId-only route, which folds
// tenancy into WHERE to avoid an existence oracle).
//
// Run:  BASE_URL=http://localhost:3000 node --test tests/tenancy.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signJwt } from '../scripts/generate-token.js';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const USER_A = 'f412f236-4edc-47a2-8f54-8763a6ed2ce8'; // Alex Mercer
const USER_B = 'fcd434aa-2201-4060-aeb2-f44c77aa0683'; // Jordan Lee
// One of Jordan Lee's seeded sessions (from nevup_seed_dataset.csv).
const SESSION_B = '7c0b9f3e-2c8a-4cb7-9e0c-08a5c2f3a3a1';

function tokenFor(sub, name) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ sub, iat: now, exp: now + 3600, role: 'trader', name });
}

function b64url(s) {
  return Buffer.from(s).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

test('cross-tenant metrics read returns 403, not 404', async () => {
  const r = await fetch(
    `${BASE}/users/${USER_B}/metrics?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=daily`,
    { headers: { Authorization: `Bearer ${tokenFor(USER_A, 'Alex Mercer')}` } }
  );
  assert.equal(r.status, 403, `expected 403 on cross-tenant read, got ${r.status}`);
  const j = await r.json();
  assert.equal(j.error, 'FORBIDDEN');
  assert.ok(j.traceId, 'error response must include traceId');
});

test('cross-tenant profile read returns 403', async () => {
  const r = await fetch(`${BASE}/users/${USER_B}/profile`, {
    headers: { Authorization: `Bearer ${tokenFor(USER_A, 'Alex Mercer')}` },
  });
  assert.equal(r.status, 403);
});

test('cross-tenant POST /trades (body.userId mismatched) returns 403', async () => {
  const body = {
    tradeId: randomUUID(),
    userId: USER_B,
    sessionId: randomUUID(),
    asset: 'AAPL',
    assetClass: 'equity',
    direction: 'long',
    entryPrice: 100,
    exitPrice: 110,
    quantity: 10,
    entryAt: '2026-04-26T09:30:00Z',
    exitAt: '2026-04-26T10:30:00Z',
    status: 'closed',
    planAdherence: 4,
    emotionalState: 'calm',
  };
  const r = await fetch(`${BASE}/trades`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(USER_A, 'Alex')}` },
    body: JSON.stringify(body),
  });
  assert.equal(r.status, 403);
});

test('GET /trades/:tradeId for another user returns 404 (uniform — no existence oracle)', async () => {
  // Create a trade as User A so it exists, then try to read it as User B.
  const tradeId = randomUUID();
  const create = await fetch(`${BASE}/trades`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(USER_A, 'Alex')}` },
    body: JSON.stringify({
      tradeId,
      userId: USER_A,
      sessionId: randomUUID(),
      asset: 'MSFT',
      assetClass: 'equity',
      direction: 'long',
      entryPrice: 200,
      exitPrice: 210,
      quantity: 5,
      entryAt: '2026-04-26T09:30:00Z',
      exitAt: '2026-04-26T10:30:00Z',
      status: 'closed',
      planAdherence: 3,
      emotionalState: 'calm',
    }),
  });
  assert.equal(create.status, 200);

  const r = await fetch(`${BASE}/trades/${tradeId}`, {
    headers: { Authorization: `Bearer ${tokenFor(USER_B, 'Jordan')}` },
  });
  assert.equal(r.status, 404, 'cross-tenant trade lookup must return uniform 404');
});

test('missing auth header returns 401', async () => {
  const r = await fetch(`${BASE}/users/${USER_A}/profile`);
  assert.equal(r.status, 401);
});

test('expired token returns 401', async () => {
  const expired = signJwt({ sub: USER_A, iat: 1, exp: 2, role: 'trader', name: 'Alex Mercer' });
  const r = await fetch(`${BASE}/users/${USER_A}/profile`, {
    headers: { Authorization: `Bearer ${expired}` },
  });
  assert.equal(r.status, 401);
});

test('alg=none token returns 401', async () => {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ sub: USER_A, iat: now, exp: now + 3600, role: 'trader' }));
  const malicious = `${header}.${payload}.`;
  const r = await fetch(`${BASE}/users/${USER_A}/profile`, {
    headers: { Authorization: `Bearer ${malicious}` },
  });
  assert.equal(r.status, 401);
});

test('token with non-UUID sub returns 401', async () => {
  const t = signJwt({ sub: 'not-a-uuid', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, role: 'trader' });
  const r = await fetch(`${BASE}/users/${USER_A}/profile`, {
    headers: { Authorization: `Bearer ${t}` },
  });
  assert.equal(r.status, 401);
});

test('same-tenant metrics read returns 200', async () => {
  const r = await fetch(
    `${BASE}/users/${USER_A}/metrics?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=daily`,
    { headers: { Authorization: `Bearer ${tokenFor(USER_A, 'Alex Mercer')}` } }
  );
  assert.equal(r.status, 200);
});
