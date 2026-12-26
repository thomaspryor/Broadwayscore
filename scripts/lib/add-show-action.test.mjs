// LIVE-DATA-LANE: reads data/retired-show-ids.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * Tests for scripts/lib/add-show-action.js
 * Run: node --test scripts/lib/add-show-action.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyAddShow } = require('./add-show-action.js');

const base = () => ({ id: 'x-off-broadway-2023', title: 'X', slug: 'x-off-broadway-2023', venue: 'Playwrights Horizons', status: 'closed',
  type: 'play', category: 'off-broadway', market: 'broadway', openingDate: '2023-01-02', closingDate: '2023-02-03' });

test('adds a show and stamps discoverySource', () => {
  const shows = [];
  const r = applyAddShow(shows, { show: base() });
  assert.equal(r.ok, true);
  assert.equal(shows[0].discoverySource, 'manual-user-request');
});
// Historical promoters (promote-historical-we.js buildShowEntry) write season
// and evidenceUrls; a cloud session adds their rows through this action.
test('accepts the season and evidenceUrls a historical promoter writes', () => {
  const shows = [];
  const r = applyAddShow(shows, { show: { ...base(), season: '2019-2020', evidenceUrls: ['https://www.theatrerecord.com/x'], discoverySource: 'we-historical:review-led' } });
  assert.equal(r.ok, true);
  assert.equal(shows[0].season, '2019-2020');
  assert.equal(shows[0].discoverySource, 'we-historical:review-led');
});
test('refuses duplicate id and slug', () => {
  assert.equal(applyAddShow([{ id: 'a', slug: 'x-off-broadway-2023' }], { show: base() }).ok, false);
  assert.equal(applyAddShow([{ id: 'x-off-broadway-2023', slug: 'q' }], { show: base() }).ok, false);
});
test('refuses missing required, unknown field, bad status', () => {
  assert.equal(applyAddShow([], { show: { ...base(), venue: '' } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...base(), recouped: true } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...base(), status: 'weird' } }).ok, false);
});
test('crossLinkFrom appends priorRuns once and requires the target', () => {
  const cur = { id: 'cur', slug: 'cur' };
  const r = applyAddShow([cur], { show: base(), crossLinkFrom: 'cur' });
  assert.equal(r.ok, true);
  assert.deepEqual(cur.priorRuns, [{ id: 'x-off-broadway-2023', openingDate: '2023-01-02', closingDate: '2023-02-03', venue: 'Playwrights Horizons' }]);
  assert.equal(applyAddShow([], { show: base(), crossLinkFrom: 'nope' }).ok, false);
});
test('refuses a placeholder venue', () => {
  assert.equal(applyAddShow([], { show: { ...base(), venue: 'TBA' } }).ok, false);
});
test('stores the trimmed venue, same as the priorRuns link', () => {
  const cur = { id: 'cur', slug: 'cur' };
  const shows = [cur];
  applyAddShow(shows, { show: { ...base(), venue: '  Playwrights Horizons ' }, crossLinkFrom: 'cur' });
  assert.equal(shows[1].venue, 'Playwrights Horizons');
  assert.equal(cur.priorRuns[0].venue, 'Playwrights Horizons');
});

test('priorRunOf puts a priorRuns link to the earlier run on the NEW entry', () => {
  const old = { id: 'old', slug: 'old', venue: 'SoHo Playhouse', openingDate: '2026-04-09', closingDate: '2026-05-03' };
  const shows = [old];
  const r = applyAddShow(shows, { show: base(), priorRunOf: 'old' });
  assert.equal(r.ok, true);
  assert.deepEqual(shows[1].priorRuns, [{ id: 'old', venue: 'SoHo Playhouse', openingDate: '2026-04-09', closingDate: '2026-05-03' }]);
  assert.equal(old.priorRuns, undefined);
  assert.equal(applyAddShow([], { show: base(), priorRunOf: 'nope' }).ok, false);
});

test('priorRunOf refuses an earlier run with no openingDate', () => {
  const old = { id: 'old', slug: 'old', venue: 'SoHo Playhouse', openingDate: null };
  const shows = [old];
  assert.equal(applyAddShow(shows, { show: base(), priorRunOf: 'old' }).ok, false);
  assert.equal(shows.length, 1);
});

