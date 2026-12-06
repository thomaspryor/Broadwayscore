// BRO-8640: Liam O'Dell's and The Telegraph's reviews of Lear at the Yard Theatre (Ian McKellen, Dec 2026)
// were filed under the Sheffield Crucible King Lear: the title matched both productions, the Crucible stub
// claimed the URL first, and the cross-show ownership guard then refused the Yard. preferNamedVenue keeps the
// production whose house the headline/slug names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { preferNamedVenue, preferNamedMarket, findMatchingShows } = require('./outlet-listing-helpers.js');

// shows.json rows (2026-12-06), Crucible as it stood while it still read "open" with no closing date.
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
  const src = fs.readFileSync(new URL('../outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /preferNamedVenue\(preferNamedMarket\(findMatchingShows\(/);
});
