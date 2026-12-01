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
  row({ serp: 'error', errs: { SERP: 'serp_unavailable' } }), // outage, no spend
  row({ serp: 'no_candidates', wb: 'error', cc: 'error', errs: DOWN }), // index down: whole row out
  row({ serp: 'found', outcome: 'pending_push', foundBy: 'SERP', wb: 'error', cc: 'error', errs: DOWN, ts: '2026-11-29T07:00:00Z' }),
  // free index found it first: SERP never reached
  row({ serp: undefined, wb: 'found', outcome: 'pending_push', foundBy: 'WAYBACK_CDX', key: 'show-2025/variety--x.json', ts: '2026-11-29T07:00:00Z' }),
  // outside 14 days / other strategy
  row({ serp: 'found', outcome: 'pending_push', foundBy: 'SERP', ts: '2026-10-01T00:00:00Z' }),
  { ts: '2026-11-30T07:00:00Z', strategy: 'ARCHIVE', outcome: 'pending_push', detail: {} },
];

test('classifyUrlFindRow: index-down, skipped, outage and not-reached are told apart', () => {
  assert.equal(Y.classifyUrlFindRow(ROWS[0]).serp, 'ran');
  assert.equal(Y.classifyUrlFindRow(ROWS[0]).acceptedBy, 'SERP');
  assert.equal(Y.classifyUrlFindRow(ROWS[4]).serp, 'ran');
  assert.equal(Y.classifyUrlFindRow(ROWS[5]).serp, 'skipped_paid');
  assert.equal(Y.classifyUrlFindRow(ROWS[7]).serp, 'outage');
  assert.equal(Y.classifyUrlFindRow(ROWS[8]).indexDown, true);
  assert.equal(Y.classifyUrlFindRow(ROWS[10]).serp, 'not_reached');
  assert.equal(Y.classifyUrlFindRow(ROWS[12]), null);
  assert.equal(Y.classifyUrlFindRow(ROWS[1]), null);
  assert.equal(Y.outletOf('show-2025/nytimes--jane-doe.json'), 'nytimes');
});

test('urlFindYieldReport: corrected denominator vs the old one', () => {
  const rep = Y.urlFindYieldReport(ROWS, { nowMs: NOW });
  const t = rep.totals;
  assert.equal(t.rows, 10);
  assert.equal(t.indexDown, 2);
  assert.equal(t.skippedPaid, 1);
  assert.equal(t.serpOutage, 1);
  assert.deepEqual([t.serpAccepted, t.serpRan], [1, 4]);
  assert.equal(t.serpYield, 0.25);
  // the old (BRO-8529) denominator also counted the index-down rows and the outage
  assert.deepEqual([t.serpAcceptedRaw, t.serpRanRaw], [2, 7]);
  assert.equal(t.serpFoundUnreadable, 1);
  // free index: every clean row where Wayback/CC answered; 1 Wayback accept
  assert.equal(t.freeAccepted, 1);
  assert.equal(t.freeRan, 8); // 8 clean rows (10 - 2 index-down), all ran an index
  const serp = rep.byMethod.find((m) => m.method === 'SERP');
  assert.deepEqual([serp.ran, serp.accepted, serp.paid], [4, 1, true]);
  assert.deepEqual(rep.byNight.map((n) => n.night), ['2026-11-29', '2026-11-30']);
  assert.equal(rep.byNight[0].indexDown, 1);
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
  assert.deepEqual([y.ran, y.accepted, y.yield, y.foundUnreadable, y.days], [4, 1, 0.25, 1, 14]);
  assert.deepEqual([y.rawRan, y.rawAccepted, y.excludedIndexDown, y.skippedPaid, y.serpOutage], [7, 2, 2, 1, 1]);
  // The budget rule reads the corrected sample size.
  const rec = UF.recommendUrlFindBudget({ backlog: 3000, serpYield: y });
  assert.equal(rec.multiplier, 1);
  assert.match(rec.why, /sample 4 < 40/);
});

test('formatYieldReport renders the method, night and outlet tables', () => {
  const md = Y.formatYieldReport(Y.urlFindYieldReport(ROWS, { nowMs: NOW }));
  assert.match(md, /Paid SERP corrected: 1\/4 = 25\.0% \(old denominator: 2\/7 = 28\.6%\)/);
  assert.match(md, /\| 2026-11-30 \|/);
  assert.match(md, /\| nytimes \|/);
});
