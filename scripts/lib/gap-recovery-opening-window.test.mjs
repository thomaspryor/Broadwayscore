// BRO-7389: NYT text recovery must run inside the opening window, not only at
// the 01:30 nightly. Run: node --test scripts/lib/gap-recovery-opening-window.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([])); // never the live shows.json
const { selectOpeningWindowShows, driverArgsFor, inNightlyWindow, runWouldReachNightly, subscriberOutletsFor, outletHomeMarket, loadRegistry, NIGHTLY_GUARD_MARGIN_MIN } = require('./gap-recovery-opening-window.js');
const { ADAPTERS } = require('./browser-outlet-adapters.js');
// The tracked outlet registry, loaded the way the module loads it (a code-reviewed config table, BRO-7101).
const REGISTRY = loadRegistry();
const outletsOf = (args) => args.find((a) => a.startsWith('--outlet=')).slice('--outlet='.length).split(',');
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const SHOWS = [
  { id: 'the-verge-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-05', status: 'open' },
  { id: 'the-unbelievers-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-05', status: 'open' },
  { id: 'the-charioteer-off-broadway-2026', category: 'off-broadway', openingDate: '2026-11-08', status: 'open' },
  { id: 'old-show', category: 'broadway', openingDate: '2026-09-01', status: 'open' },
  { id: 'cancelled-show', category: 'broadway', openingDate: '2026-11-08', status: 'cancelled' },
  { id: 'regional', category: 'regional', openingDate: '2026-11-08', status: 'open' },
];

test('the three BRO-7389 shows are in the window on their opening night + 1 day', () => {
  const ids = selectOpeningWindowShows(SHOWS, { nowMs: Date.parse('2026-11-06T03:00:00Z') });
  assert.ok(ids.includes('the-verge-off-broadway-2026'));
  assert.ok(ids.includes('the-unbelievers-off-broadway-2026'));
  const ids2 = selectOpeningWindowShows(SHOWS, { nowMs: Date.parse('2026-11-09T03:00:00Z') });
  assert.ok(ids2.includes('the-charioteer-off-broadway-2026'));
});

test('old, cancelled and non-NY/WE shows are not in the window', () => {
  const ids = selectOpeningWindowShows(SHOWS, { nowMs: Date.parse('2026-11-09T03:00:00Z') });
  assert.deepEqual(ids.filter((i) => ['old-show', 'cancelled-show', 'regional'].includes(i)), []);
});

test('a show whose window passed drops out (4 days)', () => {
  const ids = selectOpeningWindowShows(SHOWS, { nowMs: Date.parse('2026-11-15T03:00:00Z') });
  assert.ok(!ids.includes('the-verge-off-broadway-2026'));
});

test('a New York show runs NYT (the only unattended NY subscriber adapter today), live, for the show', () => {
  assert.deepEqual(driverArgsFor('x', 'broadway'), ['--show=x', '--outlet=nytimes', '--recent-only']);
  assert.throws(() => driverArgsFor('x'), /no subscriber outlet/);
});

test('a launchd job runs the opening-window script on a sub-hour interval', () => {
  const plist = fs.readFileSync(path.join(ROOT, 'scripts/launchd/com.broadwayscore.gap-recovery-opening-window.plist'), 'utf8');
  assert.match(plist, /gap-recovery-opening-window\.js/);
  const m = plist.match(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/);
  assert.ok(m && Number(m[1]) <= 3600, 'interval must be <= 1h');
});

test('ticks stay out of the nightly window', () => {
  assert.equal(inNightlyWindow(new Date(2026, 10, 9, 1, 30)), true);
  assert.equal(inNightlyWindow(new Date(2026, 10, 9, 12, 0)), false);
});

// BRO-8215 class guard: every market the window selects must have a subscriber outlet, and the UK
// openings that missed The Stage's text at the first pass must be selected and routed to thestage.
test('BRO-8215: off-west-end / west-end openings recover thestage text in the window', () => {
  const uk = [
    { id: 'act-of-god-off-west-end-2026', category: 'off-west-end', openingDate: '2026-11-11', status: 'open' },
    { id: 'eurotrash-off-west-end-2026', category: 'off-west-end', openingDate: '2026-11-17', status: 'open' },
    { id: 'the-ugly-one-off-west-end-2026', category: 'off-west-end', openingDate: '2026-11-20', status: 'open' },
    { id: 'cloud-9-west-end-2026', category: 'west-end', openingDate: '2026-11-10', status: 'open' },
  ];
  const ids = selectOpeningWindowShows(uk, { nowMs: Date.parse('2026-11-12T03:00:00Z') });
  assert.ok(ids.includes('act-of-god-off-west-end-2026'));
  assert.ok(ids.includes('cloud-9-west-end-2026'));
  assert.ok(outletsOf(driverArgsFor('act-of-god-off-west-end-2026', 'off-west-end')).includes('thestage'));
  assert.ok(outletsOf(driverArgsFor('x', 'west-end')).includes('thestage'));
  assert.deepEqual(outletsOf(driverArgsFor('y', 'off-broadway')), ['nytimes']);
});

