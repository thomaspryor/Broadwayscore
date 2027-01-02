// BRO-9446 R5/R6: low-impact parking (owner A, 2026-12-16). Fixture data only, no live files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const LI = require('./gap-low-impact.js');
const { computeSlimCriticScore } = require('./slim-critic-score.js');
const { openDisposition, ownerSplit } = require('./gap-open-disposition.js');
const { groupTerminalCandidates } = require('./gap-terminal.js');

const SHOW = { id: 'old-show-2015', status: 'closed', category: 'broadway', type: 'play', openingDate: '2015-03-01', closingDate: '2015-09-01' };
const shows = new Map([[SHOW.id, SHOW]]);
const rev = (i, score, extra = {}) => ({ showId: SHOW.id, outletId: `outlet-${i}`, outlet: `Outlet ${i}`, criticName: `Critic ${i}`, assignedScore: score, contentTier: 'complete', ...extra });
const gapRow = (i, extra = {}) => ({ reviewKey: `${SHOW.id}/outlet-${i}--critic-${i}.json`, showId: SHOW.id, outletId: `outlet-${i}`, outlet: `Outlet ${i}`, criticName: `Critic ${i}`, gapClass: 'TRUNCATED_OTHER', closureEligible: true, ...extra });
const run = (rows, reviews, D) => LI.lowImpactKeys(rows, { shows, reviewsByShow: new Map([[SHOW.id, reviews]]), outletRegistry: {}, D });
// 40 reviews at 70 and one truncated gap at 70: base is exactly 70.00
const big = () => [...Array.from({ length: 40 }, (_, i) => rev(i, 70)), rev(99, 70, { contentTier: 'truncated' })];

test('on by default (enabled 2026-12-16 after the dry-run count), GAP_LOW_IMPACT=0 is the kill switch', () => {
  assert.equal(LI.enabled({}), true);
  assert.equal(LI.enabled({ GAP_LOW_IMPACT: '0' }), false);
  assert.equal(LI.enabled({ GAP_LOW_IMPACT: '1' }), true);
});

test('baseline parity: no overrides gives the slim-file score exactly (same canonical call)', () => {
  const reviews = [rev(1, 80), rev(2, 61, { contentTier: 'excerpt', bwwThumb: 'Up' }), rev(3, 45, { contentTier: 'truncated' }), rev(3, 50, { publishDate: '2015-01-01' })];
  assert.equal(LI.displayedScore(SHOW, reviews, {}), computeSlimCriticScore(SHOW, reviews, {}).scoreResult.s);
  const b = LI.scoreBounds(SHOW, reviews, [], {}, 59);
  assert.deepEqual([b.min, b.max], [b.base, b.base]);
});

test('default bound covers the full legal score range (beyond the R4 observed max of 59)', () => {
  assert.equal(LI.OBSERVED_MAX_DRIFT, 59);
  assert.equal(LI.DRIFT_BOUND, 100);
  // Codex fixture: 120 complete 90s + one truncated 90 parks at D=59, yet a recovery at 0 moves the badge
  const reviews = [...Array.from({ length: 120 }, (_, i) => rev(i, 90)), rev(999, 90, { contentTier: 'truncated' })];
  const rows = [gapRow(999)];
  assert.equal(run(rows, reviews, LI.DRIFT_BOUND).keys.size, 0);
});

test('all-low and all-high corners: a small show parks nothing at the evidence bound', () => {
  const reviews = [rev(1, 80), rev(2, 60), rev(3, 70, { contentTier: 'excerpt' })];
  const r = run([gapRow(3)], reviews, LI.DRIFT_BOUND);
  assert.equal(r.keys.size, 0);
  const v = r.byShow.get(SHOW.id);
  assert.equal(v.reason, 'score_could_change');
  assert.ok(v.min < v.base && v.max > v.base);
});

test('a gap whose worst case keeps the rounded score parks', () => {
  const r = run([gapRow(99)], big(), 1);
  assert.equal(r.byShow.get(SHOW.id).reason, 'score_cannot_change');
  assert.deepEqual([...r.keys], [gapRow(99).reviewKey]);
});

test('confidence weight: recovery at the SAME score still moves the average (tier -> complete), so it does not park', () => {
  // two complete 90s and an excerpt 30 (weight 0.5): 78.0 now; recovered at 30 with weight 1.0: 70.0
  const reviews = [rev(1, 90), rev(2, 90), rev(3, 30, { contentTier: 'excerpt' })];
  const b = LI.scoreBounds(SHOW, reviews, [2], {}, 0);
  assert.equal(b.base, 78);
  assert.equal(b.min, 70);
  assert.equal(run([gapRow(3)], reviews, 0).keys.size, 0);
});

