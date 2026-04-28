// k6 load test — sustains 200 trade-close events/sec for 60s on the write
// path while concurrently exercising the read API at 50 rps. Spec targets:
// p95 write latency <= 150ms, p95 read latency <= 200ms.
//
// Run:        k6 run load/load-test.js
// HTML out:   load/results.html (written by handleSummary)

import http from 'k6/http';
import { check } from 'k6';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';

const BASE = __ENV.BASE_URL || 'http://localhost:3000';
const SECRET = __ENV.JWT_SECRET || '97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02';
const USER_ID = __ENV.USER_ID || 'f412f236-4edc-47a2-8f54-8763a6ed2ce8';

export const options = {
  scenarios: {
    closes: {
      executor: 'constant-arrival-rate',
      exec: 'writeTrade',
      rate: 200,
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 50,
      maxVUs: 200,
    },
    metricsRead: {
      executor: 'constant-arrival-rate',
      exec: 'readMetrics',
      rate: 50,
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 20,
      maxVUs: 50,
    },
  },
  thresholds: {
    'http_req_failed': ['rate<0.005'],
    'http_req_duration{scenario:closes}': ['p(95)<150', 'p(99)<300'],
    'http_req_duration{scenario:metricsRead}': ['p(95)<200'],
  },
};

function b64url(input) {
  return encoding.b64encode(input, 'rawurl');
}

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.hmac('sha256', SECRET, `${header}.${body}`, 'base64rawurl');
  return `${header}.${body}.${sig}`;
}

const now = Math.floor(Date.now() / 1000);
const TOKEN = signJwt({ sub: USER_ID, iat: now, exp: now + 7200, role: 'trader', name: 'Alex Mercer' });

// Pool of session ids so the trades insert isn't all hammering one
// hot row in the sessions table — that would skew p95 with row-level
// lock contention that doesn't exist in production.
const SESSION_POOL = Array.from({ length: 20 }, () => uuidv4());

export function writeTrade() {
  const tradeId = uuidv4();
  const sessionId = SESSION_POOL[Math.floor(Math.random() * SESSION_POOL.length)];
  const entry = new Date().toISOString();
  const exit = new Date(Date.now() + 60_000).toISOString();
  const payload = JSON.stringify({
    tradeId,
    userId: USER_ID,
    sessionId,
    asset: 'AAPL',
    assetClass: 'equity',
    direction: 'long',
    entryPrice: 100,
    exitPrice: 101.5,
    quantity: 10,
    entryAt: entry,
    exitAt: exit,
    status: 'closed',
    planAdherence: 4,
    emotionalState: 'calm',
    entryRationale: 'load',
  });
  const r = http.post(`${BASE}/trades`, payload, {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
  });
  check(r, { 'write 200': (res) => res.status === 200 });
}

export function readMetrics() {
  const r = http.get(
    `${BASE}/users/${USER_ID}/metrics?from=2025-01-01T00:00:00Z&to=2026-12-31T23:59:59Z&granularity=daily`,
    { headers: { Authorization: `Bearer ${TOKEN}` } }
  );
  check(r, { 'read 200': (res) => res.status === 200 });
}

export function handleSummary(data) {
  return {
    'load/results.html': htmlReport(data),
    stdout: textSummary(data),
  };
}

// Minimal HTML report — keeps the dependency surface to zero. Renders the
// thresholds across all metrics + submetrics, the latency percentiles, and
// the failure rate.
function htmlReport(data) {
  const m = data.metrics || {};
  const dur = m.http_req_duration?.values || {};
  const failed = m.http_req_failed?.values || {};
  const rows = [];
  for (const [metricName, metric] of Object.entries(m)) {
    if (!metric?.thresholds) continue;
    for (const [k, t] of Object.entries(metric.thresholds)) {
      const status = t.ok === false ? '<span class="fail">FAIL</span>' : '<span class="ok">PASS</span>';
      rows.push(`<tr><td><code>${metricName}</code></td><td><code>${k}</code></td><td>${status}</td></tr>`);
    }
  }
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>NevUp Track 1 — k6 results</title>
<style>
  body { font-family: -apple-system, system-ui, Segoe UI, sans-serif; max-width: 880px; margin: 40px auto; color: #1a1a1a; }
  h1 { font-size: 22px; }
  h2 { font-size: 15px; margin-top: 28px; color: #555; text-transform: uppercase; letter-spacing: .04em; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 14px; }
  td, th { padding: 8px 12px; border-bottom: 1px solid #eee; text-align: left; }
  th { background: #fafafa; font-weight: 600; }
  code { font-family: ui-monospace, monospace; font-size: 13px; }
  .ok { color: #15803d; font-weight: 600; }
  .fail { color: #b91c1c; font-weight: 600; }
  .num { font-variant-numeric: tabular-nums; }
</style></head><body>
<h1>NevUp Track 1 — Load Test Report</h1>
<p>Constant-arrival-rate (open model). 200 rps writes + 50 rps metrics reads, 60s.</p>

<h2>Thresholds</h2>
<table>
  <thead><tr><th>Metric</th><th>Constraint</th><th>Result</th></tr></thead>
  <tbody>${rows.join('')}</tbody>
</table>

<h2>Latency (all requests)</h2>
<table>
  <thead><tr><th>Stat</th><th>Value (ms)</th></tr></thead>
  <tbody>
    <tr><td>min</td><td class="num">${(dur.min ?? 0).toFixed(2)}</td></tr>
    <tr><td>median</td><td class="num">${(dur.med ?? 0).toFixed(2)}</td></tr>
    <tr><td>p95</td><td class="num">${(dur['p(95)'] ?? 0).toFixed(2)}</td></tr>
    <tr><td>p99</td><td class="num">${(dur['p(99)'] ?? 0).toFixed(2)}</td></tr>
    <tr><td>max</td><td class="num">${(dur.max ?? 0).toFixed(2)}</td></tr>
    <tr><td>mean</td><td class="num">${(dur.avg ?? 0).toFixed(2)}</td></tr>
  </tbody>
</table>

<h2>Failure rate</h2>
<table>
  <thead><tr><th>Metric</th><th>Value</th></tr></thead>
  <tbody>
    <tr><td>Failed requests</td><td class="num">${((failed.rate ?? 0) * 100).toFixed(3)}%</td></tr>
    <tr><td>Total requests</td><td class="num">${m.http_reqs?.values?.count ?? 0}</td></tr>
  </tbody>
</table>

<p style="color:#888;font-size:12px;margin-top:32px;">
  Generated by handleSummary. Reproduce: <code>k6 run load/load-test.js</code>.
</p>
</body></html>`;
}

function textSummary(data) {
  const m = data.metrics || {};
  const dur = m.http_req_duration?.values || {};
  const failed = m.http_req_failed?.values || {};
  return [
    '',
    `total requests: ${m.http_reqs?.values?.count ?? 0}`,
    `failed: ${((failed.rate ?? 0) * 100).toFixed(3)}%`,
    `p95: ${(dur['p(95)'] ?? 0).toFixed(2)}ms`,
    `p99: ${(dur['p(99)'] ?? 0).toFixed(2)}ms`,
    '',
  ].join('\n');
}