test('regional shows are still not selected', () => {
  assert.deepEqual(selectOpeningWindowShows([{ id: 'r', category: 'regional', openingDate: '2026-11-08', status: 'open' }], { nowMs: Date.parse('2026-11-09T03:00:00Z') }), []);
});

// BRO-8731 class guard: the window recovered ONE subscriber outlet per market, so the Times review of
// Fourteen Again (off-west-end, 2026-12-02) sat as a paywall stub 23:42Z to 03:00Z waiting for the
// nightly. Every unattended browser adapter's outlet must reach its home market's openings.
test('BRO-8731: a London opening recovers every unattended London subscriber outlet', () => {
  const uk = outletsOf(driverArgsFor('fourteen-again-off-west-end-2026', 'off-west-end'));
  for (const id of ['thestage', 'times-uk', 'sunday-times', 'telegraph', 'sunday-telegraph', 'financialtimes']) assert.ok(uk.includes(id), `${id} missing from ${uk}`);
  assert.deepEqual(outletsOf(driverArgsFor('x', 'west-end')), uk);
  assert.ok(!uk.includes('nytimes'), 'home region only: a show scores only its own country\'s reviews');
});

test('BRO-8731: every unattended adapter outlet is in the registry and routed to exactly one market', () => {
  const ny = subscriberOutletsFor('broadway');
  const uk = subscriberOutletsFor('west-end');
  for (const a of Object.values(ADAPTERS)) {
    if (a.nightly === false) continue;
    for (const id of a.outletIds) {
      assert.ok(REGISTRY[id], `${id} not in outlet-registry.json`);
      assert.equal(Number(ny.includes(id)) + Number(uk.includes(id)), 1, `${id} must be routed to exactly one market`);
    }
  }
});

test('BRO-8731: a low-yield adapter (nightly: false) is never named, since naming it would opt it in', () => {
  const off = Object.values(ADAPTERS).filter((a) => a.nightly === false).flatMap((a) => a.outletIds);
  assert.ok(off.length > 0, 'fixture: some adapter is nightly:false today');
  for (const cat of ['broadway', 'off-broadway', 'west-end', 'off-west-end']) {
    for (const id of off) assert.ok(!subscriberOutletsFor(cat).includes(id), `${id} named for ${cat}`);
  }
  const fake = { a: { nightly: false, outletIds: ['times-uk'] }, b: { outletIds: ['thestage'] } };
  assert.deepEqual(subscriberOutletsFor('west-end', { adapters: fake, registry: REGISTRY }), ['thestage']);
});

test('BRO-8731: the outlet list is sorted, so argv is deterministic', () => {
  const uk = subscriberOutletsFor('off-west-end');
  assert.deepEqual(uk, [...uk].sort());
});

test('BRO-8731: an adapter outlet missing from the registry fails loudly, never silently drops', () => {
  assert.throws(() => subscriberOutletsFor('west-end', { adapters: { z: { outletIds: ['no-such-outlet'] } }, registry: REGISTRY }), /not in outlet-registry/);
});

test('BRO-8731 review: a run that could still hold the lock at 01:20 (budget + margin) is not started', () => {
  assert.equal(NIGHTLY_GUARD_MARGIN_MIN, 10);
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 1, 0), 15), true);   // 01:00 + 15 + 10 = 01:25
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 0, 50), 15), false); // 00:50 + 25 = 01:15
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 0, 54), 15), false); // 00:54 + 25 = 01:19
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 0, 55), 15), true);  // 00:55 + 25 = 01:20
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 2, 0), 15), true);   // inside the window
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 3, 15), 15), false); // after it
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 23, 50), 15), false);
  assert.equal(runWouldReachNightly(new Date(2026, 11, 3, 23, 50), 100), true); // wraps past midnight into 01:20
});