test('partial recovery: the bound covers each gap alone, not only all-together', () => {
  // gap A at 20, gap B at 95 (both truncated): all-high and all-low are not the only extremes
  const reviews = [rev(1, 60), rev(2, 60), rev(3, 20, { contentTier: 'truncated' }), rev(4, 95, { contentTier: 'truncated' })];
  const b = LI.scoreBounds(SHOW, reviews, [2, 3], {}, 5);
  const alone = (idx, delta) => {
    const copy = reviews.slice();
    copy[idx] = { ...reviews[idx], contentTier: 'complete', assignedScore: Math.max(0, Math.min(100, reviews[idx].assignedScore + delta)) };
    return LI.displayedScore(SHOW, copy, {});
  };
  for (const idx of [2, 3]) for (const d of [-5, 5]) {
    const s = alone(idx, d);
    assert.ok(s >= b.min && s <= b.max, `gap ${idx} alone at ${d}: ${s} outside [${b.min}, ${b.max}]`);
  }
});

test('a gap with no published match keeps every gap on the show open (recovery could add a review)', () => {
  const r = run([gapRow(99), gapRow(500)], big(), 1);
  assert.equal(r.keys.size, 0);
  assert.equal(r.byShow.get(SHOW.id).reason, 'unmatched_gap');
});

test('a matched but unscored review counts as unmatched', () => {
  const reviews = big();
  reviews[40] = { ...reviews[40], assignedScore: null };
  assert.equal(run([gapRow(99)], reviews, 1).byShow.get(SHOW.id).reason, 'unmatched_gap');
});

test('running / unsettled shows never park', () => {
  assert.equal(run([gapRow(99, { closureEligible: false })], big(), 1).keys.size, 0);
});

test('protected classes never park but still count in the bound', () => {
  const reviews = [...big(), rev(98, 70, { contentTier: 'excerpt' })];
  const onlyProtected = run([gapRow(98, { gapClass: 'GARBAGE_PAGE' })], reviews, 1);
  assert.equal(onlyProtected.keys.size, 0);
  assert.equal(onlyProtected.byShow.get(SHOW.id).reason, 'protected_class');
  const mixed = run([gapRow(99), gapRow(98, { gapClass: 'URL_WRONG_PAGE' })], reviews, 1);
  assert.deepEqual([...mixed.keys], [gapRow(99).reviewKey]);
  // and a protected gap big enough to move the score blocks the others
  const wide = run([gapRow(99), gapRow(98, { gapClass: 'NEVER_FETCHED' })], [...big(), rev(98, 70, { contentTier: 'excerpt' })], 40);
  assert.equal(wide.keys.size, 0);
});

test('cumulative impact: two gaps that each keep the score can together change it', () => {
    const reviews = [...Array.from({ length: 20 }, (_, i) => rev(i, 70)), rev(30, 78), rev(98, 70, { contentTier: 'truncated' }), rev(99, 70, { contentTier: 'truncated' })];
  const one = LI.scoreBounds(SHOW, reviews, [22], {}, 3);
  const both = LI.scoreBounds(SHOW, reviews, [21, 22], {}, 3);
  assert.ok(both.max - both.min > one.max - one.min, 'both together widen the bound');
});

test('unpark: the answer is derived from current data, so a score change re-opens the gap next night', () => {
  const reviews = big();
  assert.equal(run([gapRow(99)], reviews, 1).keys.size, 1);
  // a re-scored review (70 -> 90) moves the base to 70.49, next to a rounding boundary: the same gap is no longer parked
  const moved = reviews.map((r, i) => (i === 0 ? { ...r, assignedScore: 90 } : r));
  assert.equal(Math.round(LI.displayedScore(SHOW, moved, {}) * 100) / 100, 70.49);
  assert.equal(run([gapRow(99)], moved, 1).keys.size, 0);
  // and a new review on the show is a new input the same way
  const added = [...reviews, rev(200, 10)];
  const r = run([gapRow(99)], added, 1);
  assert.notEqual(r.byShow.get(SHOW.id).base, run([gapRow(99)], reviews, 1).byShow.get(SHOW.id).base);
});

test('too many gaps for exact enumeration stay open', () => {
  const reviews = [...big(), ...Array.from({ length: LI.MAX_GAPS_EXACT + 1 }, (_, i) => rev(300 + i, 70, { contentTier: 'truncated' }))];
  const rows = Array.from({ length: LI.MAX_GAPS_EXACT + 1 }, (_, i) => gapRow(300 + i));
  assert.equal(run(rows, reviews, 1).byShow.get(SHOW.id).reason, 'too_many_gaps');
});

test('openDisposition: a lowImpact row is parked_low_impact (parked), even with no skips', () => {
  assert.deepEqual(openDisposition({ lowImpact: true, gapClass: 'TRUNCATED_OTHER', skipped: [] }), { parked: true, disposition: 'parked_low_impact' });
  assert.ok(openDisposition.PARKED.has('parked_low_impact'));
  // excluded records keep their own disposition
  assert.equal(openDisposition({ lowImpact: true, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }] }).disposition, 'excluded');
  assert.equal(openDisposition({ lowImpact: false, strategy: 'ARCHIVE' }).disposition, 'actionable');
});

test('R6 ownerSplit: one count for digest and backlog page', () => {
  const s = ownerSplit(['actionable', 'waiting', 'unrouted', null, 'recheck_recent', 'given_up_historic', 'parked_low_impact', 'parked_low_impact', 'probably_complete', 'adapter_off']);
  assert.deepEqual(s, { open: 10, beingWorked: 4, waiting: 1, recheckRecent: 1, awaitingOwner: 1, parkedLowImpact: 2, parkedOther: 2 });
});

