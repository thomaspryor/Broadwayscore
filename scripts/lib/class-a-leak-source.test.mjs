// BRO-8229 (recurrence class "audit review contamination"): 9 red stretches of the
// zero-tolerance class-A gate, Nov 9 - Dec 13 2026. The clear side (auto-clears
// stripping a class-A flag) was closed on 2026-11-24 by class-a-autoclear-veto.test.mjs.
// This guards the two remaining paths:
//   1. FLAG side: nothing ever SET wrongProduction on a class-A file the date guard
//      cannot see (own window open-ended or wrong), so it stayed live until a human
//      moved it (its-a-wonderful-life 2023 <- 2026-12-02 review, 48h red, BRO-9237).
//   2. GATE side: a file a collector just wrote is class A before the next rebuild
//      flags it; the per-push gate counted it although reviews.json never showed it
//      (the-secret-garden-1991, arcadia-1995: red for one rebuild cycle, each filed a card).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { makeClassAVeto, shouldFlagClassALeak, CLASS_A_FLAG_REASON } = require('./cross-market-contamination.js');
const { isClassAPossiblyLive, countLiveCrossMarketLeaks, shouldBlockContaminationGate } = require('./contamination-gate.js');
const { buildWpLiveIndex } = require('./wp-live-scored-check.js');
const { parseDate } = require('./date-utils.js');

// Real shows.json rows of the BRO-9237 incident (closingDate of the 2023 run was
// copied from the 2026 run, so no date guard could flag the 2026 review).
const shows = [
  { id: 'its-a-wonderful-life-live-in-chicago-regional-2023', title: "It's a Wonderful Life: Live in Chicago", openingDate: '2023-12-10', closingDate: '2026-12-27', category: 'regional', market: 'regional' },
  { id: 'its-a-wonderful-life-live-in-chicago-regional-2026', title: "It's a Wonderful Life: Live in Chicago", openingDate: '2026-11-26', closingDate: '2026-12-27', category: 'regional', market: 'regional' },
  { id: 'arcadia-1995', title: 'Arcadia', openingDate: '1995-03-30', closingDate: '1995-08-27', category: 'broadway', market: 'broadway' },
  { id: 'arcadia-west-end-2026', title: 'Arcadia', openingDate: '2026-01-29', category: 'west-end', market: 'west-end' },
  { id: 'wicked-tour-2021', title: 'Wicked', openingDate: '2021-08-20', category: 'tour', market: 'tour' },
];
const by = Object.fromEntries(shows.map(s => [s.id, s]));
const classify = makeClassAVeto(shows, parseDate).classify;
const leak = { showId: 'its-a-wonderful-life-live-in-chicago-regional-2023', outletId: 'chicagoonstage', criticName: 'Karen Topham', publishDate: '2026-12-02', url: 'https://chicagoonstage.com/25th-anniversary-production-of-its-a-wonderful-life/' };

test('flag side: the BRO-9237 leak is class A and names the sibling run', () => {
  const ca = classify(leak, by[leak.showId]);
  assert.equal(ca.isClassA, true);
  assert.equal(ca.sibId, 'its-a-wonderful-life-live-in-chicago-regional-2026');
  assert.equal(shouldFlagClassALeak(leak, { classA: ca.isClassA }), true);
});

test('flag side: a rescue flag (allowCrossMarket / allowEarlyDate) does not exempt a leak', () => {
  assert.equal(shouldFlagClassALeak({ ...leak, allowCrossMarket: true }, { classA: true }), true);
  assert.equal(shouldFlagClassALeak({ ...leak, allowEarlyDate: true }, { classA: true }), true);
});

test('flag side: human verdicts, lane holds, audit allowlist and own-run reviews are left alone', () => {
  assert.equal(shouldFlagClassALeak(leak, { classA: false }), false);
  assert.equal(shouldFlagClassALeak(leak, { classA: true, laneHeld: true }), false);
  assert.equal(shouldFlagClassALeak(leak, { classA: true, humanCleared: true }), false);
  assert.equal(shouldFlagClassALeak({ ...leak, wrongProductionManualClear: true }, { classA: true }), false);
  assert.equal(shouldFlagClassALeak({ ...leak, wrongProductionOverride: true }, { classA: true }), false);
  assert.equal(shouldFlagClassALeak({ ...leak, wrongProduction: true }, { classA: true }), false, 'already flagged: no rewrite');
  assert.equal(classify({ ...leak, _auditAllowCrossMarket: true }, by[leak.showId]).isClassA, false);
  assert.equal(classify({ ...leak, publishDate: '2023-12-12' }, by[leak.showId]).isClassA, false, 'the 2023 run\'s own review');
  assert.equal(classify({ ...leak, publishDate: '2021-08-25' }, by['wicked-tour-2021']).isClassA, false, 'tour folders exempt');
});

