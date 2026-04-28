// Determinism + correctness checks against the seeded dataset.
//
// Run:  BASE_URL=http://localhost:3000 node --test tests/metrics.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signJwt } from '../scripts/generate-token.js';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const USER = 'f412f236-4edc-47a2-8f54-8763a6ed2ce8';

const tok = (() => {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({ sub: USER, iat: now, exp: now + 3600, role: 'trader', name: 'Alex Mercer' });
})();

async function getMetrics(qs = 'from=2025-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=daily') {
  const r = await fetch(`${BASE}/users/${USER}/metrics?${qs}`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  return { status: r.status, body: await r.json() };
}

test('metrics endpoint is deterministic across simultaneous reads', async () => {
  // Issued in parallel so any in-flight worker progress between them is
  // identical; serial reads can drift if the async pipeline is mid-batch.
  const [a, b] = await Promise.all([getMetrics(), getMetrics()]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body, 'metrics must be byte-equal across simultaneous reads');
});

test('seeded user has computed win-rate-by-emotional-state', async () => {
  const m = await getMetrics();
  assert.equal(m.status, 200);
  assert.ok(typeof m.body.winRateByEmotionalState === 'object');
  assert.ok(Object.keys(m.body.winRateByEmotionalState).length > 0);
});

test('metrics response contains all required top-level fields', async () => {
  const m = await getMetrics();
  for (const k of ['userId', 'granularity', 'from', 'to', 'planAdherenceScore',
    'sessionTiltIndex', 'winRateByEmotionalState', 'revengeTrades', 'overtradingEvents', 'timeseries']) {
    assert.ok(k in m.body, `missing field ${k}`);
  }
});

test('hourly granularity returns 200', async () => {
  const m = await getMetrics('from=2025-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=hourly');
  assert.equal(m.status, 200);
});

test('rolling30d granularity returns 200', async () => {
  const m = await getMetrics('from=2025-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=rolling30d');
  assert.equal(m.status, 200);
});

test('missing from query param returns 400', async () => {
  const r = await fetch(`${BASE}/users/${USER}/metrics?to=2026-12-31T23:59:59Z&granularity=daily`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error, 'BAD_REQUEST');
});

test('invalid granularity returns 400', async () => {
  const r = await fetch(`${BASE}/users/${USER}/metrics?from=2025-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=weekly`, {
    headers: { Authorization: `Bearer ${tok}` },
  });
  assert.equal(r.status, 400);
});
