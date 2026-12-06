// BRO-8631: paid-SERP yield on a corrected denominator (index-down, paid-skipped
// and SERP-outage rows excluded), by night / outlet / method, and the nightly's
// urlFindSerpYield wired to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Y = require('./url-find-yield-report.js');
const UF = require('./gap-url-find.js');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const row = ({ serp, outcome = 'no_evidence', foundBy = null, ts = '2026-11-30T07:00:00Z', key = 'show-2025/nytimes--jane-doe.json', errs, wb = 'no_candidates', cc = 'no_candidates', agg = 'no_candidates' }) => {
  const methods = { AGG_LINK: agg, OUTLET_SITEMAP: 'not_applicable', WAYBACK_CDX: wb, COMMON_CRAWL: cc, SLUG_GUESS: 'no_candidates' };
  if (serp !== undefined) methods.SERP = serp;
  return { ts, reviewKey: key, strategy: 'URL_FIND', outcome, detail: { methods, foundBy, ...(errs ? { methodErrors: errs } : {}) } };
};
const DOWN = { WAYBACK_CDX: 'index_down_this_run', COMMON_CRAWL: 'index_down_this_run' };

const ROWS = [
  // clean night 2026-11-30: 4 SERP runs, 1 accepted, 1 walled
  row({ serp: 'found', outcome: 'pending_push', foundBy: 'SERP' }),
  row({ serp: 'found', outcome: 'recovered' }), // landing row of the same accept: not a search, not a second accept
  row({ serp: 'no_candidates' }),
  row({ serp: 'found_unreadable', key: 'show-2025/wsj--bob.json' }),
  row({ serp: 'error', errs: { SERP: 'SERP fetch failed' } }), // a paid search that ran then failed: counts
  // excluded from the denominator
  row({ serp: 'skipped_paid' }),
  row({ serp: 'not_applicable' }),
  row({ serp: 'error', errs: { SERP: 'serp_unavailable' } }), // outage after a query may have spent: counts as ran
  row({ serp: 'no_candidates', wb: 'error', cc: 'error', errs: DOWN }), // index down: whole row out
  row({ serp: 'found', outcome: 'pending_push', foundBy: 'SERP', wb: 'error', cc: 'error', errs: DOWN, ts: '2026-11-29T07:00:00Z' }),
  // free index found it first: SERP never reached
  row({ serp: undefined, wb: 'found', outcome: 'pending_push', foundBy: 'WAYBACK_CDX', key: 'show-2025/variety--x.json', ts: '2026-11-29T07:00:00Z' }),
  // free-index health beyond index_down_this_run (Codex ship-check)
  row({ serp: 'no_candidates', wb: 'error', errs: { WAYBACK_CDX: 'WAYBACK_CDX partial: 4/5 queries failed' }, ts: '2026-11-28T07:00:00Z' }), // mostly failed: out
  row({ serp: 'no_candidates', cc: 'error', errs: { COMMON_CRAWL: 'COMMON_CRAWL HTTP 504' }, ts: '2026-11-28T07:00:00Z' }), // index failed: out
  row({ serp: 'no_candidates', wb: 'error', errs: { WAYBACK_CDX: 'WAYBACK_CDX partial: 1/5 queries failed' }, ts: '2026-11-28T07:00:00Z' }), // mostly answered: clean
  row({ serp: 'no_candidates', wb: 'archive_auth_required', errs: { WAYBACK_CDX: 'archive_auth_required' }, ts: '2026-11-28T07:00:00Z' }), // per-publisher block: clean, Wayback not run
  row({ serp: 'no_candidates', wb: 'found_unreadable', cc: 'error', errs: { WAYBACK_CDX: 'archive_auth_required', COMMON_CRAWL: 'COMMON_CRAWL partial: 2/6 queries failed' }, ts: '2026-11-28T07:00:00Z' }), // real 2026-11-28 shape: clean
  // outside 14 days / other strategy
  row({ serp: 'found', outcome: 'pending_push', foundBy: 'SERP', ts: '2026-10-01T00:00:00Z' }),
  { ts: '2026-11-30T07:00:00Z', strategy: 'ARCHIVE', outcome: 'pending_push', detail: {} },
];