test('flag side wiring: rebuild stamps class-A leaks through the shared predicate, before the skips', () => {
  const src = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  const i = src.indexOf('shouldFlagClassALeak(d, { classA: ca.isClassA');
  assert.ok(i > 0, 'rebuild-all-reviews.js must call shouldFlagClassALeak with the classify() verdict');
  const block = src.slice(i, i + 1500);
  assert.match(block, /isIncludableForRebuild\(d, showRecord, fp\)/);
  assert.match(block, /d\.wrongProduction = true;/);
  assert.match(block, /CLASS_A_FLAG_REASON/);
  // Must run before the reroute / allowEarlyDate skips that used to let leaks through.
  assert.ok(i < src.indexOf('if (d.routedFromShowId) continue;'), 'class-A flag must precede the routedFromShowId skip');
  assert.ok(i < src.indexOf('if (d.allowEarlyDate) continue;'), 'class-A flag must precede the allowEarlyDate skip');
  assert.equal(CLASS_A_FLAG_REASON, 'class-a-sibling-run');
});

const norm = { normalizeOutlet: s => String(s || '').toLowerCase(), normalizeUrl: s => String(s || '').toLowerCase().replace(/\/$/, ''), normalizeCritic: s => (s ? String(s).toLowerCase() : 'unknown') };

test('gate side: a class-A file not yet in reviews.json is pending, not a leak', () => {
  const idx = buildWpLiveIndex([{ showId: 'arcadia-1995', outletId: 'nytimes', criticName: 'Vincent Canby', url: 'https://nytimes.com/arcadia' }], norm);
  const arcadia = { showId: 'arcadia-1995', outletId: 'times-uk', criticName: 'Benedict Nightingale', url: 'https://www.thetimes.com/arcadia-how-tom' };
  assert.equal(isClassAPossiblyLive(idx, arcadia, norm), false);
  assert.equal(countLiveCrossMarketLeaks([{ live: false }]), 0);
  assert.equal(shouldBlockContaminationGate({ crossMarketLeaks: countLiveCrossMarketLeaks([{ live: false }]), strictHits: 1, floor: 25 }), false);
});

test('gate side: a class-A file that IS live still blocks; unknowns fail closed', () => {
  const live = [{ showId: leak.showId, outletId: leak.outletId, criticName: leak.criticName, url: leak.url }];
  const idx = buildWpLiveIndex(live, norm);
  assert.equal(isClassAPossiblyLive(idx, leak, norm), true, 'url match');
  assert.equal(isClassAPossiblyLive(idx, { ...leak, url: leak.url + '?moved=1' }, norm), true, 'named-critic match survives a url change');
  assert.equal(isClassAPossiblyLive(null, leak, norm), true, 'reviews.json unreadable');
  assert.equal(isClassAPossiblyLive(idx, { showId: 'x', outletId: 'y' }, norm), true, 'no url, no critic: cannot prove absence');
  assert.equal(countLiveCrossMarketLeaks([{ live: true }, {}, { live: false }]), 2, 'missing live field counts');
  assert.equal(shouldBlockContaminationGate({ crossMarketLeaks: 1, strictHits: 1, floor: 25 }), true);
});

