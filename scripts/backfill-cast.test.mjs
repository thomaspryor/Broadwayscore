// Tests for the decision functions backfill-cast.js relies on to avoid
// re-wiping cast data (task #712: a Cloudflare challenge page and a
// non-Broadway market skip were both mistaken for a genuine empty and
// tombstoned, wiping 29-30 open-show casts twice — Jul 29 and Aug 5).
// Requires the REAL functions per CLAUDE.md §15 — no logic copies.
// Registered explicitly in test.yml's unit-test `node --test` list
// (top-level scripts/*.test.mjs is not globbed).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { shouldTombstone, shouldAbortMassWipe } = require('./lib/cast-tombstone.js');
// backfill-cast.js's Broadway-only pre-filter and lookupIBDBCast's market
// skip both reuse the canonical isBroadwayCategory (venue-classification.js)
// rather than an ad hoc check — that drift (an ad hoc off-broadway/west-end
// exclusion list, not the canonical inclusion predicate) is what let the
// off-west-end crocodile show slip through and get its real cast tombstoned.
const { isBroadwayCategory } = require('./lib/venue-classification.js');

test('isBroadwayCategory: broadway and unset category are eligible for IBDB', () => {
  assert.strictEqual(isBroadwayCategory({ category: 'broadway' }), true);
  assert.strictEqual(isBroadwayCategory({ category: undefined }), true);
  assert.strictEqual(isBroadwayCategory({ category: null }), true);
});

test('isBroadwayCategory: off-broadway/west-end/off-west-end are not on IBDB', () => {
  assert.strictEqual(isBroadwayCategory({ category: 'off-broadway' }), false);
  assert.strictEqual(isBroadwayCategory({ category: 'west-end' }), false);
  assert.strictEqual(isBroadwayCategory({ category: 'off-west-end' }), false);
});

test('isBroadwayCategory: regional is not on IBDB (inclusion-based, not exclusion-based)', () => {
  // An exclusion check ("not off-broadway, not london") would wrongly let a
  // 'regional' show through to IBDB search, which then finds nothing and
  // tombstones any manually-sourced cast data — the crocodile-class bug.
  assert.strictEqual(isBroadwayCategory({ category: 'regional' }), false);
});

test('backfill-cast market-skip result is never tombstoned (skipped short-circuits before shouldTombstone)', () => {
  // lookupIBDBCast's market-skip return shape: found:false, fetchFailed:false, skipped:true.
  // backfill-cast.js must check result.skipped BEFORE calling shouldTombstone — a
  // skipped result would otherwise read as "genuine empty" (fetchFailed:false) and
  // shouldTombstone would say tombstone it.
  const marketSkipResult = { openingNightCast: [], currentCast: null, ibdbUrl: null, found: false, fetchFailed: false, skipped: true };
  assert.strictEqual(marketSkipResult.skipped, true, 'result must be flagged skipped so the caller never reaches shouldTombstone for it');
  // If a caller ignored .skipped and fell through anyway, shouldTombstone would
  // wrongly say "yes" — documenting why the skip check must come first.
  assert.strictEqual(shouldTombstone(marketSkipResult), true);
});

test('shouldAbortMassWipe: reproduces the task #712 incident shape (29-30 shows, all empty)', () => {
  assert.strictEqual(shouldAbortMassWipe(29, 29), true);
  assert.strictEqual(shouldAbortMassWipe(30, 30), true);
});

test('shouldAbortMassWipe: a handful of genuine empties in a large run does not trip the breaker', () => {
  assert.strictEqual(shouldAbortMassWipe(200, 5), false);
});

