import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const L = createRequire(import.meta.url)('./orphan-production-clusters.js');

const now = Date.parse('2026-11-20');
const cutoffMs = Date.parse('2024-11-20');
const show = (o) => ({ id: 'x', title: 'Good Night, Oscar', ...o });
const old = show({ id: 'good-night-oscar-2023', previewsStartDate: '2023-04-07', openingDate: '2023-04-24', closingDate: '2023-08-27' });
const ctxFor = (shows) => ({ byTitle: L.indexShows(shows), cutoffMs, now });
const rv = (d, extra = {}) => ({ wrongProduction: true, publishDate: d, outletId: 'guardian', ...extra });

test('review dated outside every same-title window is an orphan; inside a window it is covered', () => {
  assert.ok(L.orphanCandidate(rv('2025-08-08'), old, ctxFor([old])));
  const barbican = show({ id: 'god-2025', previewsStartDate: '2025-07-26', openingDate: '2025-08-06', closingDate: '2025-10-04' });
  assert.equal(L.orphanCandidate(rv('2025-08-08'), old, ctxFor([old, barbican])), null);
});
test('non-flagged, cross-market-noted, too-old and wrongShow reviews are not orphans', () => {
  const c = ctxFor([old]);
  assert.equal(L.orphanCandidate({ publishDate: '2025-08-08' }, old, c), null);
  assert.equal(L.orphanCandidate(rv('2025-08-08', { wrongProductionNote: 'Cross-market review' }), old, c), null);
  assert.equal(L.orphanCandidate(rv('2023-08-08'), old, c), null);
  assert.equal(L.orphanCandidate(rv('2025-08-08', { wrongShow: true }), old, c), null);
});
test('clusters split on date gap, group by title+market, count every orphan it is given (URL dedupe happens in findOrphans)', () => {
  const mk = (hostId, d, market = 'west-end') => ({ hostId, title: 'Cat on a Hot Tin Roof', file: 'f', ms: Date.parse(d), outletId: 'o', market });
  const cl = L.clusterOrphans([mk('h1', '2024-12-17'), mk('h2', '2024-12-18'), mk('h1', '2026-05-01'), mk('h3', '2024-12-19', 'broadway')]);
  assert.equal(cl.length, 3);
  assert.equal(cl[0].count, 2);
  assert.deepEqual(Object.keys(cl[0].hosts).sort(), ['h1', 'h2']);
});
test('proposeEntry carries estimate and validation requirement', () => {
  const [c] = L.clusterOrphans([{ hostId: 'h', title: 'Good Night, Oscar', file: 'f', ms: Date.parse('2025-08-07'), outletId: 'o', market: 'west-end' }]);
  const p = L.proposeEntry(c);
  assert.equal(p.proposedId, 'good-night-oscar-west-end-2025');
  assert.match(p.needsValidation, /validate-show-venue/);
});

test('proposed ids follow the shows.json slug rule (apostrophes dropped, & -> and)', () => {
  const c = (title) => ({ title, titleKey: L.normTitle(title), market: 'west-end', firstMs: Date.parse('2026-02-25'), lastMs: Date.parse('2026-06-23'), count: 7, hosts: {} });
  assert.equal(L.proposeEntry(c('Who’s Afraid of Virginia Woolf?')).proposedId, 'whos-afraid-of-virginia-woolf-west-end-2026');
  assert.equal(L.proposeEntry(c('Marie & Rosetta')).proposedId, 'marie-and-rosetta-west-end-2026');
});

test('a proposed id never reuses an existing show id (second same-year production takes -2)', () => {
  const c = { title: 'Who’s Afraid of Virginia Woolf?', titleKey: 'x', market: 'west-end', firstMs: Date.parse('2026-02-25'), lastMs: Date.parse('2026-06-23'), count: 7, hosts: {} };
  assert.equal(L.proposeEntry(c, new Set(['whos-afraid-of-virginia-woolf-west-end-2026'])).proposedId, 'whos-afraid-of-virginia-woolf-west-end-2026-2');
  assert.equal(L.proposeEntry(c, new Set(['whos-afraid-of-virginia-woolf-west-end-2026', 'whos-afraid-of-virginia-woolf-west-end-2026-2'])).proposedId, 'whos-afraid-of-virginia-woolf-west-end-2026-3');
});

