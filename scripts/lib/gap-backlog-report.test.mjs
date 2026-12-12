// BRO-8529 item 5: the owner's backlog page. Requires the real builder; nothing copied.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('./gap-backlog-report.js');
const N = require('./gap-recovery-nightly.js');

const plan = { runId: 'r1', candidates: [
  { reviewKey: 'a/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] },
  { reviewKey: 'b/x--1.json', outlet: 'X', gapClass: 'FALSE_TRUNCATION_SUSPECT', strategy: null, skipped: [] },
  { reviewKey: 'c/x--1.json', outlet: 'X', gapClass: 'TRUNCATED_OTHER', strategy: null, recency: 'recent', skipped: [{ strategy: 'URL_FIND', reason: 'url_find_exhausted' }] },
  { reviewKey: 'd/x--1.json', outlet: 'X', gapClass: 'TRUNCATED_OTHER', strategy: null, skipped: [{ strategy: 'ARCHIVE', reason: 'cooldown' }] },
  { reviewKey: 'e/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', attempts: 2, skipped: [] },
  { reviewKey: 'f/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] },
  { reviewKey: 'g/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] },
] };
const ledgerRows = [
  { reviewKey: 'z/gone--1.json', outcome: 'recovered', ts: '2026-11-20T00:00:00Z' },
  { reviewKey: 'f/x--1.json', outcome: 'no_evidence', reason: 'url_not_found', ts: '2026-11-21T00:00:00Z' },
  { reviewKey: 'g/x--1.json', outcome: 'pending_push', ts: '2026-11-22T00:00:00Z' },
  { reviewKey: 'y/closed--1.json', outcome: 'no_evidence', reason: 'x', ts: '2026-11-22T00:00:00Z' },
];

test('backlog report: every status, parked by the shared disposition, counts agree with the nightly row', () => {
  const items = R.buildItems({ plan, ledgerRows });
  const st = Object.fromEntries(items.map((i) => [i.show, i.status]));
  assert.deepEqual(st, { a: R.ST.NT, b: R.ST.PARK, c: R.ST.PARK, d: R.ST.NT, e: R.ST.OLD, f: R.ST.TN, g: R.ST.PEND, z: R.ST.REC });
  assert.equal(items.find((i) => i.show === 'f').why, 'Searched, could not find the review online');
  assert.match(items.find((i) => i.show === 'c').why, /recent show/);
  const s = R.summarize(items);
  const pc = N.planCounts(plan.candidates);
  assert.equal(s.parked, Object.values(pc.parked).reduce((a, b) => a + b, 0));
  assert.equal(s.waiting, pc.openWaiting);
});

test('backlog report: html escapes names (no markup injection) and csv quotes commas', () => {
  const items = R.buildItems({ plan: { candidates: [{ reviewKey: 's/o--c.json', outlet: '<img src=x onerror=alert(1)>', criticName: 'A, "B"', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] }] }, ledgerRows: [] });
  const html = R.renderHtml({ items, generatedAt: '2026-11-30T00:00:00Z' });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(R.toCsv(items).includes('"A, ""B"""'));
});

test('backlog report: ledger read in ledger order, a failed push stays visible, a reopen resets (Codex ship-check)', () => {
  const p = { candidates: [{ reviewKey: 'r/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] }] };
  // file order: newer acceptance written before an older rejection
  const rows = [
    { reviewKey: 'r/x--1.json', outcome: 'pending_push', ts: '2026-11-22T00:00:00Z' },
    { reviewKey: 'r/x--1.json', outcome: 'rejected', reason: 'not_longer', ts: '2026-11-21T00:00:00Z' },
    // accepted, push failed, text complete on disk so no longer planned
    { reviewKey: 'q/x--1.json', outcome: 'pending_push', ts: '2026-11-22T00:00:00Z' },
    { reviewKey: 'u/x--1.json', outcome: 'recovered', ts: '2026-11-01T00:00:00Z' },
    { reviewKey: 'u/x--1.json', outcome: 'reopened', ts: '2026-11-02T00:00:00Z' },
    { reviewKey: 'v/x--1.json', outcome: 'no_evidence', strategy: 'URL_FIND_PROBE', ts: '2026-11-02T00:00:00Z' },
  ];
  p.candidates.push({ reviewKey: 'u/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] });
  p.candidates.push({ reviewKey: 'v/x--1.json', outlet: 'X', gapClass: 'NO_URL', strategy: 'URL_FIND', skipped: [] });
  const st = Object.fromEntries(R.buildItems({ plan: p, ledgerRows: rows }).map((i) => [i.show, i.status]));
  assert.deepEqual(st, { r: R.ST.PEND, q: R.ST.PEND, u: R.ST.OLD, v: R.ST.NT });
});