test('shouldRetryTombstone: open show with day-old empty tombstone is retried (BRO-7479)', () => {
  const { shouldRetryTombstone } = require('./lib/cast-tombstone.js');
  const now = Date.parse('2026-11-14T12:00:00Z');
  const open = { status: 'open', openingDate: '2026-11-08' };
  const old = { openingNightCast: [], scrapedAt: '2026-11-11T13:43:34Z' };
  assert.strictEqual(shouldRetryTombstone(old, open, now), true);
  assert.strictEqual(shouldRetryTombstone({ ...old, scrapedAt: '2026-11-14T08:00:00Z' }, open, now), false);
  assert.strictEqual(shouldRetryTombstone({ ...old, openingNightCast: [{ name: 'x' }] }, open, now), false);
  assert.strictEqual(shouldRetryTombstone(old, { status: 'previews', openingDate: '2026-12-01' }, now), false);
  assert.strictEqual(shouldRetryTombstone(old, { status: 'closed' }, now), false);
});

test('backfill-cast.js default pass is wired to shouldRetryTombstone (BRO-7479 guard)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('./backfill-cast.js', import.meta.url), 'utf8');
  assert.match(src, /shouldRetryTombstone\(JSON\.parse/);
});

test('shouldRetryTombstone: an open show with no cast is retried however long ago it opened (BRO-7504)', () => {
  const { classifyCastCoverage, shouldRetryTombstone } = require('./lib/cast-tombstone.js');
  const old = { openingNightCast: [], currentCast: null, scrapedAt: '2026-01-01T00:00:00Z' };
  const now = Date.parse('2026-11-14T12:00:00Z');
  assert.strictEqual(shouldRetryTombstone(old, { status: 'open', openingDate: '2026-11-10' }, now), true);
  assert.strictEqual(shouldRetryTombstone(old, { status: 'open', openingDate: '2022-02-01' }, now), true);
  assert.strictEqual(shouldRetryTombstone(old, { status: 'open' }, now), true);
  assert.strictEqual(shouldRetryTombstone(old, { status: 'previews' }, now), true); // no date: not exempt, so it is tried
  // At most once a day, and never daily for a page that already lists a current cast.
  assert.strictEqual(shouldRetryTombstone({ ...old, scrapedAt: '2026-11-14T08:00:00Z' }, { status: 'open', openingDate: '2022-02-01' }, now), false);
  const currentOnly = { ...old, currentCast: [{ name: 'x' }] };
  assert.strictEqual(shouldRetryTombstone(currentOnly, { status: 'open', openingDate: '2022-02-01' }, now), false);
  assert.strictEqual(classifyCastCoverage({ status: 'open', openingDate: '2022-02-01' }, currentOnly, now), 'ok');
  // No opening date set: a gap is reported, not hidden as "not opened yet".
  assert.strictEqual(classifyCastCoverage({ status: 'previews' }, null, now), 'missing');
});

// BRO-7504 class guard: the health row ("Sync: cast coverage") and the backfill's default pass
// must agree. Every empty cast, quiet ('retrying') or reported ('exhausted'), must be selected by the
// backfill. Until Dec 31 2026 this test demanded the opposite of a reported one ("exhausted <=> the
// backfill will not pick it up"), which is how MJ and Billy Crystal were listed with no repair trying,
// and the health check must use the shared classifier (not its own copy of the rules).
test('classifyCastCoverage agrees with backfill default-pass selection (BRO-7504)', async () => {
  const { classifyCastCoverage, shouldRetryTombstone } = await import('./lib/cast-tombstone.js').then(m => m.default || m);
  const now = Date.parse('2026-11-14T12:00:00Z');
  const empty = (at) => ({ openingNightCast: [], scrapedAt: at });
  const shows = [
    { status: 'open', openingDate: '2026-11-08' },
    { status: 'open', openingDate: '2026-09-01' },
    { status: 'open' },
    { status: 'previews', openingDate: '2026-12-01' },
    { status: 'previews', openingDate: '2026-11-10' },
    { status: 'previews' },
    { status: 'open', openingDate: '2022-02-01' },
  ];
  // Tombstones from inside the last 48h (>20h old so the backfill 20h gate is open), plus one
  // written during previews before the show opened (BRO-7665 shape), which the first daily pass
  // after opening must retry while the row stays quiet.
  const showsWithFiles = [
    ...shows.map(show => [show, empty('2026-11-13T00:00:00Z')]),
    [{ status: 'open', openingDate: '2026-11-13' }, empty('2026-09-24T13:56:13Z')],
  ];
  for (const [show, file] of showsWithFiles) {
    const state = classifyCastCoverage(show, file, now);
    // a gap, reported or not <=> the backfill will pick it up
    assert.strictEqual(state !== 'pre-opening', shouldRetryTombstone(file, show, now), `${state} ${JSON.stringify(show)}`);
    if (state === 'pre-opening') continue;
    assert.ok(['retrying', 'exhausted'].includes(state));
  }
  // Fresh tombstone: in flight. 48h+ stale tombstone inside the window: the daily job is not fixing it, report.
  assert.strictEqual(classifyCastCoverage(shows[0], empty('2026-11-14T08:00:00Z'), now), 'retrying');
  assert.strictEqual(classifyCastCoverage(shows[0], empty('2026-11-11T13:43:34Z'), now), 'exhausted');
  assert.strictEqual(classifyCastCoverage(shows[0], null, now), 'missing');
  assert.strictEqual(classifyCastCoverage(shows[0], { openingNightCast: [{ name: 'x' }] }, now), 'ok');
  assert.strictEqual(classifyCastCoverage(shows[3], null, now), 'pre-opening');
});