test('urlKey folds www, query, hash, trailing slash and case so duplicate copies match (BRO-7959)', () => {
  const a = L.urlKey('https://www.NYTimes.com/2025/04/24/theater/pirates.html?smid=x#top');
  assert.equal(a, L.urlKey('http://nytimes.com/2025/04/24/theater/pirates.html'));
  assert.equal(L.urlKey('https://a.com/x/'), L.urlKey('https://a.com/x'));
  assert.notEqual(L.urlKey('https://a.com/x'), L.urlKey('https://a.com/y'));
});

test('urlKey keeps identifying query params but drops tracking ones; titlesCompatible is prefix-based (BRO-7959)', () => {
  assert.notEqual(L.urlKey('https://a.com/r.php?id=1'), L.urlKey('https://a.com/r.php?id=2'));
  assert.equal(L.urlKey('https://a.com/r?id=1&utm_source=x'), L.urlKey('https://a.com/r?id=1'));
  assert.ok(L.titlesCompatible('imeverywoman', 'imeverywomanthechakakhanmusical'));
  assert.ok(!L.titlesCompatible('seagull', 'threesisters'));
});

// BRO-8093 class guard: the gate decision end to end (findOrphans -> clusterOrphans -> gateKeyTotals -> gateFailures).
// Reverting a rehome (production not in shows.json, reviews parked flagged on the old same-title show) must turn the gate red.
test('gate: a missing production fails, adding it + rehoming passes, and the revert view fails again', () => {
  const nowG = Date.parse('2026-11-20');
  const host = { id: 'good-night-oscar-2023', title: 'Good Night, Oscar', previewsStartDate: '2023-04-07', openingDate: '2023-04-24', closingDate: '2023-08-27' };
  const added = { id: 'good-night-oscar-off-west-end-2025', title: 'Good Night, Oscar', previewsStartDate: '2025-07-26', openingDate: '2025-08-06', closingDate: '2025-10-04' };
  const outlets = { guardian: { region: 'london' } };
  const parked = [1, 2, 3, 4].map((n) => [host.id, `guardian--c${n}.json`, { wrongProduction: true, publishDate: `2025-08-0${n + 4}`, outletId: 'guardian', url: `https://x.co.uk/r${n}` }]);
  const runGate = (records, shows) => L.gateFailures(L.gateKeyTotals(L.clusterOrphans(L.findOrphans(records, shows, outlets, nowG)), 3), {});
  // before the fix: 4 parked reviews, no 2025 production -> red
  const red = runGate(parked, [host]);
  assert.equal(red.length, 1);
  assert.equal(red[0].key, 'goodnightoscar|west-end');
  assert.equal(red[0].count, 4);
  // after the fix: show added, reviews moved with reroutedFrom -> green
  const fixed = parked.map(([, f, j]) => [added.id, f, { ...j, wrongProduction: false, reroutedFrom: host.id }]);
  assert.deepEqual(runGate(fixed, [host, added]), []);
  // the show added but reviews still parked are covered by its window -> green too
  assert.deepEqual(runGate(parked, [host, added]), []);
  // revertRehome of the fixed state reproduces the red, without mutating its inputs
  const v = L.revertRehome(fixed, [host, added], new Set([added.id]), new Set([added.id]));
  assert.equal(runGate(v.records, v.shows).length, 1);
  assert.equal(fixed[0][2].wrongProduction, false);
  // a pre-existing rehome target kept in shows (--keep-shows) covers its own window -> no false red
  const k = L.revertRehome(fixed, [host, added], new Set(), new Set([added.id]));
  assert.deepEqual(runGate(k.records, k.shows), []);
});

test('revertRehome leaves non-orphan (different-title) reroutes in place and reports hosts missing from shows', () => {
  const target = { id: 'oscar-2025', title: 'Good Night, Oscar', openingDate: '2025-08-06' };
  const other = { id: 'cats-2016', title: 'Cats', openingDate: '2016-07-31' };
  const recs = [
    ['oscar-2025', 'a.json', { reroutedFrom: 'cats-2016' }],
    ['oscar-2025', 'b.json', { reroutedFrom: 'gone-2023' }],
  ];
  const v = L.revertRehome(recs, [target, other], new Set(), new Set(['oscar-2025']));
  assert.equal(v.records[0][0], 'oscar-2025');
  assert.equal(v.records[1][0], 'gone-2023');
  assert.deepEqual(v.missingHosts, ['oscar-2025/b.json -> gone-2023']);
});

