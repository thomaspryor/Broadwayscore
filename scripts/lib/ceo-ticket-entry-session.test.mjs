// BRO-10286: one visit is one entry, even across 00:00 UTC. Synthetic rows only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { build, query, windowFor } = require('./ceo-dashboard/ticket-entry');
const DAY = 86400000;
const now = Date.parse('2026-12-30T11:00Z');
const { start, end } = windowFor(now);
const iso = ms => new Date(ms).toISOString();
const id = 'private-browser-01';

test('the query groups by visit, not by UTC day', () => {
  const q = query({ start, end });
  assert.match(q, /GROUP BY did,visit/);
  assert.doesNotMatch(q, /GROUP BY did,dt|toDate\(timestamp/);
  assert.match(q, /properties\.\$session_id/);
  // The click beacon has no session id: it joins the last pageview's within 30 minutes.
  assert.match(q, /ev='ticket_click' AND priorSid!=''.*<=1800, priorSid/);
  assert.match(q, /PARTITION BY did,visit/);
});

test('a visit crossing midnight keeps its click, and one browser may have two visits a day', async () => {
  const rows = Array.from({ length: 63 }, (_, i) => [iso(start + i * DAY).slice(0, 10), 0, '', start + i * DAY + 1, 0, '[]']);
  const view = start + DAY - 60000;          // 23:59 on day one
  const click = start + DAY + 60000;         // 00:01 on day two
  const tap = (ms, u) => JSON.stringify([[ms, 'seller', 1, 1, u]]);
  rows.push([iso(start).slice(0, 10), 2, id, view, 1, tap(click, 'a')]);
  rows.push([iso(start).slice(0, 10), 2, id, start + 1000, 1, tap(start + 2000, 'b')]);
  for (const r of rows) r.push(rows.length);
  const order = { Id: 'x', EventDate: iso(click + 5000), ReferringDate: iso(click),
    State: 'APPROVED', Payout: '2.25', SubId1: id, CampaignName: 'seller' };
  const report = await build({ now, queryFull: async () => ({ results: rows }), fetchRange: async () => [order] });
  assert.equal(report.coverage.assigned, 1);
  assert.equal(report.earlier.offBroadway.entries, 2);
  assert.equal(report.earlier.offBroadway.withPartnerClick, 2);
});
