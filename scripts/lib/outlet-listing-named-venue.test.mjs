// BRO-8640: Liam O'Dell's and The Telegraph's reviews of Lear at the Yard Theatre (Ian McKellen, Dec 2026)
// were filed under the Sheffield Crucible King Lear: the title matched both productions, the Crucible stub
// claimed the URL first, and the cross-show ownership guard then refused the Yard. preferNamedVenue keeps the
// production whose house the headline/slug names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
// Fixture registry, not the live show registry (BRO-8107 live-data lane).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'lear-off-west-end-2026', title: 'Lear', status: 'open' }]));
require('./show-names').setPressNameShows([]);
const { preferNamedVenue, preferNamedMarket, findMatchingShows } = require('./outlet-listing-helpers.js');

// Show rows as stored on 2026-12-06, Crucible as it stood while it still read "open" with no closing date.
const yard = { id: 'lear-off-west-end-2026', title: 'Lear', venue: 'The Yard Theatre', status: 'open', openingDate: '2026-12-01', previewsStartDate: '2026-11-17', closingDate: '2027-01-02', category: 'off-west-end', market: 'west-end' };
const crucible = { id: 'king-lear-crucible-regional-2026', title: 'King Lear', venue: 'Crucible Theatre, Sheffield', status: 'open', openingDate: '2026-09-05', previewsStartDate: null, closingDate: null, category: 'regional' };
const orangeTree = { id: 'king-lear-2-off-west-end-2026', title: 'King Lear', venue: 'Orange Tree Theatre', status: 'upcoming', openingDate: null, previewsStartDate: null, closingDate: '2027-04-10', category: 'off-west-end', market: 'west-end' };
const allShows = [yard, crucible, orangeTree];
const ids = (shows) => shows.map((s) => s.id).sort();

const liamSlug = '/2026/12/02/lear-review-the-yard-theatre-london-ian-mckellen-king-lear-shakespeare-taylor-russell-about-cordelia/';
const liamHeadline = 'Lear review – The Yard Theatre, London: Ian McKellen’s King Lear';

test('the title rules alone file the Yard review under both productions (the bug)', () => {
  const m = findMatchingShows(liamHeadline, liamSlug, [yard, crucible], '', { publishDate: '2026-12-02', nowMs: Date.parse('2026-12-03') });
  assert.deepEqual(ids(m), ids([yard, crucible]));
});

test('a headline naming the Yard Theatre keeps only the Yard production', () => {
  const m = findMatchingShows(liamHeadline, liamSlug, [yard, crucible], '', { publishDate: '2026-12-02', nowMs: Date.parse('2026-12-03') });
  assert.deepEqual(ids(preferNamedVenue(preferNamedMarket(m, liamHeadline, liamSlug), liamHeadline, liamSlug, { allShows })), [yard.id]);
});

test('an item naming another production\'s house (Orange Tree) matches neither pool show', () => {
  const slug = '/shows-king-lear-richard-ii-orange-tree-theatre/';
  assert.deepEqual(preferNamedVenue([crucible], 'King Lear / Richard II – Orange Tree Theatre', slug, { allShows }), []);
});

test('a return run in the same building under another name does not void the match (Death Note, Barbican)', () => {
  const dn26 = { id: 'death-note-the-musical-off-west-end-2026', title: 'Death Note: The Musical', venue: 'Barbican Centre', status: 'open', openingDate: '2026-08-05', category: 'off-west-end', market: 'west-end' };
  const dn27 = { id: 'death-note-the-musical-off-west-end-2027', title: 'Death Note: The Musical', venue: 'Barbican Theatre', status: 'upcoming', openingDate: null, category: 'off-west-end', market: 'west-end' };
  assert.deepEqual(ids(preferNamedVenue([dn26], 'Death Note: The Musical – Barbican Theatre, London', '/death-note-the-musical-barbican-theatre-london/', { allShows: [dn26, dn27] })), [dn26.id]);
});

test('no house named: the title match stands (recall unchanged)', () => {
  assert.deepEqual(ids(preferNamedVenue([yard, crucible], 'King Lear review: a towering performance', '/king-lear-review/', { allShows })), ids([yard, crucible]));
  assert.deepEqual(ids(preferNamedVenue([crucible], 'King Lear review', '/king-lear-review/', { allShows })), [crucible.id]);
});