test('classifyUrlFindRow: index-down, skipped, outage and not-reached are told apart', () => {
  assert.equal(Y.classifyUrlFindRow(ROWS[0]).serp, 'ran');
  assert.equal(Y.classifyUrlFindRow(ROWS[0]).acceptedBy, 'SERP');
  assert.equal(Y.classifyUrlFindRow(ROWS[4]).serp, 'ran');
  assert.equal(Y.classifyUrlFindRow(ROWS[5]).serp, 'skipped_paid');
  assert.equal(Y.classifyUrlFindRow(ROWS[7]).serp, 'ran');
  assert.equal(Y.classifyUrlFindRow(ROWS[7]).serpOutage, true);
  assert.equal(Y.classifyUrlFindRow(ROWS[8]).indexDown, true);
  assert.equal(Y.classifyUrlFindRow(ROWS[10]).serp, 'not_reached');
  assert.equal(Y.classifyUrlFindRow(ROWS[17]), null);
  assert.equal(Y.classifyUrlFindRow(ROWS[15]).indexDown, false);
  assert.equal(Y.classifyUrlFindRow(ROWS[11]).indexDown, true);
  assert.equal(Y.classifyUrlFindRow(ROWS[12]).indexDown, true);
  assert.equal(Y.classifyUrlFindRow(ROWS[13]).indexDown, false);
  assert.equal(Y.classifyUrlFindRow(ROWS[14]).indexDown, false);
  assert.equal(Y.classifyUrlFindRow(ROWS[14]).ran.WAYBACK_CDX, false);
  assert.equal(Y.classifyUrlFindRow(ROWS[1]), null);
  assert.equal(Y.outletOf('show-2025/nytimes--jane-doe.json'), 'nytimes');
});

test('urlFindYieldReport: corrected denominator vs the old one', () => {
  const rep = Y.urlFindYieldReport(ROWS, { nowMs: NOW });
  const t = rep.totals;
  assert.equal(t.rows, 15);
  assert.equal(t.indexDown, 4);
  assert.equal(t.skippedPaid, 1);
  assert.equal(t.serpOutage, 1);
  // clean SERP runs: pending, no_candidates, walled, error, outage, partial-ok, auth-blocked
  assert.deepEqual([t.serpAccepted, t.serpRan], [1, 8]);
  // the old (BRO-8529) formula over the same rows, bookkeeping row included: 12 runs, 2 accepts
  assert.deepEqual([t.serpAcceptedRaw, t.serpRanRaw], [2, 13]);
  assert.equal(t.serpFoundUnreadable, 1);
  // free index: clean rows where Wayback/CC ran; 1 Wayback accept
  assert.equal(t.freeAccepted, 1);
  assert.equal(t.freeRan, 11);
  const serp = rep.byMethod.find((m) => m.method === 'SERP');
  assert.deepEqual([serp.ran, serp.accepted, serp.paid], [8, 1, true]);
  assert.equal(rep.byMethod.find((m) => m.method === 'WAYBACK_CDX').ran, 10); // auth-blocked row is not a Wayback run
  assert.deepEqual(rep.byNight.map((n) => n.night), ['2026-11-28', '2026-11-29', '2026-11-30']);
  assert.equal(rep.byNight[1].indexDown, 1);
  assert.equal(rep.byOutlet[0].outlet, 'nytimes');
  assert.ok(rep.byOutlet.some((o) => o.outlet === 'wsj' && o.serpFoundUnreadable === 1));
});

test('sinceMs window: only rows after a landing (every nightly after BRO-8542)', () => {
  const rep = Y.urlFindYieldReport(ROWS, { nowMs: NOW, sinceMs: Date.parse('2026-11-30T00:00:00Z') });
  assert.equal(rep.byNight.length, 1);
  assert.equal(rep.totals.indexDown, 1);
});

test('nightly urlFindSerpYield uses the corrected denominator and keeps the raw one', () => {
  const y = UF.urlFindSerpYield(ROWS, { nowMs: NOW });
  assert.deepEqual([y.ran, y.accepted, y.foundUnreadable, y.days], [8, 1, 1, 14]);
  assert.deepEqual([y.rawRan, y.rawAccepted, y.excludedIndexDown, y.skippedPaid, y.serpOutage], [13, 2, 4, 1, 1]);
  // The budget rule reads the corrected sample size.
  const rec = UF.recommendUrlFindBudget({ backlog: 3000, serpYield: y });
  assert.equal(rec.multiplier, 1);
  assert.match(rec.why, /sample 8 < 40/);
});

test('formatYieldReport renders the method, night and outlet tables', () => {
  const md = Y.formatYieldReport(Y.urlFindYieldReport(ROWS, { nowMs: NOW }));
  assert.match(md, /Paid SERP corrected: 1\/8 = 12\.5% \(old denominator: 2\/13 = 15\.4%\)/);
  assert.match(md, /\| 2026-11-30 \|/);
  assert.match(md, /\| nytimes \|/);
});