const regional = () => ({ id: 'x-regional-2026', title: 'X', slug: 'x-regional-2026', venue: 'Old Globe Theatre, San Diego, CA',
  status: 'open', type: 'musical', category: 'regional', market: 'regional', openingDate: '2026-09-18', tags: ['regional'], provisional: true });
const parent = { id: 'p-2024', slug: 'p-2024', category: 'broadway', market: 'broadway' };
const tour = () => ({ id: 'p-tour-2026', title: 'P', slug: 'p-tour-2026', venue: 'North American Tour', status: 'open', type: 'play',
  category: 'tour', market: 'tour', tourOf: 'p-2024', tourScheduleSlug: 'p', tourLaunchEvidence: 'NYT + Tours To You', provisional: true });

test('adds a well-formed regional entry', () => {
  const shows = [];
  assert.equal(applyAddShow(shows, { show: regional() }).ok, true);
  assert.equal(shows[0].provisional, true);
  const uk = { ...regional(), id: 'y-regional-2026', slug: 'y-regional-2026', venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon' };
  assert.equal(applyAddShow(shows, { show: uk }).ok, true);
});
test('refuses malformed regional entries', () => {
  assert.equal(applyAddShow([], { show: { ...regional(), market: 'broadway' } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...regional(), id: 'x-2026', slug: 'x-2026' } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...regional(), venue: 'Old Globe Theatre' } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...regional(), tourOf: 'p-2024' } }).ok, false);
  assert.equal(applyAddShow([], { show: { ...base(), market: 'regional' } }).ok, false);
});
test('adds a tour linked to an existing broadway parent', () => {
  const shows = [{ ...parent }];
  assert.equal(applyAddShow(shows, { show: tour() }).ok, true);
  assert.equal(shows[1].tourOf, 'p-2024');
});
test('refuses malformed tour entries', () => {
  assert.equal(applyAddShow([], { show: tour() }).ok, false); // parent missing
  assert.equal(applyAddShow([{ ...parent }], { show: { ...tour(), venue: 'Shubert Theatre' } }).ok, false);
  assert.equal(applyAddShow([{ ...parent }], { show: { ...tour(), market: 'broadway' } }).ok, false);
  assert.equal(applyAddShow([{ ...parent }], { show: { ...tour(), id: 'p-2026', slug: 'p-2026' } }).ok, false);
});

// ---- BRO-4931: tours of any market, and standalone tours --------------------

test('adds a tour of an Off-Broadway, regional or West End parent', () => {
  for (const category of ['off-broadway', 'regional', 'west-end', 'off-west-end']) {
    const shows = [{ ...parent, category }];
    const r = applyAddShow(shows, { show: tour() });
    assert.equal(r.ok, true, `${category}: ${r.reason}`);
    assert.equal(shows[1].tourOf, 'p-2024');
  }
});
test('refuses a tour whose tourOf is itself a tour, or does not exist', () => {
  const r = applyAddShow([{ ...parent, category: 'tour' }], { show: tour() });
  assert.equal(r.ok, false);
  assert.match(r.reason, /is itself a tour/);
  assert.match(applyAddShow([], { show: tour() }).reason, /not found/);
});
test('adds a standalone tour with no tourOf when it carries tourScheduleSlug', () => {
  const { tourOf, ...lone } = tour();
  const shows = [];
  const r = applyAddShow(shows, { show: lone });
  assert.equal(r.ok, true, r.reason);
  assert.equal('tourOf' in shows[0], false);
  assert.equal(shows[0].tourScheduleSlug, 'p');
});
test('refuses a standalone tour with no tourScheduleSlug, and an empty tourOf', () => {
  const { tourOf, tourScheduleSlug, ...noSlug } = tour();
  const a = applyAddShow([], { show: noSlug });
  assert.equal(a.ok, false);
  assert.match(a.reason, /needs tourScheduleSlug/);
  for (const empty of [null, '']) {
    const b = applyAddShow([{ ...parent }], { show: { ...tour(), tourOf: empty } });
    assert.equal(b.ok, false, String(empty));
    assert.match(b.reason, /omit tourOf/);
  }
});
test('refuses a tour id that carries the parent market before -tour-<year>', () => {
  for (const id of ['p-off-broadway-tour-2026', 'p-regional-tour-2026', 'p-west-end-tour-2026', 'p-off-west-end-tour-2026', 'p-on-broadway-tour-2026']) {
    const r = applyAddShow([{ ...parent }], { show: { ...tour(), id, slug: id } });
    assert.equal(r.ok, false, id);
    assert.match(r.reason, /must not carry a market/);
  }
  assert.equal(applyAddShow([{ ...parent }], { show: { ...tour(), id: 'mexodus-tour-2026', slug: 'mexodus-tour-2026' } }).ok, true);
});
test('tourOf and tourScheduleSlug still belong only on category "tour"', () => {
  assert.equal(applyAddShow([{ ...parent }], { show: { ...base(), tourScheduleSlug: 'x' } }).ok, false);
});