test('a one-word house form never decides ("Yard" alone)', () => {
  assert.deepEqual(ids(preferNamedVenue([yard, crucible], 'Lear in the yard', '/lear-in-the-yard/', { allShows })), ids([yard, crucible]));
});

test('the poller applies it to feed matches', () => {
  const src = fs.readFileSync(new URL('./outlet-item-filing.js', import.meta.url), 'utf8');
  assert.match(src, /preferNamedVenue\(titleMatched, headline, urlSlug, \{ allShows, publishDate, outletId \}\)/);
  // a dropped show must not come back through page-confirm or the venue-headline fallback
  assert.match(src, /censusOk\(c\.show\) && lateOk\(c\.show\) && !venueDropped\.has\(c\.show\.id\)/);
  assert.match(src, /if \(venueDropped\.size === 0\) feedMatched = venueHeadlineMatches\(/);
  // BRO-9179: the slug nominee may still be tried then, and passes the same venueDropped check.
  assert.match(src, /slugNominee && fits\.length === 0 && fileable\(slugNominee\)/);
});

test('a roundup of unrelated titles keeps the title whose house is not named', () => {
  const hamlet = { id: 'hamlet-x', title: 'Hamlet', venue: 'Royal Court Theatre', status: 'open', category: 'west-end' };
  const macbeth = { id: 'macbeth-x', title: 'Macbeth', venue: 'Almeida Theatre', status: 'open', category: 'west-end' };
  assert.deepEqual(ids(preferNamedVenue([hamlet, macbeth], 'Hamlet at Royal Court Theatre and Macbeth review', '/hamlet-macbeth/', { allShows: [hamlet, macbeth] })), ids([hamlet, macbeth]));
});

test('a generic lead word does not make two houses one building (Theatre Royal Bath / York)', () => {
  const bath = { id: 'hamlet-bath', title: 'Hamlet', venue: 'Theatre Royal Bath', status: 'open', category: 'regional' };
  const york = { id: 'hamlet-york', title: 'Hamlet', venue: 'Theatre Royal York', status: 'closed', closingDate: '2026-11-30', category: 'regional' };
  assert.deepEqual(preferNamedVenue([bath], 'Hamlet review – Theatre Royal York', '/hamlet-theatre-royal-york/', { allShows: [bath, york], publishDate: '2026-12-02' }), []);
});

test('a long-closed production at the named house does not void the match (an origin-house mention)', () => {
  const now = { id: 'play-transfer', title: 'The Play', venue: 'Harold Pinter Theatre', status: 'open', category: 'west-end' };
  const origin = { id: 'play-origin', title: 'The Play', venue: 'Donmar Warehouse', status: 'closed', closingDate: '2025-03-01', category: 'off-west-end' };
  assert.deepEqual(ids(preferNamedVenue([now], 'The Play review: the Donmar Warehouse hit transfers', '/the-play-review/', { allShows: [now, origin], publishDate: '2026-12-02' })), [now.id]);
});

test('a rival whose title is not in the item never voids it (The Story at the Olivier vs West Side Story)', () => {
  const story = { id: 'the-story-west-end-2026', title: 'The Story', venue: 'National Theatre (Olivier)', status: 'open', category: 'west-end' };
  const wss = { id: 'west-side-story-nt', title: 'West Side Story', venue: 'Olivier Theatre', status: 'upcoming', category: 'west-end' };
  assert.deepEqual(ids(preferNamedVenue([story], 'The Story – Olivier Theatre', '/reviews/the-story-olivier-theatre-25983', { allShows: [story, wss], publishDate: '2026-09-04' })), [story.id]);
});

test('missing or malformed publishDate never throws and never exempts a rival (BRO-8640 toDateMs)', () => {
  const now = { id: 'play-transfer', title: 'The Play', venue: 'Harold Pinter Theatre', status: 'open', category: 'west-end' };
  const origin = { id: 'play-origin', title: 'The Play', venue: 'Donmar Warehouse', status: 'closed', closingDate: '2025-03-01', category: 'off-west-end' };
  const run = (publishDate) => preferNamedVenue([now], 'The Play review: the Donmar Warehouse hit transfers', '/the-play-review/', { allShows: [now, origin], publishDate });
  // No usable date: the closed rival cannot be called long closed, so it still voids the match.
  for (const bad of [undefined, null, '', 'not a date']) assert.deepEqual(run(bad), [], String(bad));
  assert.deepEqual(ids(run('2026-12-02')), [now.id]);
  assert.deepEqual(ids(run('December 2nd, 2026')), [now.id]);
});
