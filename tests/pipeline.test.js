// Async pipeline eventual-consistency tests. The worker computes revenge
// flag and overtrading detection asynchronously; these tests POST trades
// and then poll the read API until the worker has caught up.
//
// Run:  BASE_URL=http://localhost:3000 node --test tests/pipeline.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { signJwt } from '../scripts/generate-token.js';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const USER = 'f412f236-4edc-47a2-8f54-8763a6ed2ce8';

function token() {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ sub: USER, iat: now, exp: now + 3600, role: 'trader', name: 'Alex Mercer' });
}

async function poll(fn, { timeoutMs = 6000, intervalMs = 250 } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await fn();
      if (result.ok) return result.value;
      last = result.value;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out after ${timeoutMs}ms; last seen: ${JSON.stringify(last)}`);
}

test('worker eventually flags revenge trade after qualifying close', async () => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` };
  const sessionId = randomUUID();
  const losingTradeId = randomUUID();
  const revengeTradeId = randomUUID();

  // Step 1: a closed losing trade.
  const lossEntry = new Date('2026-05-01T13:00:00Z');
  const lossExit = new Date('2026-05-01T13:05:00Z');
  const r1 = await fetch(`${BASE}/trades`, {
    method: 'POST', headers,
    body: JSON.stringify({
      tradeId: losingTradeId, userId: USER, sessionId, asset: 'AAPL', assetClass: 'equity',
      direction: 'long', entryPrice: 200, exitPrice: 190, quantity: 10,
      entryAt: lossEntry.toISOString(), exitAt: lossExit.toISOString(),
      status: 'closed', planAdherence: 2, emotionalState: 'neutral',
    }),
  });
  assert.equal(r1.status, 200);

  // Step 2: an anxious open within 90s of the loss.
  const revengeEntry = new Date(lossExit.getTime() + 30_000);
  const r2 = await fetch(`${BASE}/trades`, {
    method: 'POST', headers,
    body: JSON.stringify({
      tradeId: revengeTradeId, userId: USER, sessionId, asset: 'AAPL', assetClass: 'equity',
      direction: 'long', entryPrice: 195, quantity: 10,
      entryAt: revengeEntry.toISOString(),
      status: 'open', emotionalState: 'anxious',
    }),
  });
  assert.equal(r2.status, 200);

  // Poll until the worker has flipped revengeFlag.
  await poll(async () => {
    const g = await fetch(`${BASE}/trades/${revengeTradeId}`, { headers: { Authorization: headers.Authorization } });
    if (g.status !== 200) return { ok: false, value: g.status };
    const j = await g.json();
    return { ok: j.revengeFlag === true, value: j.revengeFlag };
  });
});

test('worker eventually emits overtrading event after 11+ trades in 30 min', async () => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` };
  const sessionId = randomUUID();
  const baseTime = new Date('2026-06-01T14:00:00Z').getTime();

  const before = await fetch(
    `${BASE}/users/${USER}/metrics?from=2026-06-01T00:00:00Z&to=2026-06-01T23:59:59Z&granularity=daily`,
    { headers: { Authorization: headers.Authorization } }
  );
  const beforeJson = await before.json();
  const beforeCount = beforeJson.overtradingEvents ?? 0;

  for (let i = 0; i < 11; i++) {
    const entry = new Date(baseTime + i * 60_000);
    await fetch(`${BASE}/trades`, {
      method: 'POST', headers,
      body: JSON.stringify({
        tradeId: randomUUID(),
        userId: USER, sessionId, asset: 'AAPL', assetClass: 'equity',
        direction: 'long', entryPrice: 100, quantity: 1,
        entryAt: entry.toISOString(),
        status: 'open', emotionalState: 'neutral',
      }),
    });
  }

  await poll(async () => {
    const r = await fetch(
      `${BASE}/users/${USER}/metrics?from=2026-06-01T00:00:00Z&to=2026-06-01T23:59:59Z&granularity=daily`,
      { headers: { Authorization: headers.Authorization } }
    );
    const j = await r.json();
    return { ok: (j.overtradingEvents ?? 0) > beforeCount, value: j.overtradingEvents };
  });
});