test('BRO-8731 review: registry regions map explicitly; an unmapped region throws instead of defaulting to New York', () => {
  assert.equal(outletHomeMarket({ region: 'london' }), 'uk');
  assert.equal(outletHomeMarket({ region: 'uk' }), 'uk');
  assert.equal(outletHomeMarket({}), 'ny');
  assert.equal(outletHomeMarket({ region: 'nyc' }), 'ny');
  assert.throws(() => outletHomeMarket({ region: 'dual' }, 'x'), /maps to no market/);
  assert.throws(() => outletHomeMarket({ region: 'chicago' }, 'x'), /maps to no market/);
});

test('BRO-8731 review: the launcher keeps going past one bad show and turns paid fetch off for its driver runs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/gap-recovery-opening-window.js'), 'utf8');
  assert.match(src, /windowDriverEnv\(process\.env\)/); // GAP_RECOVERY_DISABLE_PAID is set in windowDriverEnv (asserted below)
  assert.match(src, /try \{ driverArgs = driverArgsFor\(/);
  const driver = fs.readFileSync(path.join(ROOT, 'scripts/gap-recovery-driver.js'), 'utf8');
  assert.match(driver, /GAP_RECOVERY_DISABLE_PAID === '1'\) runGates\.PAID_FETCH = \{ ok: false/);
});

// BRO-8491: class guard. The window job must run under a per-run accept ceiling, so a day whose
// backlog sweeps already hit the daily ceiling (44 >= 40 on 2026-12-16) cannot starve opening-night
// Times/Telegraph/FT recovery (the-kings-ransom-off-west-end-2026, cloud-9, jungle-book, fourteen-again).
test('window driver env uses a per-run ceiling, so the daily ceiling cannot starve it (BRO-8491)', (t) => {
  const { windowDriverEnv, WINDOW_RUN_CEILING } = require('./gap-recovery-opening-window.js');
  const L = require('./gap-recovery-ledger.js');
  const env = windowDriverEnv({ PATH: '/bin' });
  assert.equal(env.GAP_RECOVERY_RUN_CEILING, String(WINDOW_RUN_CEILING));
  assert.equal(env.GAP_RECOVERY_DISABLE_PAID, '1');
  assert.equal(L.runCeiling(env), WINDOW_RUN_CEILING); // driver takes run mode, not dailyCeiling()
  // the ledger state of 2026-12-16: 44 accepted today. Run mode ignores it; daily mode would stop at once.
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const ledger = path.join(makeTmpDir(t, 'bro8491-'), 'attempts.jsonl');
  const now = Date.now();
  fs.writeFileSync(ledger, Array.from({ length: 44 }, (_, i) => JSON.stringify({ ts: new Date(now).toISOString(), reviewKey: `s/r${i}.json`, outcome: 'recovered' })).join('\n') + '\n');
  assert.equal(L.ceilingReachedNow({ file: ledger, ceiling: L.dailyCeiling({}), nowMs: now }), true); // daily mode: starved
  assert.equal(L.ceilingReachedNow({ file: ledger, ceiling: L.runCeiling(env), runMode: true, acceptedThisRun: 0, nowMs: now }), false);
  assert.equal(windowDriverEnv({ GAP_RECOVERY_RUN_CEILING: '5' }).GAP_RECOVERY_RUN_CEILING, '5');
  assert.equal(windowDriverEnv({ GAP_RECOVERY_RUN_CEILING: 'abc' }).GAP_RECOVERY_RUN_CEILING, String(WINDOW_RUN_CEILING));
});

test('the opening-window script spawns the driver with windowDriverEnv (BRO-8491)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/gap-recovery-opening-window.js'), 'utf8');
  assert.match(src, /env:\s*windowDriverEnv\(/);
});

// BRO-8491: the window was keyed on openingDate alone. Real past cases, with the openingDate shows.json carried at the
// time, the hour the Times stub was filed, and the publish date on it. Each waited for the 01:30 nightly.
const LATE_FOUND = [
  // added to shows.json five days after it opened
  { id: 'cirque-alice-west-end-2026', category: 'off-west-end', previewsStartDate: '2026-12-12', openingDate: '2026-12-15', seen: '2026-12-20T21:43:40Z', pub: '2026-12-16' },
  // openingDate held the first-preview date until after 12-19 (really 2026-12-17)
  { id: 'mother-russia-off-west-end-2026', category: 'off-west-end', previewsStartDate: '2026-12-11', openingDate: '2026-12-11', seen: '2026-12-18T22:17:40Z', pub: '2026-12-18' },
  // a second Times review in the Sunday paper
  { id: 'cloud-9-west-end-2026', category: 'west-end', previewsStartDate: '2026-11-02', openingDate: '2026-11-10', seen: '2026-11-15T00:52:12Z', pub: '2026-11-14' },
  { id: 'the-jungle-book-west-end-2026', category: 'west-end', previewsStartDate: '2026-11-13', openingDate: '2026-11-30', seen: '2026-12-05T20:49:28Z', pub: '2026-12-05' },
];