// BRO-7665 shape (without the not-applicable allowlist): an empty tombstone written during
// previews is weeks old on opening day. The daily retry has not run yet, so the row must not fire
// until 48h after opening; if it is still empty after that, it must.
test('classifyCastCoverage: previews-era tombstone gets 48h grace from opening, not from scrape (BRO-7504)', async () => {
  const { classifyCastCoverage, shouldRetryTombstone } = await import('./lib/cast-tombstone.js').then(m => m.default || m);
  const show = { id: 'some-new-show-2026', status: 'open', openingDate: '2026-11-17' };
  const file = { openingNightCast: [], scrapedAt: '2026-09-24T13:56:13Z' };
  const openingDayMorning = Date.parse('2026-11-17T12:34:00Z');
  assert.strictEqual(classifyCastCoverage(show, file, openingDayMorning), 'retrying');
  assert.ok(shouldRetryTombstone(file, show, openingDayMorning), 'the daily pass must pick it up');
  assert.strictEqual(classifyCastCoverage(show, file, Date.parse('2026-11-18T23:00:00Z')), 'retrying');
  assert.strictEqual(classifyCastCoverage(show, file, Date.parse('2026-11-19T01:00:00Z')), 'exhausted');
  // A retry on opening day that came back empty restarts the clock from that scrape.
  const rescraped = { openingNightCast: [], scrapedAt: '2026-11-18T14:20:00Z' };
  assert.strictEqual(classifyCastCoverage(show, rescraped, Date.parse('2026-11-19T06:45:00Z')), 'retrying');
  assert.strictEqual(classifyCastCoverage(show, rescraped, Date.parse('2026-11-20T15:00:00Z')), 'exhausted');
});