test('gate side wiring: the audit counts only live class-A hits in --gate', () => {
  const src = fs.readFileSync(new URL('../audit-review-contamination.js', import.meta.url), 'utf8');
  assert.match(src, /const crossMarketLeaks = countLiveCrossMarketLeaks\(hits\.A_cross_market\);/);
  assert.match(src, /live: isClassAPossiblyLive\(wpLiveIndex,/);
  assert.match(src, /shouldRunClass\('B'\) \|\| shouldRunClass\('A'\)/, 'liveness index must be built when only class A runs');
});

// ── ship-check follow-ups ─────────────────────────────────────────────────────
const { shouldReleaseClassALeakFlag, buildSiblingIdsMap, buildSiblingOpeningsMap } = require('./cross-market-contamination.js');

test('flag side: a wrongProductionCleared human verdict is respected', () => {
  assert.equal(shouldFlagClassALeak({ ...leak, wrongProductionCleared: true }, { classA: true }), false);
});

test('release: our own flag lifts once the file is no longer class A; nobody else\'s does', () => {
  const ours = { ...leak, wrongProduction: true, wrongProductionReason: CLASS_A_FLAG_REASON };
  assert.equal(shouldReleaseClassALeakFlag(ours, { classA: false, computable: true }), true);
  assert.equal(shouldReleaseClassALeakFlag(ours, { classA: true, computable: true }), false);
  assert.equal(shouldReleaseClassALeakFlag(ours, { classA: false, computable: false }), false, 'missing evidence is not a release');
  assert.equal(shouldReleaseClassALeakFlag({ ...ours, _auditAllowCrossMarket: true }, { classA: false }), true, 'audit allowlist releases');
  assert.equal(shouldReleaseClassALeakFlag(ours, { classA: false, computable: true, held: true }), false, 'human hold wins');
  assert.equal(shouldReleaseClassALeakFlag({ ...ours, wrongProductionReason: 'prior-run-republish' }, { classA: false, computable: true }), false);
  const src = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /shouldReleaseClassALeakFlag\(d, \{ classA: caRelease\.isClassA, computable: caRelease\.thisDiff != null, held: isWrongProductionHeld\(d\) \}\)/);
});

test('sibId map stays aligned with the openings map (unparseable sibling openings skipped in both)', () => {
  const s2 = [
    { id: 'x-2001', title: 'X', openingDate: '2001-01-01' },
    { id: 'x-tba', title: 'X', openingDate: 'TBA' },
    { id: 'x-2010', title: 'X', openingDate: '2010-05-05' },
    { id: 'x-none', title: 'X' },
    { id: 'x-2020', title: 'X', openingDate: '2020-02-02' },
  ];
  const ids = buildSiblingIdsMap(s2, parseDate); const op = buildSiblingOpeningsMap(s2, parseDate);
  for (const s of s2) assert.equal(ids.get(s.id).length, op.get(s.id).length, s.id);
  assert.deepEqual(ids.get('x-2001'), ['x-2010', 'x-2020']);
  const c = makeClassAVeto(s2, parseDate).classify({ publishDate: '2020-02-10' }, s2[0]);
  assert.equal(c.isClassA, true); assert.equal(c.sibId, 'x-2020');
});

test('gate side: an unnamed file whose url moved still counts as live when its outlet is live on the show', () => {
  const idx = buildWpLiveIndex([{ showId: 'arcadia-1995', outletId: 'times-uk', criticName: null, url: 'https://www.thetimes.com/new-url' }], norm);
  const f = { showId: 'arcadia-1995', outletId: 'times-uk', criticName: 'Unknown', url: 'https://www.thetimes.com/old-url' };
  const n2 = { ...norm, normalizeCritic: s => (!s || /^unknown$/i.test(s) ? 'unknown' : String(s).toLowerCase()) };
  assert.equal(isClassAPossiblyLive(idx, f, n2), true);
  assert.equal(isClassAPossiblyLive(idx, { ...f, showId: 'arcadia-west-end-2026' }, n2), false);
});

test('gate side: a file with no outlet fails closed; pending hits are taken off the floor count', () => {
  const idx = buildWpLiveIndex([], norm);
  assert.equal(isClassAPossiblyLive(idx, { showId: 'arcadia-1995', outletId: undefined, url: 'https://x/y', criticName: 'A B' }, norm), true);
  const src = fs.readFileSync(new URL('../audit-review-contamination.js', import.meta.url), 'utf8');
  assert.match(src, /outletId: d\.outletId \|\| d\.outlet \|\| f\.split\('--'\)\[0\]/);
  assert.match(src, /const gateStrictHits = strictHits - pendingClassA;/);
  assert.match(src, /shouldBlockContaminationGate\(\{ crossMarketLeaks, strictHits: gateStrictHits/);
});

test('flag side: unreliable dates (awaiting refetch, model-guessed) never stamp; unknown outlet fails closed', () => {
  assert.equal(shouldFlagClassALeak(leak, { classA: true, dateUnreliable: true }), false);
  assert.equal(shouldFlagClassALeak({ ...leak, dateSource: 'llm-scoring' }, { classA: true }), false);
  const src = fs.readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /dateUnreliable: shouldWithholdStaleExclusionFlag\(d\)/);
  assert.equal(isClassAPossiblyLive(buildWpLiveIndex([], norm), { showId: 's', outletId: 'unknown', url: 'https://x', criticName: 'A' }, norm), true);
});
