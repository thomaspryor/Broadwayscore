// Tests the title-fragment duplicate detector: it must catch a fragment dupe
// while NOT flagging revivals, repertory trilogies, or multi-programme seasons
// (the false positives that ruled out a flat title/venue match).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findTitleFragmentDupes } = require('./show-duplicate-detection.js');

const show = (over = {}) => ({
  id: 'x', title: 'Some Show', venue: 'Hampstead Theatre',
  openingDate: '2026-03-01', closingDate: '2026-06-01', ...over,
});

test('catches a title-fragment dupe at the same venue with overlapping dates', () => {
  const shows = [
    show({ id: 'krapps-godots', title: "Krapp's Last Tape / Godot's To-Do List" }),
    show({ id: 'godots-todo', title: "Godot's To-Do List", openingDate: '2026-03-05', closingDate: '2026-05-01' }),
  ];
  const d = findTitleFragmentDupes(shows);
  assert.equal(d.length, 1);
  assert.ok(d[0].a === 'krapps-godots' || d[0].b === 'krapps-godots');
});

test('does NOT flag a revival (same title, different year/venue, no date overlap)', () => {
  const shows = [
    show({ id: 'miss-saigon-2017', title: 'Miss Saigon', venue: 'Prince Edward Theatre', openingDate: '2017-05-01', closingDate: '2018-01-01' }),
    show({ id: 'miss-saigon-2026', title: 'Miss Saigon', venue: 'Sondheim Theatre', openingDate: '2026-03-01', closingDate: '2026-09-01' }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('does NOT flag a repertory trilogy (siblings, same venue/run)', () => {
  const venue = 'Morosco Theatre';
  const dates = { openingDate: '1975-12-07', closingDate: '1976-02-01' };
  const shows = [
    show({ id: 'nc-living', title: 'The Norman Conquests: Living Together', venue, ...dates }),
    show({ id: 'nc-table', title: 'The Norman Conquests: Table Manners', venue, ...dates }),
    show({ id: 'nc-garden', title: 'The Norman Conquests: Round and Round the Garden', venue, ...dates }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('does NOT flag a two-programme season (Alvin Ailey New Works vs Legacy)', () => {
  const venue = "Sadler's Wells";
  const dates = { openingDate: '2026-09-01', closingDate: '2026-09-15' };
  const shows = [
    show({ id: 'ailey-new', title: 'Alvin Ailey American Dance Theater - New Works', venue, ...dates }),
    show({ id: 'ailey-legacy', title: 'Alvin Ailey American Dance Theater - Legacy', venue, ...dates }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('does NOT flag same-title-fragment at a DIFFERENT venue', () => {
  const shows = [
    show({ id: 'a', title: "Krapp's Last Tape / Godot's To-Do List", venue: 'Hampstead Theatre' }),
    show({ id: 'b', title: "Godot's To-Do List", venue: 'Almeida Theatre' }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

// 2026-09-27 live dups: TodayTix listing vs venue/article entry.
test('flags performer-prefix colon variant at the same venue ("Louis Katz: Conflicted" ~ "Conflicted")', () => {
  const dates = { previewsStartDate: '2026-09-17', closingDate: '2026-10-18' };
  const shows = [
    show({ id: 'louis-katz', title: 'Louis Katz: Conflicted', venue: 'SoHo Playhouse', ...dates }),
    show({ id: 'conflicted', title: 'Conflicted', venue: 'SoHo Playhouse', ...dates }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('venue punctuation variants are the same room ("59E59 Theaters - Theater C" ~ "59E59 Theaters, Theater C")', () => {
  const shows = [
    show({ id: 'cm1', title: 'Crazy Mama', venue: '59E59 Theaters - Theater C', previewsStartDate: '2026-09-16', closingDate: '2026-10-18' }),
    show({ id: 'cm2', title: 'Crazy Mama: A True Story of Love and Madness', venue: '59E59 Theaters, Theater C', previewsStartDate: '2026-09-16', openingDate: '2026-09-22', closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('colon variant does NOT flag a partial segment ("Hamlet" vs "Hamlet Unbound: A Remix")', () => {
  const dates = { previewsStartDate: '2026-09-01', closingDate: '2026-10-01' };
  const shows = [
    show({ id: 'h1', title: 'Hamlet', venue: 'SoHo Playhouse', ...dates }),
    show({ id: 'h2', title: 'Hamlet Unbound: A Remix', venue: 'SoHo Playhouse', ...dates }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('flags a performer-prefix title without a colon ("Billy Crystal 860" ~ "860", BRO-5014)', () => {
  const { isStrictTitleSubset } = require('./show-duplicate-detection.js');
  const kept = show({ id: 'billy-crystal-860-2026', title: 'Billy Crystal 860', venue: 'Imperial Theatre', openingDate: '2026-10-21', closingDate: '2027-01-03' });
  const dup = show({ id: '860-2026', title: '860', venue: 'Imperial Theatre', openingDate: '2026-10-21', closingDate: undefined });
  assert.equal(isStrictTitleSubset(kept, dup), true);
  assert.equal(findTitleFragmentDupes([kept, dup]).length, 1);
  // A one-word prefix, a short non-numeric tail, or a non-suffix are not performer prefixes.
  assert.equal(isStrictTitleSubset({ title: 'Crystal 860' }, { title: '860' }), false);
  assert.equal(isStrictTitleSubset({ title: 'Billy Crystal Act' }, { title: 'Act' }), false);
  assert.equal(isStrictTitleSubset({ title: '860 Billy Crystal' }, { title: '860' }), false);
  // Real titles that end in another title but whose front is not a name (review 2026-10-10).
  const { isColonSegmentTitle } = require('./show-duplicate-detection.js');
  for (const [long, short] of [['Romeo and Juliet', '& Juliet'], ['Drunk Romeo & Juliet', '& Juliet'], ['Sid Caesar & Company', 'Company'],
    ['Prince of Broadway', 'Broadway'], ['Find Your Way Home', 'Home'], ['The Lion King', 'King']]) {
    assert.equal(isColonSegmentTitle({ title: long }, { title: short }), false, `${long} ~ ${short}`);
  }
  assert.equal(isColonSegmentTitle({ title: "Bob Fosse's Dancin'" }, { title: "Dancin'" }), true);
});

test('an "@ building" venue tail and a leading "the" do not hide a dupe (Going Bacharach, BRO-6481)', () => {
  const d = findTitleFragmentDupes([
    show({ id: 'gb-full', title: 'Going Bacharach: The Songs of an Icon', venue: 'The Marjorie S. Deane Little Theater', openingDate: '2026-01-12', closingDate: '2026-02-22' }),
    show({ id: 'gb-short', title: 'GOING BACHARACH', venue: 'Marjorie S. Deane Little Theater @ The West Side Y', openingDate: '2026-01-12', closingDate: '2026-02-22' }),
  ]);
  assert.equal(d.length, 1);
  // A different room in the same building is still a different venue.
  assert.equal(findTitleFragmentDupes([
    show({ id: 'a', title: 'Going Bacharach: The Songs of an Icon', venue: 'Theater A @ The West Side Y' }),
    show({ id: 'b', title: 'GOING BACHARACH', venue: 'Theater B @ The West Side Y' }),
  ]).length, 0);
});

// BRO-8683: the London twin pairs the guard missed. Each case fails with the fix reverted.
test('same house in another word order is one venue ("Theatre Royal Haymarket" ~ "Haymarket, Theatre Royal")', () => {
  const shows = [
    show({ id: 'little-dancer-a-new-musical-west-end-2027', title: 'Little Dancer: A New Musical', venue: 'Theatre Royal Haymarket', previewsStartDate: '2027-02-15', openingDate: null, closingDate: '2027-03-27' }),
    show({ id: 'little-dancer-off-west-end-2027', title: 'Little Dancer', venue: 'Haymarket, Theatre Royal', previewsStartDate: '2027-02-15', openingDate: '2027-02-18', closingDate: '2027-03-27' }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('the Shaftesbury and its Judi Dench Theatre rename are one venue (The Notebook)', () => {
  const shows = [
    show({ id: 'the-notebook-off-west-end-2027', title: 'The Notebook', venue: 'Judi Dench Theatre', previewsStartDate: '2027-03-10', openingDate: '2027-04-13', closingDate: null }),
    show({ id: 'the-notebook-a-new-musical-west-end-2027', title: 'The Notebook – A New Musical', venue: 'Shaftesbury Theatre', previewsStartDate: '2027-03-10', openingDate: null, closingDate: '2027-12-11' }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('a dateless stray of a dated run at the same house is a duplicate (Feeling Afraid)', () => {
  const shows = [
    show({ id: 'feeling-afraid-as-if-something-terrible-is-going-to-happen-off-west-end-2026', title: 'Feeling Afraid As If Something Terrible Is Going To Happen', venue: 'The Other Palace - Main Theatre', previewsStartDate: '2026-11-19', openingDate: '2026-11-27', closingDate: '2027-01-10' }),
    show({ id: 'feeling-afraid-off-west-end-2026', title: 'Feeling Afraid', venue: 'The Other Palace', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('different houses with similar words stay distinct, and two dateless rows are not paired', () => {
  const shows = [
    show({ id: 'a', title: 'Little Dancer: A New Musical', venue: 'Royal Theatre', previewsStartDate: '2027-02-15', openingDate: null }),
    show({ id: 'b', title: 'Little Dancer', venue: 'Theatre Royal Haymarket', previewsStartDate: '2027-02-15', openingDate: null }),
    show({ id: 'c', title: 'Little Dancer: A New Musical', venue: 'Haymarket Theatre', previewsStartDate: null, openingDate: null, closingDate: null }),
    show({ id: 'd', title: 'Little Dancer', venue: 'Haymarket Theatre', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('a dateless announcement beside a CLOSED run is a new run, not a stray (Fraggle Rock Grown-Up Nights)', () => {
  const shows = [
    show({ id: 'grown-up-nights-fraggle', title: "Grown-Up Nights! Fraggle Rock: Back to the Rock LIVE", venue: 'New Victory Theater', status: 'closed', previewsStartDate: '2026-06-12', openingDate: null, closingDate: '2026-06-21' }),
    show({ id: 'fraggle', title: 'Fraggle Rock: Back to the Rock LIVE', venue: 'New Victory Theater', status: 'announced', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('a dateless announcement beside a run whose closing date has passed (status never set closed) is not a stray', () => {
  const shows = [
    show({ id: 'old', title: 'Company: In Concert', venue: 'Donmar Warehouse', status: 'open', previewsStartDate: '2024-03-01', openingDate: '2024-03-10', closingDate: '2024-04-20' }),
    show({ id: 'new', title: 'Company', venue: 'Donmar Warehouse', status: 'announced', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('a closed dateless stub is not paired with a live dated run', () => {
  const shows = [
    show({ id: 'run', title: 'Feeling Afraid As If Something Terrible', venue: 'The Other Palace', status: 'open', previewsStartDate: '2099-11-19', openingDate: '2099-11-27', closingDate: '2099-12-30' }),
    show({ id: 'old-stub', title: 'Feeling Afraid', venue: 'The Other Palace', status: 'closed', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('an undated older-year row beside a newer run is a different production, not a stray (uk-regional King Lear)', () => {
  const shows = [
    show({ id: 'king-lear-crucible-regional-2026', title: 'The King Lear', venue: 'Crucible Theatre', status: 'upcoming', previewsStartDate: '2026-09-01', openingDate: '2026-09-05', closingDate: '2026-10-10' }),
    show({ id: 'king-lear-crucible-regional-2024', title: 'King Lear Redux', venue: 'Crucible Theatre', status: 'announced', previewsStartDate: null, openingDate: null, closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 0);
});

test('flags a room-qualified title beside the plain one at the same house ("Monument Upstairs" ~ "Monument", BRO-9529)', () => {
  const shows = [
    show({ id: 'monument', title: 'Monument', venue: 'Royal Court', openingDate: '2026-12-09', closingDate: '2027-01-23' }),
    show({ id: 'monument-upstairs', title: 'Monument Upstairs', venue: 'Royal Court', openingDate: '2026-12-10', closingDate: null }),
  ];
  assert.equal(findTitleFragmentDupes(shows).length, 1);
});

test('room qualifier rule stays narrow: other house, other word, short title', () => {
  const base = { venue: 'Royal Court', openingDate: '2026-12-09', closingDate: '2027-01-23' };
  const run = (a, b) => findTitleFragmentDupes([show({ id: 'a', ...base, ...a }), show({ id: 'b', ...base, ...b })]).length;
  assert.equal(run({ title: 'Monument' }, { title: 'Monument Upstairs', venue: 'Almeida' }), 0);
  assert.equal(run({ title: 'Monument' }, { title: 'Monument Revisited' }), 0);
  assert.equal(run({ title: 'Up' }, { title: 'Up Upstairs' }), 0);
  assert.equal(run({ title: 'Monument' }, { title: 'Monument Upstairs', openingDate: '2028-01-01', closingDate: '2028-02-01' }), 0);
});

test('room qualifier rule also covers "Downstairs" and needs the plain title present', () => {
  const base = { venue: 'Royal Court', openingDate: '2026-12-09', closingDate: '2027-01-23' };
  const run = (a, b) => findTitleFragmentDupes([show({ id: 'a', ...base, ...a }), show({ id: 'b', ...base, ...b })]).length;
  assert.equal(run({ title: 'Monument' }, { title: 'Monument Downstairs' }), 1);
  assert.equal(run({ title: 'Other Play' }, { title: 'Monument Upstairs' }), 0);
});

test('a batch gives the same ordered findings as testing each pair, including venue aliases', () => {
  const a = "Krapp's Last Tape / Godot's To-Do List";
  const b = "Godot's To-Do List";
  const rows = [
    show({ id: 'renamed', venue: 'Shaftesbury Theatre', title: a }),
    show({ id: 'house', venue: 'The Theatre Royal Haymarket', title: b }),
    show({ id: 'room', venue: 'Soho Playhouse Main Stage', title: a }),
    show({ id: 'new-name', venue: 'Judi Dench Theatre', title: b }),
    show({ id: 'reordered', venue: 'Haymarket, Theatre Royal', title: a }),
    show({ id: 'building', venue: 'Soho Playhouse @ The Building', title: b }),
    show({ id: 'other', venue: 'Soho Playhouse Gardens', title: b }),
    show({ id: 'later', venue: 'Soho Playhouse', title: a, openingDate: '2027-03-01', closingDate: '2027-06-01' }),
    show({ id: 'unknown', venue: 'TBA', title: a }),
    show({ id: 'unknown2', venue: 'TBA', title: b }),
    show({ id: 'empty', venue: '', title: b }),
    show({ id: 'empty2', venue: undefined, title: a }),
  ];
  function byPair(items) {
    const expected = [];
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        expected.push(...findTitleFragmentDupes([items[i], items[j]]));
      }
    }
    return expected;
  }
  assert.deepEqual(byPair(rows).map(d => [d.a, d.b]), [
    ['renamed', 'new-name'], ['house', 'reordered'], ['room', 'building'],
  ]);
  for (const group of [rows, rows.slice().reverse(), [...rows, rows[0]]]) {
    assert.deepEqual(findTitleFragmentDupes(group), byPair(group));
  }
  rows[3].venue = 'Another Theatre';
  assert.deepEqual(findTitleFragmentDupes(rows), byPair(rows));
  assert.equal(findTitleFragmentDupes(rows).length, 2, 'no venue survives into the next call');
});

test('a batch reads each row once and leaves the two-row and empty cases alone', () => {
  // The getter only counts reads. Each row has a fixed value.
  let reads = 0;
  const rows = Array.from({ length: 12 }, (_, i) => ({
    ...show({ id: String(i) }),
    get venue() { reads++; return i % 4 ? 'The Playhouse ' + (i % 4) : ''; },
  }));
  findTitleFragmentDupes(rows);
  assert.equal(reads, rows.length);
  reads = 0;
  findTitleFragmentDupes(rows.slice(0, 2));
  assert.equal(reads, 2);
  assert.deepEqual(findTitleFragmentDupes([null]), []);
  assert.deepEqual(findTitleFragmentDupes(null), []);
  // Preserve the existing failure for malformed rows. Never silently skip one.
  assert.throws(() => findTitleFragmentDupes([rows[0], null, rows[1]]), TypeError);
  assert.throws(() => findTitleFragmentDupes(new Array(4)), TypeError);
});

test('word keys for repeated houses grow with rows, not pairs', (t) => {
  const names = Array.from({ length: 6 }, (_, i) => 'fixture hall ' + i);
  const rows = Array.from({ length: 24 }, (_, i) =>
    show({ id: String(i), venue: names[i % names.length] }));
  // Count only the word splits on these venue names during the synchronous scan.
  // This guards the second conversion without a timing threshold or a production hook.
  const split = String.prototype.split;
  let count = 0;
  const spy = t.mock.method(String.prototype, 'split', function (...args) {
    if (args[0] === ' ' && names.includes(String(this))) count++;
    return Reflect.apply(split, this, args);
  });
  try {
    findTitleFragmentDupes(rows);
  } finally {
    spy.mock.restore();
  }
  assert.ok(count >= names.length && count <= rows.length, 'venue splits: ' + count);
});