test('BRO-8491: a Times review found after the opening window is recovered on the next ticks, not at 01:30', () => {
  const { selectTickShows } = require('./gap-recovery-opening-window.js');
  for (const c of LATE_FOUND) {
    const nowMs = Date.parse(c.seen) + 2 * 3600000;
    assert.ok(!selectOpeningWindowShows([c], { nowMs }).includes(c.id), `${c.id}: fixture must be outside the opening window`);
    const gap = { showId: c.id, outletId: 'times-uk', firstSeenAt: c.seen, publishDate: c.pub };
    assert.deepEqual(selectTickShows([c], [gap], { nowMs }), [c.id]);
    assert.deepEqual(selectTickShows([c], [], { nowMs }), [], 'no open gap, no driver run');
  }
});

test('BRO-8491: only fresh subscriber gaps of recent home-market shows qualify', () => {
  const { selectRecentGapShows } = require('./gap-recovery-opening-window.js');
  const show = { id: 's', category: 'west-end', openingDate: '2026-12-01', status: 'open' };
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const gap = { showId: 's', outletId: 'times-uk', firstSeenAt: '2026-12-19T00:00:00Z', publishDate: '2026-12-18' };
  const pick = (g = {}, s = {}) => selectRecentGapShows([{ ...show, ...s }], [{ ...gap, ...g }], { nowMs });
  assert.deepEqual(pick(), ['s']);
  assert.deepEqual(pick({ publishDate: null }), ['s']);
  assert.deepEqual(pick({ firstSeenAt: '2026-12-10T00:00:00Z' }), [], 'found long ago: nightly');
  assert.deepEqual(pick({ firstSeenAt: null }), []);
  assert.deepEqual(pick({ publishDate: '2025-12-01' }), [], 'old review newly found: nightly');
  assert.deepEqual(pick({ outletId: 'guardian' }), [], 'not a subscriber outlet');
  assert.deepEqual(pick({ outletId: 'nytimes' }), [], 'not a home-market outlet');
  assert.deepEqual(pick({}, { status: 'cancelled' }), []);
  assert.deepEqual(pick({}, { category: 'regional' }), []);
  assert.deepEqual(pick({}, { openingDate: '2026-06-01' }), [], 'long-running show');
});

test('BRO-8491: readOpenGaps reads real files: a textless Times stub is a gap, a complete review is not, other shows are not read', (t) => {
  const { readOpenGaps } = require('./gap-recovery-opening-window.js');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'bro8491-gaps-');
  const c = LATE_FOUND[0];
  const old = { id: 'old-west-end-2025', category: 'west-end', openingDate: '2025-01-01' };
  const stub = { outletId: 'times-uk', criticName: 'Clive Davis', url: 'https://www.thetimes.com/culture/theatre-dance/article/cirque-alice-review-southbank-fr6j2rz80', publishDate: c.pub, contentTier: 'stub', incompleteReason: 'scraper_garbage', firstSeenAt: c.seen };
  for (const id of [c.id, old.id]) {
    fs.mkdirSync(path.join(dir, id));
    fs.writeFileSync(path.join(dir, id, 'times-uk--clive-davis.json'), JSON.stringify({ showId: id, ...stub }));
  }
  fs.writeFileSync(path.join(dir, c.id, 'telegraph--a-critic.json'), JSON.stringify({ showId: c.id, ...stub, outletId: 'telegraph', url: 'https://www.telegraph.co.uk/theatre/x-review/', contentTier: 'complete', incompleteReason: undefined, fullText: 'A fine evening at the theatre. '.repeat(120) }));
  const gaps = readOpenGaps({ dir, shows: [c, old], published: null, nowMs: Date.parse(c.seen) + 3600000 });
  assert.deepEqual(gaps.map((g) => `${g.showId}/${g.outletId}`), [`${c.id}/times-uk`]);
  assert.equal(gaps[0].firstSeenAt, c.seen);
});

test('BRO-8491: the opening-window script selects through selectTickShows', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/gap-recovery-opening-window.js'), 'utf8');
  assert.match(src, /const ids = selectTickShows\(all, gaps\)/);
});
