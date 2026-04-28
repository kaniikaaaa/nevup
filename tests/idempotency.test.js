// Verifies POST /trades is idempotent on tradeId — duplicate submission must
// return HTTP 200 with the original record, not 409 or 500. Spec mandates
// "prove this in automated tests."
//
// Run against a live API:  BASE_URL=http://localhost:3000 node --test tests/idempotency.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signJwt } from '../scripts/generate-token.js';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const USER_ID = 'f412f236-4edc-47a2-8f54-8763a6ed2ce8';

function token(sub = USER_ID, name = 'Alex Mercer') {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ sub, iat: now, exp: now + 3600, role: 'trader', name });
}

function tradeBody(tradeId, sessionId, overrides = {}) {
  return {
    tradeId,
    userId: USER_ID,
    sessionId,
    asset: 'AAPL',
    assetClass: 'equity',
    direction: 'long',
    entryPrice: 100,
    exitPrice: 105,
    quantity: 10,
    entryAt: '2026-04-26T09:30:00Z',
    exitAt: '2026-04-26T10:30:00Z',
    status: 'closed',
    planAdherence: 4,
    emotionalState: 'calm',
    entryRationale: 'Idempotency test',
    ...overrides,
  };
}

test('sequential duplicate POST returns 200 with the original record', async () => {
  const tradeId = randomUUID();
  const sessionId = randomUUID();
  const body = tradeBody(tradeId, sessionId);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` };

  const r1 = await fetch(`${BASE}/trades`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(r1.status, 200, 'first POST should be 200');
  const j1 = await r1.json();

  const r2 = await fetch(`${BASE}/trades`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(r2.status, 200, 'duplicate POST must be 200, not 409/500');
  const j2 = await r2.json();
  assert.equal(j2.tradeId, j1.tradeId);
  assert.equal(j2.createdAt, j1.createdAt, 'createdAt must be unchanged on duplicate');

  const r3 = await fetch(`${BASE}/trades`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(j3.createdAt, j1.createdAt);
});

test('concurrent duplicates all return 200 with identical createdAt', async () => {
  const tradeId = randomUUID();
  const sessionId = randomUUID();
  const body = tradeBody(tradeId, sessionId);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` };

  const responses = await Promise.all(
    Array.from({ length: 3 }, () => fetch(`${BASE}/trades`, {
      method: 'POST', headers, body: JSON.stringify(body),
    }))
  );
  for (const r of responses) {
    assert.equal(r.status, 200, 'concurrent duplicate must be 200, never 500/409');
  }
  const bodies = await Promise.all(responses.map((r) => r.json()));
  const created = new Set(bodies.map((b) => b.createdAt));
  assert.equal(created.size, 1, 'all concurrent dups must return the same createdAt');
});

test('mutated payload with same tradeId returns the original record', async () => {
  const tradeId = randomUUID();
  const sessionId = randomUUID();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` };

  const original = tradeBody(tradeId, sessionId, { exitPrice: 105, emotionalState: 'calm' });
  const r1 = await fetch(`${BASE}/trades`, { method: 'POST', headers, body: JSON.stringify(original) });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();

  const mutated = tradeBody(tradeId, sessionId, { exitPrice: 999.99, emotionalState: 'greedy' });
  const r2 = await fetch(`${BASE}/trades`, { method: 'POST', headers, body: JSON.stringify(mutated) });
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.exitPrice, j1.exitPrice, 'mutation must be ignored — original price returned');
  assert.equal(j2.emotionalState, j1.emotionalState, 'mutation must be ignored — original emotion returned');
});