// BRO-5789: write-time duplicate gate (audit-duplicate-shows found these after shipping).
const existingAmaze = { id: 'amaze-magic-off-broadway-2025', slug: 'amaze-magic-off-broadway-2025', title: 'AMAZE Magic', venue: 'New World Stages', market: 'broadway', category: 'off-broadway', status: 'open', openingDate: '2025-08-13' };
test('refuses a "presents-" prefixed copy of an existing title', () => {
  const ex = { id: 'pirates-off-west-end-2027', slug: 'pirates-off-west-end-2027', title: "Disney's Pirates of the Caribbean: The Immersive Adventure", venue: 'Secret Cinema, Greenwich Peninsula', market: 'west-end', category: 'off-west-end', status: 'open', openingDate: '2027-03-01', closingDate: '2027-09-01' };
  const row = { ...base(), id: 'presents-pirates-off-west-end-2027', slug: 'presents-pirates-off-west-end-2027', title: "Secret Cinema Presents Disney's Pirates of the Caribbean: The Immersive Adventure", venue: 'Secret Cinema, Greenwich Peninsula', market: 'west-end', category: 'off-west-end', status: 'open', openingDate: '2027-03-05', closingDate: '2027-08-01' };
  const r = applyAddShow([ex], { show: row });
  assert.equal(r.ok, false);
  assert.match(r.reason, /duplicates existing "pirates-off-west-end-2027"/);
  assert.equal(applyAddShow([{ ...ex }], { show: row, distinctFrom: ['pirates-off-west-end-2027'] }).ok, true);
  // A declared link is an explicit statement of relatedness, so it exempts the gate too.
  assert.equal(applyAddShow([{ ...ex }], { show: row, priorRunOf: 'pirates-off-west-end-2027' }).reason?.includes('duplicates existing') ?? false, false);
  assert.equal(applyAddShow([{ ...ex }], { show: row, crossLinkFrom: 'pirates-off-west-end-2027' }).reason?.includes('duplicates existing') ?? false, false);
});
test('an unrelated title is not blocked', () => {
  assert.equal(applyAddShow([{ ...existingAmaze }], { show: base() }).ok, true);
});