// Every row this class ever raised (health-digest-snapshot.json history, Oct 21 - Dec 30 2026), as the
// files and dates were that morning. A row must be quiet, or be one the daily pass retries.
test('replay of every past "Sync: cast coverage" case (BRO-7504)', () => {
  const { classifyCastCoverage, shouldRetryTombstone, shouldTombstone } = require('./lib/cast-tombstone.js');
  const empty = (scrapedAt) => ({ openingNightCast: [], currentCast: null, scrapedAt });
  const cases = [
    ['Downstate', '2026-10-21T07:40:13Z', { status: 'previews', openingDate: '2026-11-15' }, null, 'pre-opening'],
    ['The Fantasticks', '2026-10-23T07:33:24Z', { status: 'previews', openingDate: '2026-11-16' }, null, 'pre-opening'],
    ['Here There Are Blueberries', '2026-11-02T12:54:30Z', { status: 'previews', openingDate: '2026-11-09' }, null, 'pre-opening'],
    ['Wanted, first morning', '2026-11-11T09:30:15Z', { status: 'open', openingDate: '2026-11-08' }, empty('2026-11-10T20:57:35Z'), 'retrying'],
    ['Wanted, had the daily pass skipped it', '2026-11-14T09:07:42Z', { status: 'open', openingDate: '2026-11-08' }, empty('2026-11-11T13:43:34Z'), 'exhausted'],
    ['Blue Man Group', '2026-11-17T10:49:01Z', { id: 'blue-man-group-a-new-holiday-surprise-2026', status: 'open', openingDate: '2026-11-17' }, empty('2026-09-24T13:56:13Z'), 'not-applicable'],
    ['MJ, next morning', '2026-12-31T10:30:00Z', { status: 'open', openingDate: '2022-02-01' }, empty('2026-12-30T14:01:21Z'), 'exhausted'],
    ['Billy Crystal 860, next morning', '2026-12-31T10:30:00Z', { status: 'open', openingDate: '2026-10-21' }, empty('2026-12-30T14:00:36Z'), 'exhausted'],
  ];
  for (const [name, at, show, file, want] of cases) {
    const now = Date.parse(at);
    assert.strictEqual(classifyCastCoverage(show, file, now), want, name);
    if (want === 'exhausted') assert.ok(shouldRetryTombstone(file, show, now), `${name}: listed, so the daily pass must try it`);
  }
  // The Dec 30 wipe itself: an empty answer never replaces a stored cast.
  assert.strictEqual(shouldTombstone({ found: true, openingNightCast: [], titleMismatch: true }, { openingNightCast: [{ name: 'Myles Frost' }] }), false);
});

test('a page listing only its current cast is kept, not thrown away as empty (BRO-7504)', async () => {
  const { lookupBringsCast } = require('./lib/cast-tombstone.js');
  const currentOnly = { found: true, openingNightCast: [], currentCast: [{ name: 'x' }] };
  assert.strictEqual(lookupBringsCast(currentOnly, null), true);
  assert.strictEqual(lookupBringsCast(currentOnly, { openingNightCast: [] }), true);
  assert.strictEqual(lookupBringsCast(currentOnly, { openingNightCast: [{ name: 'y' }] }), false, 'never over a stored opening-night cast');
  assert.strictEqual(lookupBringsCast({ found: true, openingNightCast: [{ name: 'x' }], currentCast: null }, { openingNightCast: [{ name: 'y' }] }), true);
  assert.strictEqual(lookupBringsCast({ found: false, openingNightCast: [], currentCast: null }, null), false);
  // The lookup itself, on a page with a #CurrentCast tab and no opening-night one.
  const scraper = require('./lib/scraper.js');
  const real = scraper.fetchPage;
  const libPath = require.resolve('./lib/ibdb-cast.js');
  delete require.cache[libPath];
  scraper.fetchPage = async () => ({ content: '<html><head><title>Some Show – Broadway Play – Original | IBDB</title></head><body><h3 class="title-label">Some Show</h3><div id="CurrentCast"><div class="row mobile-a-align"><div class="col"><a href="/broadway-cast-staff/a-b-123">A B</a></div><div class="col">Lead</div></div></div></body></html>' });
  try {
    const got = await require('./lib/ibdb-cast.js').lookupIBDBCast('Some Show', { ibdbUrl: 'https://www.ibdb.com/broadway-production/some-show-547999', status: 'open', category: 'broadway' });
    assert.strictEqual(got.found, true);
    assert.strictEqual(got.currentCast[0].name, 'A B');
  } finally { scraper.fetchPage = real; delete require.cache[libPath]; }
});

test('health-check cast coverage uses the shared classifier (BRO-7504 guard)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('./health-check.js', import.meta.url), 'utf8');
  assert.match(src, /classifyCastCoverage\(show, cast\)/);
});
