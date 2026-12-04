// BRO-8743: The Recs headlines every review "<Show> – <Venue> ★★★★". The first pass missed two of them:
// Speculations (status still "announced", no dates, on its press night) and Fly You Fools (headlined
// "Fly, You Fool"). venueHeadlineMatches is the poller's fallback when no title rule matched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { venueHeadlineMatches, findMatchingShows } = require('./outlet-listing-helpers.js');

// shows.json rows as they stood when the poller read the feed (data repo e56379ab / d0e24ee4).
const speculations = { id: 'speculations-off-west-end-2026', title: 'Speculations', venue: 'Marylebone Theatre', status: 'announced', openingDate: null, previewsStartDate: null, category: 'off-west-end', market: 'west-end' };
const flyYouFools = { id: 'fly-you-fools-off-west-end-2026', title: 'Fly You Fools', venue: 'Southwark Playhouse', status: 'open', openingDate: '2026-11-28', previewsStartDate: '2026-11-25', closingDate: '2027-01-16', category: 'off-west-end', market: 'west-end' };
const ids = (h, shows, pub) => venueHeadlineMatches(h, shows, pub).map((s) => s.id);

test('the poller calls the fallback, offering announced shows to it', () => {
  const src = fs.readFileSync(new URL('../outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /venueHeadlineMatches\(headline, \[\.\.\.showPool, \.\.\.announcedShows\]/);
});

test('The Recs "Fly, You Fool – Southwark Playhouse ★★★★" files under Fly You Fools', () => {
  const h = 'Fly, You Fool – Southwark Playhouse ★★★★';
  // The title rules alone miss it (this was the first-pass miss).
  assert.deepEqual(findMatchingShows(h, '/fly-you-fool-southwark-playhouse/', [flyYouFools], '', { publishDate: '2026-11-29', nowMs: Date.parse('2026-11-30') }), []);
  assert.deepEqual(ids(h, [flyYouFools], '2026-11-29'), [flyYouFools.id]);
});

test('The Recs "Speculations – Marylebone Theatre ★★★★★" files under the still-announced, undated show', () => {
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [speculations], '2026-11-05'), [speculations.id]);
});

test('an announced show needs its exact title (no loose form) and its own house', () => {
  assert.deepEqual(ids('Speculation – Marylebone Theatre ★★★★★', [speculations], '2026-11-05'), []);
  assert.deepEqual(ids('Speculations – Hampstead Theatre ★★★★★', [speculations], '2026-11-05'), []);
});

test('an announced show with future dates does not take a review outside its run window', () => {
  const future = { ...speculations, previewsStartDate: '2027-05-01', openingDate: '2027-05-08' };
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [future], '2026-11-05'), []);
});

test('loose form: outside the run window, at another venue, or with a news tail does not match', () => {
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [flyYouFools], '2027-06-01'), []);
  assert.deepEqual(ids('Fly, You Fool – Hampstead Theatre ★★★★', [flyYouFools], '2026-11-29'), []);
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse extends run', [flyYouFools], '2026-11-29'), []);
  assert.deepEqual(ids('Fly You Fool review', [flyYouFools], '2026-11-29'), []);
});

test('loose form never changes a word, only a plural s, and needs 2+ words', () => {
  assert.deepEqual(ids('Fly, You Fooled – Southwark Playhouse ★★★★', [flyYouFools], '2026-11-29'), []);
  const nero = { ...flyYouFools, id: 'neros', title: 'Neros' };
  assert.deepEqual(ids('Nero – Southwark Playhouse ★★★★', [nero], '2026-11-29'), []);
});

test('two shows at one house that both qualify: nothing is filed', () => {
  const twin = { ...flyYouFools, id: 'fly-you-fool-other', title: 'Fly You Fool' };
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [flyYouFools, twin], '2026-11-29'), []);
});

test('closed shows and items without a publish date never match', () => {
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [{ ...flyYouFools, status: 'closed' }], '2026-11-29'), []);
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [speculations], null), []);
});
