import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { fetchAll, parseArgs } = createRequire(import.meta.url)('./check-404-watch.js');

// The real request-logs API ignores `page=` and serves the newest rows at or before endDate,
// 50 at a time. This fake does the same, so paging must walk endDate backwards (BRO-7236).
const NOW = 1_000_000_000_000;
const all = Array.from({ length: 120 }, (_, i) => ({
  requestId: `r${i}`, timestamp: new Date(NOW - i * 1000).toISOString(), requestPath: `/p${i}`, statusCode: 404,
}));
const fake = async (url) => {
  const end = Number(new URL(url).searchParams.get('endDate'));
  const eligible = all.filter((r) => Date.parse(r.timestamp) <= end);
  return { ok: true, status: 200, json: async () => ({ rows: eligible.slice(0, 50), hasMoreRows: eligible.length > 50 }) };
};

test('paging walks the window backwards and returns every row once', async () => {
  const r = await fetchAll({ token: 't', now: NOW, hours: 24, fetchImpl: fake });
  assert.equal(r.rows.length, 120);
  assert.equal(new Set(r.rows.map((x) => x.requestId)).size, 120);
  assert.equal(r.truncated, false);
});

test('hitting the page cap is reported as truncated, never as complete', async () => {
  const r = await fetchAll({ token: 't', now: NOW, hours: 24, maxPages: 2, fetchImpl: fake });
  assert.equal(r.truncated, true);
  assert.ok(r.rows.length < 120);
});

test('a stalled cursor (same rows again) stops as truncated instead of looping', async () => {
  const stuck = async () => ({ ok: true, status: 200, json: async () => ({ rows: all.slice(0, 50), hasMoreRows: true }) });
  const r = await fetchAll({ token: 't', now: NOW, hours: 24, maxPages: 50, fetchImpl: stuck });
  assert.equal(r.truncated, true);
  assert.ok(r.pages <= 3);
});

test('auth failure and a bad response shape throw so the job fails loudly', async () => {
  await assert.rejects(fetchAll({ token: 't', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) }), /HTTP 403/);
  await assert.rejects(fetchAll({ token: 't', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ nope: 1 }) }) }), /unexpected response shape/);
});

test('parseArgs defaults and flags', () => {
  assert.deepEqual(parseArgs([]), { hours: 24, dry: false, routeAlerts: false, json: null, floodAlert: 60 });
  const a = parseArgs(['--hours=48', '--dry-run', '--route-alerts', '--json=x.json', '--route-flood-alert=30']);
  assert.deepEqual([a.hours, a.dry, a.routeAlerts, a.json, a.floodAlert], [48, true, true, 'x.json', 30]);
});