test('R6: nightly planCounts and backlog summarize agree on the split', () => {
  const { planCounts } = require('./gap-recovery-nightly.js');
  const { buildItems, summarize } = require('./gap-backlog-report.js');
  const cands = [
    { reviewKey: 'a/1.json', strategy: 'ARCHIVE', skipped: [] },
    { reviewKey: 'a/2.json', lowImpact: true, skipped: [] },
    { reviewKey: 'a/3.json', recency: 'historic', closureEligible: true, skipped: [{ strategy: 'ARCHIVE', reason: 'route_exhausted' }] },
    { reviewKey: 'a/4.json', recency: 'recent', skipped: [{ strategy: 'ARCHIVE', reason: 'route_exhausted' }] },
  ];
  const p = planCounts(cands);
  const s = summarize(buildItems({ plan: { candidates: cands }, ledgerRows: [] }));
  assert.equal(p.openParkedLowImpact, 1);
  assert.deepEqual([p.openLive, p.openRecentRecheck, p.openAwaitingOwner, p.openParkedLowImpact], [s.openLive, s.openRecentRecheck, s.openAwaitingOwner, s.openParkedLowImpact]);
  assert.equal(p.needsDecision, 1);
});

test('digest line names parked low-impact gaps only when there are some', () => {
  const { renderDigestLine } = require('./gap-recovery-nightly.js');
  const now = Date.parse('2026-12-16T09:00:00Z');
  const row = (n) => ({ ts: '2026-12-16T08:00:00Z', status: 'ran', openRecent: 10, recovered: 2, needsDecision: 0, openParkedLowImpact: n });
  assert.match(renderDigestLine([row(7)], now), /7 older ones are parked because their full text could not change the show's score/);
  assert.doesNotMatch(renderDigestLine([row(0)], now), /parked because/);
});

test('gap-terminal never converts a low-impact row to a write-off', () => {
  const row = { reviewKey: 'old/x.json', recency: 'historic', closureEligible: true, lowImpact: true, gapClass: 'NO_URL', skipped: [{ strategy: 'URL_FIND', reason: 'url_find_exhausted' }] };
  const g = groupTerminalCandidates([row], new Map());
  assert.equal(g.auto.length, 0);
  assert.equal(Object.values(g.owner).flat().length, 0);
  assert.equal(g.open.parked_low_impact, 1);
});

test('stampRows parks in place: strategy and reselect dropped, others untouched', () => {
  const rows = [gapRow(99, { strategy: 'ARCHIVE', reselect: () => {} }), { ...gapRow(7), showId: 'other', reviewKey: 'other/x.json', strategy: 'URL_FIND' }];
  const n = LI.stampRows(rows, { shows, reviewsByShow: new Map([[SHOW.id, big()]]), outletRegistry: {}, D: 1 });
  assert.equal(n, 1);
  assert.deepEqual([rows[0].lowImpact, rows[0].strategy, rows[0].reselect], [true, null, null]);
  assert.deepEqual([rows[1].lowImpact, rows[1].strategy], [false, 'URL_FIND']);
  assert.equal(openDisposition(rows[0]).disposition, 'parked_low_impact');
});

test('ship-check: a filtered or sharded plan parks nothing (partial gap lists)', () => {
  assert.equal(LI.planFilterReason({}), null);
  for (const [k, v] of [['outlets', new Set(['x'])], ['show', 'a'], ['reviews', new Set(['a/b.json'])], ['classes', new Set(['NO_URL'])], ['recentOnly', true], ['historicOnly', true], ['shard', { i: 0, n: 4 }]]) {
    assert.ok(LI.planFilterReason({ [k]: v }), k);
  }
});

test('ship-check: an Unknown byline keeps the show open (recovery can change identity)', () => {
  const reviews = big().map((r, i) => (i === 40 ? { ...r, criticName: 'Unknown' } : r));
  const r = run([gapRow(99, { criticName: 'Unknown' })], reviews, 1);
  assert.equal(r.keys.size, 0);
  assert.equal(r.byShow.get(SHOW.id).reason, 'unknown_byline');
});

test('the nightly row carries the parked count from planCounts to the digest line (Gemini)', () => {
  const N = require('./gap-recovery-nightly.js');
  const counts = N.planCounts([{ reviewKey: 'a/2.json', lowImpact: true, skipped: [] }, { reviewKey: 'a/1.json', strategy: 'ARCHIVE', skipped: [] }]);
  const row = N.buildNightlyRow({ runId: 'r', status: 'ran', summary: {}, counts, ledgerRows: [], prevRows: [], ceiling: 10, nowMs: Date.parse('2026-12-16T08:00:00Z') });
  assert.equal(row.openParkedLowImpact, 1);
  assert.match(N.renderDigestLine([{ ...row, ts: '2026-12-16T08:00:00Z' }], Date.parse('2026-12-16T09:00:00Z')), /1 older one is parked because its full text/);
});
