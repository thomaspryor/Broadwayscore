// BRO-8827: the live answer rate of WAYBACK_CDX, read from a saved 20-review driver run (ledger rows, not typed counts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { waybackAnswerRate } = require('./wayback-answer-rate.js');
const row = (st) => ({ detail: { methods: st ? { WAYBACK_CDX: st } : {} } });

test('only index verdicts count as answered; waiting, refused, blocked and failed lookups do not', () => {
  const r = waybackAnswerRate(['found', 'no_candidates', 'candidates_refused', 'found_unreadable', 'pending_index', 'error', 'prefix_refused', 'archive_auth_required'].map(row));
  assert.equal(r.applicable, 8);
  assert.equal(r.answered, 4);
});

test('a hit with queries still pending or failed, and a scan that only 504d, are not answers', () => {
  const open = (o) => ({ detail: { methods: { WAYBACK_CDX: 'found_unreadable' }, methodsOpen: { WAYBACK_CDX: o } } });
  assert.equal(waybackAnswerRate([open(['pending_index']), open(['query_error']), open(['walled https://x.com/a']), row('scan_infeasible')]).answered, 1);
});

test('a method that never ran is not in the denominator; no rows = no rate', () => {
  assert.equal(waybackAnswerRate([row(null), row('not_applicable'), row('no_candidates')]).applicable, 1);
  assert.equal(waybackAnswerRate([]).rate, null);
});

test('saved live run: WAYBACK_CDX answered at least 14 of 20 historic reviews (70%)', () => {
  const run = JSON.parse(fs.readFileSync(new URL('./fixtures/wayback-live-run.json', import.meta.url), 'utf8'));
  assert.equal(run.rows.length, 20);
  assert.equal(new Set(run.rows.map((r) => r.reviewKey)).size, 20, 'one row per review');
  const r = waybackAnswerRate(run.rows);
  assert.ok(r.answered >= 14, `answered ${r.answered} of ${r.applicable}: ${JSON.stringify(r.byStatus)}`);
});