test('gate: a flagged copy whose URL is live elsewhere is not counted; baseline ratchet allows equal, fails growth', () => {
  const nowG = Date.parse('2026-11-20');
  const host = { id: 'h-2010', title: 'When We Are Married', openingDate: '2010-01-01', closingDate: '2010-03-01' };
  const other = { id: 'h-other-2023', title: 'When We Are Married', openingDate: '2023-01-01', closingDate: '2023-02-01' };
  const recs = [0, 1, 2].map((n) => [host.id, `o--c${n}.json`, { wrongProduction: true, publishDate: '2025-06-10', outletId: 'o', url: `https://a.co.uk/${n}` }]);
  const live = recs.map(([, f, j]) => [other.id, `live-${f}`, { url: j.url, publishDate: '2023-01-10' }]);
  assert.equal(L.findOrphans([...recs, ...live], [host, other], {}, nowG).length, 0);
  const totals = L.gateKeyTotals(L.clusterOrphans(L.findOrphans(recs, [host, other], {}, nowG)), 3);
  assert.deepEqual(L.gateFailures(totals, { 'whenwearemarried|west-end': 3 }), []);
  assert.equal(L.gateFailures(totals, { 'whenwearemarried|west-end': 2 }).length, 1);
});

test('gate: one review copied (all flagged) onto several same-title hosts counts once (BRO-7959 Bat Boy)', () => {
  const nowG = Date.parse('2026-12-09');
  const hosts = ['bat-boy-regional-2026', 'bat-boy-the-musical-regional-2026', 'bat-boy-the-musical-regional-2026-workhouse'].map((id) => ({ id, title: 'Bat Boy: The Musical', openingDate: '2026-09-27', closingDate: '2026-11-08' }));
  const recs = hosts.map((h, i) => [h.id, 'nytimes--elisabeth-vincentelli.json', { wrongProduction: true, publishDate: '2025-10-30', outletId: 'nytimes', url: i ? 'https://www.nytimes.com/2025/10/30/theater/bat-boy-the-musical-review.html' : 'https://nytimes.com/2025/10/30/theater/bat-boy-the-musical-review.html?smid=x' }]);
  const orphans = L.findOrphans(recs, hosts, {}, nowG);
  assert.equal(orphans.length, 1);
  assert.deepEqual(L.gateFailures(L.gateKeyTotals(L.clusterOrphans(orphans), 3), {}), []);
  // three distinct reviews still make a cluster that fails the gate
  const distinct = recs.map(([id, f, j], i) => [id, f, { ...j, url: `https://a.com/r${i}` }]);
  assert.equal(L.gateFailures(L.gateKeyTotals(L.clusterOrphans(L.findOrphans(distinct, hosts, {}, nowG)), 3), {}).length, 1);
});

test('the same URL flagged on two different-title hosts (a roundup) stays two orphans (BRO-7959)', () => {
  const nowG = Date.parse('2026-12-09');
  const a = { id: 'bat-boy-regional-2026', title: 'Bat Boy', openingDate: '2026-09-27' };
  const b = { id: 'urinetown-regional-2026', title: 'Urinetown', openingDate: '2026-09-27' };
  const j = { wrongProduction: true, publishDate: '2025-10-30', outletId: 'o', url: 'https://a.com/fall-roundup' };
  assert.equal(L.findOrphans([[a.id, 'o--x.json', j], [b.id, 'o--x.json', j]], [a, b], {}, nowG).length, 2);
});

// BRO-10035: a London run whose reviews are parked on a later Broadway page, years back.
const hostE = { id: 'act-2016', title: 'Act of Mercy', category: 'broadway', previewsStartDate: '2016-05-01', openingDate: '2016-06-01', closingDate: '2016-09-01' };
const outletsE = Object.fromEntries(['guardian', 'telegraph', 'thestage', 'times-uk'].map((o) => [o, { region: 'uk' }]));
const parkedE = (n = 4, extra = {}) => ['guardian', 'telegraph', 'thestage', 'times-uk'].slice(0, n).map((o, i) => [hostE.id, `${o}--c${i}.json`,
  { wrongProduction: true, outletId: o, publishDate: `2013-10-1${i}`, wrongProductionNote: `Cross-market: London outlet "${o}" reviewing broadway show`, url: `https://${o}.co.uk/2013-${i}`, ...extra }]);
const nowE = Date.parse('2026-12-27');
const openE = (recs, shows, verdicts = []) => L.unsettledEarlierRuns(L.findEarlierRunOrphans(recs, shows, outletsE, nowE), verdicts);