// BRO-6114: id market suffix must agree with category before the row is written.
import { createRequire as __cr6114 } from 'node:module';
{
  const { applyAddShow } = __cr6114(import.meta.url)('./add-show-action.js');
  const base = { title: 'Yentl', venue: 'Marylebone Theatre', openingDate: '2026-03-11', status: 'closed', market: 'west-end', type: 'play', tags: [] };
  test('BRO-6114: add-show refuses an off-west-end row whose id carries -west-end', () => {
    const r = applyAddShow([], { show: { ...base, id: 'yentl-west-end-2026', slug: 'yentl-west-end-2026', category: 'off-west-end' } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /disagrees with category "off-west-end"/);
  });
  test('BRO-6114: add-show accepts the matching -off-west-end id', () => {
    const r = applyAddShow([], { show: { ...base, id: 'yentl-off-west-end-2026', slug: 'yentl-off-west-end-2026', category: 'off-west-end' } });
    assert.equal(r.ok, true, r.reason);
  });
}
// BRO-6515: a regional row carries its metro slug; anything else is refused.
test('accepts a metro-slug city and refuses a free-text one', () => {
  const shows = [];
  assert.equal(applyAddShow(shows, { show: { ...base(), city: 'manchester-uk' } }).ok, true);
  assert.equal(shows[0].city, 'manchester-uk');
  assert.equal(applyAddShow([], { show: { ...base(), city: 'Manchester, UK' } }).ok, false);
});

// BRO-6629: add-show plans never gathered their shows; execute-approved-fix.yml now
// dispatches gather-reviews for the ids gatherableAddedShowIds returns.
test('BRO-6629: gatherableAddedShowIds keeps rows past their opening date', async () => {
  const { gatherableAddedShowIds } = await import('./add-show-action.js').then(m => m.default || m);
  const rows = [
    { id: 'staff-meal-off-broadway-2024', status: 'closed', openingDate: '2024-05-08' },
    { id: 'now-running-off-broadway-2026', status: 'open', openingDate: '2026-10-01' },
    { id: 'future-off-broadway-2027', status: 'announced', openingDate: '2027-03-01' },
    { id: 'previews-off-broadway-2026', status: 'previews', openingDate: '2026-11-05' },
    { id: 'stale-previews-off-broadway-2026', status: 'previews', openingDate: '2026-10-20' },
    { id: 'open-no-date-2026', status: 'open', openingDate: null },
    { id: 'open-future-date-2026', status: 'open', openingDate: '2026-12-01' },
    null,
  ];
  assert.deepEqual(gatherableAddedShowIds(rows, '2026-10-30'), ['staff-meal-off-broadway-2024', 'now-running-off-broadway-2026', 'stale-previews-off-broadway-2026']);
  assert.deepEqual(gatherableAddedShowIds(undefined), []);
});

test('BRO-6629: execute-approved-fix wires added shows to a capped gather dispatch', async () => {
  const fs = await import('node:fs');
  const wf = fs.readFileSync(new URL('../../.github/workflows/execute-approved-fix.yml', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../execute-approved-fix.js', import.meta.url), 'utf8');
  assert.match(js, /output\('gather_show_ids', gatherableAddedShowIds\(addedShows\)/);
  assert.match(js, /if \(addShowRowIsPresent\(action\.show, result\)\) addedShows\.push\(action\.show\)/);
  assert.match(wf, /rerun this workflow to gather/);
  assert.match(wf, /steps\.exec\.outputs\.gather_show_ids != ''/);
  assert.match(wf, /capped-workflow-dispatch\.js --workflow=gather-reviews\.yml/);
  assert.match(wf, /actions: write/);
});

// BRO-6811: the link an add-show writes between an opera revival and its earlier staging must not opt in to review carry.
test('BRO-6811: crossLinkFrom / priorRunOf on an opera write inheritReviews:false; plays stay unflagged', () => {
  const rev = { id: 'tosca-off-broadway-2026', slug: 'tosca-off-broadway-2026', type: 'opera' };
  const shows = [rev];
  const past = { ...base(), id: 'tosca-off-broadway-2017', slug: 'tosca-off-broadway-2017', title: 'Tosca', type: 'opera', openingDate: '2017-12-31' };
  assert.equal(applyAddShow(shows, { show: past, crossLinkFrom: rev.id }).ok, true);
  assert.equal(rev.priorRuns[0].inheritReviews, false);
  const play = [{ id: 'cur', slug: 'cur', type: 'play' }];
  applyAddShow(play, { show: base(), crossLinkFrom: 'cur' });
  assert.equal(play[0].priorRuns[0].inheritReviews, undefined);
  const op = { ...past, id: 'otello-off-broadway-2027', slug: 'otello-off-broadway-2027', title: 'Otello' };
  const shows2 = [{ id: 'otello-off-broadway-2015', slug: 'o15', openingDate: '2015-10-01', type: 'opera' }];
  assert.equal(applyAddShow(shows2, { show: { ...op, openingDate: '2027-01-01' }, priorRunOf: 'otello-off-broadway-2015' }).ok, true);
  assert.equal(shows2[1].priorRuns[0].inheritReviews, false);
});

test('BRO-6811: action.inheritReviews:false is honored on a non-opera crossLinkFrom', () => {
  const play = [{ id: 'cur', slug: 'cur', type: 'play' }];
  assert.equal(applyAddShow(play, { show: base(), crossLinkFrom: 'cur', inheritReviews: false }).ok, true);
  assert.equal(play[0].priorRuns[0].inheritReviews, false);
});

test('refuses a local image pointer whose file is not on disk (BRO-6881)', () => {
  const r = applyAddShow([], { show: { ...base(), images: { poster: '/images/shows/nope-xyz/poster.webp' } } }, { root: process.cwd() });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not on disk/);
  const ok = applyAddShow([], { show: { ...base(), images: { poster: null } } }, { root: process.cwd() });
  assert.equal(ok.ok, true);
});

// BRO-8454: the add-show write gate refuses the same run under a long-subtitle title.
{
  const { newRowDuplicate } = require('./add-show-action.js');
  const kept = { id: 'iceboy-regional-2026', title: 'Iceboy!', venue: 'Goodman Theatre, Chicago, IL', category: 'regional', previewsStartDate: '2026-06-20', openingDate: '2026-06-29', closingDate: '2026-08-16' };
  const long = { id: 'iceboy-or-or-x-regional-2026', title: "Iceboy! or or The Completely Untrue Story of How Eugene O'Neill Came to Write The Iceman Cometh", venue: 'Goodman Theatre, Chicago, IL', category: 'regional', openingDate: '2026-06-30', closingDate: '2026-08-16' };
  test('newRowDuplicate: same house, same close, openings a day apart, leading title is a duplicate', () => {
    const r = newRowDuplicate([kept], long, []);
    assert.equal(r && r.other, kept.id);
    assert.equal(r.reason, 'same-run-leading-title');
  });
  test('newRowDuplicate: declared distinctFrom and a different closing date both pass', () => {
    assert.equal(newRowDuplicate([kept], long, [kept.id]), null);
    assert.equal(newRowDuplicate([kept], { ...long, closingDate: '2026-09-20' }, []), null);
  });
}

test('BRO-8968: a slug collision does not queue the never-added id for gather', () => {
  const { addShowRowIsPresent } = require('./add-show-action.js');
  const show = { id: 'stick-man-off-west-end-2025', slug: 'stick-man-off-west-end' };
  assert.equal(addShowRowIsPresent(show, { ok: true }), true);
  assert.equal(addShowRowIsPresent(show, { ok: false, reason: 'add-show: id "stick-man-off-west-end-2025" already exists' }), true, 'rerun finds its own row');
  assert.equal(addShowRowIsPresent(show, { ok: false, reason: 'add-show: slug "stick-man-off-west-end" already exists' }), false, 'another row holds the slug');
  assert.equal(addShowRowIsPresent(show, { ok: false, reason: 'add-show: id "other-id" already exists' }), false);
  assert.equal(addShowRowIsPresent(show, undefined), false);
  assert.equal(addShowRowIsPresent(show, { ok: false }), false, 'refusal with no reason');
  assert.equal(addShowRowIsPresent(show, { ok: false, reason: 'add-show: missing required field "venue"' }), false, 'unrelated refusal');
  assert.equal(addShowRowIsPresent({}, { ok: false, reason: 'add-show: id "undefined" already exists' }), false, 'row without an id');
});

test('BRO-8968: the predicate reads the REAL applyAddShow refusals (a reworded message must fail here)', () => {
  const { addShowRowIsPresent } = require('./add-show-action.js');
  const show = { ...base() };
  const idHeld = applyAddShow([{ id: show.id, slug: 'other' }], { show });
  const slugHeld = applyAddShow([{ id: 'other', slug: show.slug }], { show });
  assert.equal(idHeld.ok, false);
  assert.equal(slugHeld.ok, false);
  assert.equal(addShowRowIsPresent(show, idHeld), true, 'id already present: a rerun gathers it');
  assert.equal(addShowRowIsPresent(show, slugHeld), false, 'slug held by another row: id never written');
  assert.equal(addShowRowIsPresent(show, applyAddShow([], { show })), true, 'fresh add');
});

// BRO-9069: validate-data rewrites a London category from the venue on every CI run but never
// the id. cirque-alice-west-end-2026 was added as west-end at the Royal Festival Hall (an
// off-West-End venue), flipped to off-west-end, and broke show-id-market-suffix on main.
{
  const { applyAddShow } = __cr6114(import.meta.url)('./add-show-action.js');
  const { settledLondonCategory } = __cr6114(import.meta.url)('./london-category.js');
  const base = { title: 'Example Circus', venue: 'Royal Festival Hall', openingDate: '2026-12-15', status: 'open', market: 'west-end', type: 'play', tags: [] };
  test('BRO-9069: add-show refuses a west-end row at an off-West-End venue', () => {
    const r = applyAddShow([], { show: { ...base, id: 'example-circus-west-end-2026', slug: 'example-circus-west-end-2026', category: 'west-end' } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /would be rewritten to "off-west-end"/);
  });
  test('BRO-9069: add-show accepts it as off-west-end with a matching id', () => {
    const r = applyAddShow([], { show: { ...base, id: 'example-circus-off-west-end-2026', slug: 'example-circus-off-west-end-2026', category: 'off-west-end' } });
    assert.equal(r.ok, true, r.reason);
  });
  test('BRO-9069: settledLondonCategory mirrors validate-data (venue both ways, genre never matters)', () => {
    assert.equal(settledLondonCategory({ category: 'west-end', venue: 'Royal Festival Hall' }).category, 'off-west-end');
    assert.equal(settledLondonCategory({ category: 'off-west-end', venue: 'Lyceum Theatre' }).category, 'west-end');
    assert.equal(settledLondonCategory({ category: 'west-end', venue: 'Lyceum Theatre' }).reason, null);
    assert.equal(settledLondonCategory({ category: 'west-end', venue: 'Lyceum Theatre', genre: 'dance' }).category, 'west-end');
    assert.equal(settledLondonCategory({ category: 'off-west-end', venue: 'Theatre Royal Haymarket', genre: 'comedy' }).category, 'west-end');
    assert.equal(settledLondonCategory({ category: 'west-end', venue: 'Royal Festival Hall', genre: 'circus' }).category, 'off-west-end');
    assert.equal(settledLondonCategory({ category: 'broadway', venue: 'Royal Festival Hall' }).category, 'broadway');
  });
}

// BRO-9687 class guard: retired show re-added under a new id must be refused (title+venue, venue suffix folded).
// Uses injected entries so it does not depend on the gitignored private registry.
const retiredCirque = [{ id: 'cirque-alice-off-west-end-2026', title: 'Cirque Alice', venue: 'Royal Festival Hall - Southbank Centre' }];
const cirqueRow = () => ({ id: 'cirque-alice-off-west-end-2027', slug: 'cirque-alice-off-west-end-2027', title: 'Cirque Alice', venue: 'Royal Festival Hall', category: 'off-west-end', market: 'west-end', status: 'upcoming', type: 'play', openingDate: '2027-12-15', tags: [] });
test('refuses a retired show re-added under a new id (Cirque Alice)', () => {
  const r = applyAddShow([], { show: cirqueRow() }, { retiredEntries: retiredCirque });
  assert.equal(r.ok, false);
  assert.match(r.reason, /matches retired show "cirque-alice-off-west-end-2026"/);
});
test('unretireOf must name the matched id; a different venue room is not folded away', () => {
  assert.equal(applyAddShow([], { show: cirqueRow(), unretireOf: 'something-else' }, { retiredEntries: retiredCirque }).ok, false);
  assert.doesNotMatch(applyAddShow([], { show: cirqueRow(), unretireOf: 'cirque-alice-off-west-end-2026' }, { retiredEntries: retiredCirque }).reason || '', /matches retired show/);
  const other = [{ id: 'x-old', title: 'Cirque Alice', venue: 'Theatre Royal, Drury Lane' }];
  assert.doesNotMatch(applyAddShow([], { show: { ...cirqueRow(), venue: 'Theatre Royal, Haymarket' } }, { retiredEntries: other }).reason || '', /matches retired show/);
});

test('a London dance run is labelled dance at intake, a play is not (BRO-9843)', () => {
  const we = (title) => {
    const shows = [];
    const r = applyAddShow(shows, { show: { ...base(), id: 'z-off-west-end-2018', slug: 'z-off-west-end-2018', title, venue: 'Peacock Theatre', category: 'off-west-end', market: 'west-end' } }, { isRetired: () => false, retiredEntries: [] });
    assert.equal(r.ok, true, r.reason);
    return shows[0].genre;
  };
  assert.equal(we('Tango After Dark'), 'dance');
  assert.equal(we('The Woman in Black'), undefined);
});
