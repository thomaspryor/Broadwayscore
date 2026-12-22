/**
 * BRO-2023: discover-new-shows.js's title cross-reference detected a revival
 * whenever a new show's title matched ANY existing shows.json entry,
 * regardless of market — a same-title West End production transferring to
 * Broadway (Inter Alia 2026) got flagged isRevival:true solely because the
 * West End entry already existed. Fixed 2026-08-14 by requiring a
 * same-market match; this test locks that fix against regression using the
 * REAL function (extracted here from discover-new-shows.js so it's testable
 * in isolation, CLAUDE.md §15) rather than a re-implementation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizeRevivalTitle, buildExistingTitleMap, detectRevivalByTitleCrossReference,
  writersConflict, describesNewWork, shouldAcceptIbdbRevival, isReturnEngagement,
} = require('../../scripts/lib/revival-cross-reference.js');

test('normalizeRevivalTitle strips leading article + punctuation, case-folds', () => {
  assert.equal(normalizeRevivalTitle('The Seagull'), 'seagull');
  assert.equal(normalizeRevivalTitle("Schmigadoon!"), 'schmigadoon');
});

test('normalizeRevivalTitle folds diacritics before stripping non-ASCII (sibling-matchers guard)', () => {
  // foldDiacritics must run BEFORE the [^a-z0-9' ] strip, or an accented
  // title loses its accented letters entirely instead of folding to ASCII —
  // caught by tests/unit/sibling-matchers-diacritics.test.mjs when this file
  // was first extracted (it copied the unfolded original verbatim).
  assert.equal(normalizeRevivalTitle('Amélie'), 'amelie');
  const map = buildExistingTitleMap([{ title: 'Amelie', id: 'amelie-2017', type: 'musical', category: 'broadway', openingDate: '2017-04-03' }]);
  const result = detectRevivalByTitleCrossReference({ title: 'Amélie', id: 'amelie-2030', category: 'broadway' }, map);
  assert.equal(result.isRevival, true);
});

test('buildExistingTitleMap skips very short titles', () => {
  const map = buildExistingTitleMap([{ title: 'Art', id: 'art-1998', type: 'play', category: null }]);
  assert.equal(map.size, 0);
});

test('a same-title WE->BW transfer does NOT set isRevival (Inter Alia)', () => {
  const existing = [
    { title: 'Inter Alia', id: 'inter-alia-london-2025', type: 'play', category: 'west-end' },
  ];
  const map = buildExistingTitleMap(existing);
  const newShow = { title: 'Inter Alia', id: 'inter-alia-broadway-2026', category: 'broadway' };
  const result = detectRevivalByTitleCrossReference(newShow, map);
  assert.equal(result.isRevival, false);
  assert.equal(result.isTransfer, true);
});

test('a same-title, same-market match IS a revival (same-market evidence)', () => {
  const existing = [
    { title: 'Chicago', id: 'chicago-1996', type: 'musical', category: null, openingDate: '1996-11-14' }, // legacy Broadway = null category
  ];
  const map = buildExistingTitleMap(existing);
  const newShow = { title: 'Chicago', id: 'chicago-2030', category: 'broadway' };
  const result = detectRevivalByTitleCrossReference(newShow, map);
  assert.equal(result.isRevival, true);
  assert.equal(result.confidence, 'high');
  assert.equal(result.detectedType, 'musical');
});

test('legacy null-category Broadway entry vs explicit "broadway" string still matches as same-market', () => {
  // isBroadwayCategory folds absent/null/'broadway' together — a match against
  // a legacy null-category entry must not be misread as cross-market (2026-08-14 review).
  const existing = [{ title: 'Gutenberg! The Musical', id: 'gutenberg-2023', type: 'musical', category: null, openingDate: '2023-10-12' }];
  const map = buildExistingTitleMap(existing);
  const newShow = { title: 'Gutenberg! The Musical', id: 'gutenberg-2030', category: 'broadway', openingDate: '2030-10-12' };
  const result = detectRevivalByTitleCrossReference(newShow, map);
  assert.equal(result.isRevival, true);
  assert.equal(result.isTransfer, false);
});

test('no match at all → neither revival nor transfer', () => {
  const map = buildExistingTitleMap([{ title: 'Some Other Show', id: 'x-2020', type: 'play', category: 'broadway' }]);
  const newShow = { title: 'A Brand New Play', id: 'y-2026', category: 'broadway' };
  const result = detectRevivalByTitleCrossReference(newShow, map);
  assert.equal(result.isRevival, false);
  assert.equal(result.isTransfer, false);
  assert.equal(result.match, null);
});

test('a same-market prior production is found even when a cross-market entry has the same title (ship-check finding)', () => {
  // buildExistingTitleMap used to keep only the FIRST same-titled entry — if
  // that first one happened to be cross-market, a real same-market prior
  // production later in the list was shadowed and misread as a transfer.
  const existing = [
    { title: 'Network', id: 'network-london-2017', type: 'play', category: 'west-end' }, // seen first
    { title: 'Network', id: 'network-1958', type: 'play', category: null, openingDate: '1958-01-01' }, // real Broadway prior production
  ];
  const map = buildExistingTitleMap(existing);
  const newShow = { title: 'Network', id: 'network-2030', category: 'broadway' };
  const result = detectRevivalByTitleCrossReference(newShow, map);
  assert.equal(result.isRevival, true);
  assert.equal(result.isTransfer, false);
  assert.equal(result.match.id, 'network-1958');
});

test('matching against itself (same id already in the map) is not a match', () => {
  const existing = [{ title: 'Gloria', id: 'gloria-2026', type: 'play', category: 'broadway' }];
  const map = buildExistingTitleMap(existing);
  const result = detectRevivalByTitleCrossReference({ title: 'Gloria', id: 'gloria-2026', category: 'broadway' }, map);
  assert.equal(result.isRevival, false);
  assert.equal(result.isTransfer, false);
});

// --- Wiring lock: discover-new-shows.js must call the real function ---
test('discover-new-shows.js calls the extracted cross-reference detector', () => {
  const src = require('fs').readFileSync(
    require('path').join(import.meta.dirname, '..', '..', 'scripts/discover-new-shows.js'), 'utf8');
  assert.match(src, /require\(['"]\.\/lib\/revival-cross-reference['"]\)/);
  assert.match(src, /detectRevivalByTitleCrossReference\(show, existingTitleMap\)/);
});

// Soon 2026 (Off-Broadway, Nick Blaemire) was flagged a revival of the
// unrelated 1971 Broadway "Soon" because the two only share a title.
const SOON_1971 = {
  id: 'soon-1971', title: 'Soon', type: 'musical', category: 'broadway', openingDate: '1971-01-12',
  creativeTeam: [
    { name: 'Martin Duberman', role: 'Book' },
    { name: 'Scott Fagan and J. M. Kookoolis', role: 'Lyrics' },
    { name: 'J. M. Kookoolis and Scott Fagan', role: 'Music' },
    { name: 'Jules Fisher', role: 'Lighting Design' },
  ],
};

test('same title, new show describes itself as a new musical: not a revival (Soon 2026)', () => {
  const map = buildExistingTitleMap([SOON_1971]);
  // category-less on purpose: reads as the same market as the 1971 entry
  const r = detectRevivalByTitleCrossReference(
    { id: 'soon-off-broadway-2026', title: 'Soon', description: 'Soon is a new indie pop musical about a young woman\'s anxiety.' }, map);
  assert.equal(r.isRevival, false);
  assert.equal(r.rejected, 'title-collision');
});

test('same title, disjoint writers: not a revival', () => {
  const map = buildExistingTitleMap([SOON_1971]);
  const r = detectRevivalByTitleCrossReference(
    { id: 'x', title: 'Soon', creativeTeam: [{ name: 'Nick Blaemire', role: 'Book, Music & Lyrics' }] }, map);
  assert.equal(r.isRevival, false);
});

test('same title, shared writer: still a revival', () => {
  const map = buildExistingTitleMap([SOON_1971]);
  const r = detectRevivalByTitleCrossReference(
    { id: 'x', title: 'Soon', creativeTeam: [{ name: 'Scott Fagan', role: 'Music' }] }, map);
  assert.equal(r.isRevival, true);
});

test('same title, no creators and no new-work copy: still a revival (genuine revivals keep working)', () => {
  const map = buildExistingTitleMap([SOON_1971]);
  const r = detectRevivalByTitleCrossReference({ id: 'x', title: 'Soon', description: 'A bold new production of the cult classic.' }, map);
  assert.equal(r.isRevival, true);
});

test('writersConflict: unknown on either side is not a conflict; designers do not count', () => {
  assert.equal(writersConflict([], SOON_1971.creativeTeam), false);
  assert.equal(writersConflict([{ name: 'Jules Fisher', role: 'Lighting Design' }], SOON_1971.creativeTeam), false);
  assert.equal(writersConflict([{ name: 'Nick Blaemire', role: 'Music' }], SOON_1971.creativeTeam), true);
  // music direction is not authorship
  assert.equal(writersConflict([{ name: 'Rob Mathes', role: 'Music Direction' }], SOON_1971.creativeTeam), false);
});

test('revised book writer on a revival is not a conflict (The Last Ship 2026)', () => {
  const lastShip2014 = { id: 'the-last-ship-2014', title: 'The Last Ship', type: 'musical', category: 'broadway', openingDate: '2014-10-26',
    creativeTeam: [{ name: 'John Logan', role: 'Book' }, { name: 'Brian Yorkey', role: 'Book' }, { name: 'Sting', role: 'Music & Lyrics' }] };
  const map = buildExistingTitleMap([lastShip2014]);
  const r = detectRevivalByTitleCrossReference(
    { id: 'the-last-ship-off-broadway-2026', title: 'The Last Ship', category: 'broadway', creativeTeam: [{ name: 'Joe DiPietro', role: 'Book Writer' }] }, map);
  assert.equal(r.isRevival, true);
});

test('describesNewWork: "revival" in the copy cancels the new-work phrase', () => {
  assert.equal(describesNewWork({ description: 'The world premiere of a new musical' }), true);
  assert.equal(describesNewWork({ description: 'A revival of the new musical that thrilled 1999' }), false);
  assert.equal(describesNewWork({ description: 'A bold new production' }), false);
});

test('a genuine same-author prior production is still found behind an unrelated same-title one', () => {
  const earlierSoon = { id: 'soon-off-broadway-2019', title: 'Soon', type: 'musical', category: 'off-broadway', openingDate: '2019-03-20',
    creativeTeam: [{ name: 'Nick Blaemire', role: 'Music & Lyrics' }] };
  const map = buildExistingTitleMap([SOON_1971, earlierSoon]);
  const r = detectRevivalByTitleCrossReference(
    { id: 'soon-off-broadway-2026', title: 'Soon', category: 'off-broadway', creativeTeam: [{ name: 'Nick Blaemire', role: 'Music & Lyrics' }] }, map);
  assert.equal(r.isRevival, true);
  assert.equal(r.match.id, 'soon-off-broadway-2019');
});

test('a rejected cross-market collision keeps the transfer signal', () => {
  const map = buildExistingTitleMap([{ ...SOON_1971, category: 'west-end' }]);
  const r = detectRevivalByTitleCrossReference(
    { id: 'x', title: 'Soon', category: 'off-broadway', creativeTeam: [{ name: 'Nick Blaemire', role: 'Music' }] }, map);
  assert.equal(r.isRevival, false);
  assert.equal(r.isTransfer, true);
});

test('combined authorship roles still count ("Writer/Director", "Music & Lyrics, Music Director")', () => {
  assert.equal(writersConflict([{ name: 'Nick Blaemire', role: 'Music & Lyrics, Music Director' }], SOON_1971.creativeTeam), true);
  assert.equal(writersConflict([{ name: 'Scott Fagan', role: 'Music & Lyrics, Music Director' }], SOON_1971.creativeTeam), false);
  assert.equal(writersConflict([{ name: 'Ann Lee', role: 'Writer/Director' }], [{ name: 'Bo Chan', role: 'Playwright' }]), true);
});

test('shouldAcceptIbdbRevival (discover Stage 3 + detect-revivals-ibdb backfill)', () => {
  assert.equal(shouldAcceptIbdbRevival({ isRevival: true }, { synopsis: 'Soon is a new indie pop musical.' }), false);
  assert.equal(shouldAcceptIbdbRevival({ isRevival: true }, { synopsis: 'A bold new production.' }), true);
  assert.equal(shouldAcceptIbdbRevival({ isRevival: false }, { synopsis: '' }), false);
});

test('transliteration variants of one author are not a conflict (Dürrenmatt / Duerrenmatt)', () => {
  assert.equal(writersConflict(
    [{ name: 'Friedrich Dürrenmatt', role: 'Playwright' }],
    [{ name: 'Friedrich Duerrenmatt', role: 'Playwright' }, { name: 'Maurice Valency', role: 'Playwright' }]), false);
});

test('describesNewWork ignores "new play-by-play" style copy', () => {
  assert.equal(describesNewWork({ description: 'a new play-by-play retelling' }), false);
});

// BRO-7080 (class of BRO-4436): a return run of the same production at the
// same house is not a revival of it. The frozen rows below are the real
// rows' relevant fields as of 2026-11-09.
const FROZEN_DEGENERATES = {
  'degenerates-off-broadway-2026': {
    id: 'degenerates-off-broadway-2026', title: 'Degenerates', type: 'play', isRevival: false, tags: [],
    category: 'off-broadway', venue: 'Playwrights Horizons/Peter Jay Sharp Theater',
    previewsStartDate: '2026-09-16', openingDate: '2026-09-29', closingDate: '2026-11-08',
  },
  'degenerates-dec-jan-off-broadway-2026': {
    id: 'degenerates-dec-jan-off-broadway-2026', title: 'Degenerates (Dec-Jan)', type: 'play',
    category: 'off-broadway', market: 'broadway', venue: 'Playwrights Horizons',
    previewsStartDate: '2026-12-22', openingDate: null, closingDate: '2027-01-24',
  },
};
function degeneratesRows() {
  // Frozen fixture only: a live read of the shows file pins derived data
  // (tests-vs-derived-data audit) and changes once the fix plan applies.
  return Object.values(FROZEN_DEGENERATES);
}

test('BRO-7080: Degenerates Dec-Jan return run at Playwrights Horizons is NOT a revival (real rows)', () => {
  const [first, ret] = degeneratesRows();
  // Classify the return run as discovery would: without its own stored flag.
  const { isRevival, tags, revivalSource, ...incoming } = ret;
  const r = detectRevivalByTitleCrossReference(incoming, buildExistingTitleMap([first]));
  assert.equal(r.isRevival, false);
  assert.equal(r.returnEngagement, true);
  assert.equal(r.match.id, 'degenerates-off-broadway-2026');
  assert.equal(isReturnEngagement(incoming, { ...first, isRevival: false }), true);
});

test('BRO-7354: a recent original run at another house is a transfer, not a revival (John Proctor 2026 -> 2027)', () => {
  const [first, ret] = degeneratesRows();
  const moved = { ...ret, venue: 'Vineyard Theatre' };
  const r = detectRevivalByTitleCrossReference(moved, buildExistingTitleMap([first]));
  assert.equal(r.isRevival, false);
  assert.equal(r.rejected, 'short-gap');
  assert.notEqual(r.returnEngagement, true);
  // The same recent run IS revival evidence when it was a revival itself, or the work is older.
  assert.equal(detectRevivalByTitleCrossReference(moved, buildExistingTitleMap([{ ...first, isRevival: true }])).isRevival, true);
  const y2001 = { ...first, id: 'degenerates-2001', previewsStartDate: null, openingDate: '2001-01-01' };
  assert.equal(detectRevivalByTitleCrossReference(moved, buildExistingTitleMap([first, y2001])).isRevival, true);
});

test('BRO-7354: discovery reads the same history as the save-time resolver', () => {
  const { decideRevivalByTitleGap } = require('../../scripts/lib/revival-title-gap.js');
  const we = (id, openingDate, extra = {}) => ({ id, title: 'Example Play', type: 'play', status: 'open', category: 'west-end', openingDate, ...extra });
  const cur = we('cur', '2026-06-01', { venue: 'The Old Vic' });
  const cases = [
    ['a tour only', [we('t', '2024-01-01', { tourOf: 'x', isRevival: true })], false],
    ['a same-house tour stop', [we('t', '2025-10-01', { venue: 'The Old Vic', tourOf: 'x', isRevival: true })], false],
    ['the latest of two same-house runs', [we('jan', '2025-08-10', { venue: 'The Old Vic', isRevival: false }), we('jun', '2026-01-10', { venue: 'The Old Vic', isRevival: true })], true],
    ['a junk opening date with a real previews date', [we('j', 'TBA', { previewsStartDate: '2020-01-01' })], true],
    ['an undated earlier run', [we('u', null)], false],
    ['a recent known original here beats a revival elsewhere', [we('a', '2026-01-15', { isRevival: false }), we('b', '2024-01-01', { category: 'broadway', isRevival: true })], false],
    ['a revival elsewhere and no run here is a transfer', [we('b', '2024-01-01', { category: 'broadway', isRevival: true })], false],
    ['a return run counted from opening nights, not previews', [we('p', '2025-06-10', { venue: 'The Old Vic', previewsStartDate: '2025-05-01', isRevival: false }), we('o', '2001-01-01')], false],
    ['a later run only', [we('l', '2027-06-01')], false],
    ['a regional revival elsewhere', [we('a', '2025-01-01'), we('r', '2020-01-01', { category: 'regional', isRevival: true })], false],
    ['a Broadway revival elsewhere', [we('a', '2025-01-01'), we('b', '2020-01-01', { category: 'broadway', isRevival: true })], true],
    ['a return of an unclassified run of an old work', [we('o', '2018-06-01', { venue: 'The Old Vic' }), we('p', '2025-07-01', { venue: 'The Old Vic' })], true],
    ['a return of an unclassified original', [we('p', '2025-07-01', { venue: 'The Old Vic' })], false],
  ];
  for (const [name, existing, expected] of cases) {
    assert.equal(detectRevivalByTitleCrossReference(cur, buildExistingTitleMap(existing)).isRevival, expected, `discovery: ${name}`);
    assert.equal(decideRevivalByTitleGap(cur, [...existing, cur]).revival, expected, `resolver: ${name}`);
  }
});

test('BRO-7354: the 3-year gap is counted by the calendar', () => {
  const { decideRevivalByTitleGap } = require('../../scripts/lib/revival-title-gap.js');
  const we = (id, openingDate) => ({ id, title: 'Example Play', type: 'play', status: 'open', category: 'west-end', openingDate });
  for (const [prior, target, expected] of [
    ['2024-03-01', '2027-03-01', true], // 1,095 days: under 3 at 365.25 a year
    ['2024-03-02', '2027-03-01', false],
    ['2023-06-01', '2026-06-01', true], // 1,096 days, leap day inside
    ['2023-06-02', '2026-06-01', false],
  ]) {
    const cur = we('cur', target);
    const old = we('old', prior);
    assert.equal(detectRevivalByTitleCrossReference(cur, buildExistingTitleMap([old])).isRevival, expected, `discovery ${prior} -> ${target}`);
    assert.equal(decideRevivalByTitleGap(cur, [old, cur]).revival, expected, `resolver ${prior} -> ${target}`);
  }
});

test('BRO-7354: missing dates never become a confident revival, and stay open for the sweep', () => {
  const { decideRevivalByTitleGap, titleMatchStanding } = require('../../scripts/lib/revival-title-gap.js');
  const row = (id, openingDate) => ({ id, title: 'Example Play', type: 'play', status: 'announced', category: 'west-end', openingDate });
  const far = `${new Date().getUTCFullYear() + 5}-06-01`;
  for (const [cur, other, reason] of [
    [row('cur', '2026-06-01'), row('u', null), 'undated-sibling'],
    // Neither run has happened and this one has no date: nobody knows which is first.
    [row('cur', null), row('later', far), 'undated-target'],
  ]) {
    const d = detectRevivalByTitleCrossReference(cur, buildExistingTitleMap([other]));
    assert.equal(d.isRevival, false, reason);
    assert.equal(d.rejected, reason);
    assert.equal(decideRevivalByTitleGap(cur, [other, cur]).reason, reason);
    assert.equal(titleMatchStanding(cur, [other, cur]), 'open', reason);
  }
});

test('BRO-7080 control: same house but years apart is still a revival', () => {
  const [first, ret] = degeneratesRows();
  const r = detectRevivalByTitleCrossReference(
    { ...ret, previewsStartDate: '2030-01-10', closingDate: '2030-03-01' }, buildExistingTitleMap([first]));
  assert.equal(r.isRevival, true);
});

test('BRO-7080: a return run of a revival stays a revival (Met La Boheme, season to season)', () => {
  const map = buildExistingTitleMap([{ id: 'la-boheme-2025', title: 'La Bohème', type: 'opera', category: 'off-broadway',
    venue: 'Metropolitan Opera House', openingDate: '2025-10-21', isRevival: true, tags: ['revival'] }]);
  const r = detectRevivalByTitleCrossReference({ id: 'la-boheme-2026', title: 'La Bohème', category: 'off-broadway',
    venue: 'Metropolitan Opera House', openingDate: '2026-09-25' }, map);
  assert.equal(r.isRevival, true);
  assert.equal(r.returnEngagement, true);
});

test('BRO-7080: a cross-market same-house-name run is not a return engagement', () => {
  const [first, ret] = degeneratesRows();
  const r = detectRevivalByTitleCrossReference({ ...ret, category: 'west-end' }, buildExistingTitleMap([first]));
  assert.equal(r.returnEngagement, undefined);
  assert.equal(r.isTransfer, true);
});

test('TodayTix genre and author suffix finds an earlier same-market production', () => {
  const map = buildExistingTitleMap([{ id: 'truth-2016', title: 'The Truth', category: 'west-end', type: 'play', openingDate: '2016-06-27' }]);
  const result = detectRevivalByTitleCrossReference({ title: 'THE TRUTH a comedy by Florian Zeller', category: 'west-end' }, map);
  assert.equal(result.isRevival, true);
  assert.equal(result.match.id, 'truth-2016');
});

test('genre byline respects author collisions and cross-market transfers', () => {
  const earlier = { id: 'truth-old', title: 'The Truth', category: 'west-end', creativeTeam: [{ name: 'Jane Smith', role: 'Playwright' }] };
  const map = buildExistingTitleMap([earlier]);
  assert.equal(detectRevivalByTitleCrossReference({ title: 'The Truth a comedy by Florian Zeller', category: 'west-end' }, map).isRevival, false);
  const transfer = detectRevivalByTitleCrossReference({ title: 'The Truth a comedy by Jane Smith', category: 'broadway' }, map);
  assert.equal(transfer.isRevival, false);
  assert.equal(transfer.isTransfer, true);
});