test('BRO-10035: a 2013 run with no page is raised by the all-years pass and missed by the two-year gate', () => {
  assert.equal(L.findOrphans(parkedE(), [hostE], outletsE, nowE).length, 0, 'the old gate cannot see it');
  const open = openE(parkedE(), [hostE]);
  assert.equal(open.length, 1);
  assert.equal(open[0].count, 4);
  assert.equal(openE(parkedE(3), [hostE]).length, 0, 'three outlets stay quiet');
});

test('BRO-10035: a page, a shared earlier run or a verdict settles it; an unshared earlier run does not', () => {
  const page = { id: 'act-we-2013', title: 'Act of Mercy', category: 'west-end', openingDate: '2013-10-09', closingDate: '2013-12-01' };
  assert.equal(openE(parkedE(), [hostE, page]).length, 0);
  const run = { openingDate: '2013-10-09', closingDate: '2013-12-01', venue: 'Donmar Warehouse' };
  assert.equal(openE(parkedE(), [{ ...hostE, priorRuns: [run] }]).length, 0);
  assert.equal(openE(parkedE(), [{ ...hostE, priorRuns: [{ ...run, inheritReviews: false }] }]).length, 1);
  const key = openE(parkedE(), [hostE])[0].key;
  assert.equal(openE(parkedE(), [hostE], [{ key, from: '2013-10-01', to: '2013-10-20', verdict: 'tour', reason: 'x' }]).length, 0);
  assert.equal(openE(parkedE(), [hostE], [{ key, from: '2010-10-01', to: '2010-10-20', verdict: 'tour', reason: 'x' }]).length, 1, 'a verdict on another year does not hide it');
});

test('BRO-10035: tour, fringe and pre-2010 London notes are not raised', () => {
  assert.equal(openE(parkedE(4, { wrongProductionNote: 'UK tour review' }), [hostE]).length, 0);
  assert.equal(openE(parkedE().map(([a, f, j], i) => [a, f, { ...j, publishDate: `2008-10-1${i}` }]), [hostE]).length, 0);
});

test('BRO-10035: "2:22 - A Ghost Story" keeps its whole title as the key', () => {
  assert.equal(L.normTitle('2:22 - A Ghost Story'), '222aghoststory');
  assert.equal(L.normTitle('Oliver! - The Musical'), 'oliver');
});

test('BRO-10035: a malformed verdict row is reported, a good one is not', () => {
  const good = { key: 'act|west-end', from: '2013-10-01', to: '2013-10-20', verdict: 'covered', reason: 'x' };
  assert.deepEqual(L.verdictProblems([good]), []);
  for (const bad of [{ ...good, key: 'Act|west-end' }, { ...good, from: '2014-01-01' }, { ...good, to: 'soon' }, { ...good, reason: '' }]) assert.equal(L.verdictProblems([good, bad]).length, 1);
  assert.equal(L.verdictProblems(undefined).length, 1);
});

test('BRO-10035: a Broadway run on at the same time does not hide a London one', () => {
  const bway = { id: 'act-bway-2013', title: 'Act of Mercy', category: 'broadway', openingDate: '2013-10-09', closingDate: '2013-12-01' };
  assert.equal(openE(parkedE(), [hostE, bway]).length, 1);
  assert.equal(openE(parkedE(), [hostE, { ...bway, category: 'west-end' }]).length, 0);
});

test('BRO-10035: a run whose reviews were only rejected by the scorer, never flagged, is raised too', () => {
  const rejected = parkedE().map(([a, f, j]) => [a, f, { ...j, wrongProduction: undefined, wrongProductionNote: undefined, rejectionReason: 'wrong_production', rejectedAt: '2026-02-05T01:29:07.264Z', fullText: 'A real review. '.repeat(60) }]);
  assert.equal(openE(rejected, [hostE]).length, 1);
  assert.equal(openE(rejected.map(([a, f, j]) => [a, f, { ...j, rejectionReason: 'not_a_review' }]), [hostE]).length, 0);
  assert.equal(openE(rejected.map(([a, f, j]) => [a, f, { ...j, rejectionReasoning: 'claude: this is the UK tour, not the run on this page' }]), [hostE]).length, 0, 'a tour named only in the rejection');
  assert.equal(openE(rejected.map(([a, f, j]) => [a, f, { ...j, rejectionReasoning: 'claude: a tour de force at the Donmar, not this page' }]), [hostE]).length, 1);
  assert.equal(openE(rejected.map(([a, f, j]) => [a, f, { ...j, wrongProductionOverride: true }]), [hostE]).length, 0, 'a cleared verdict means the review is live here');
});
