// BRO-7821: The Reviews Hub headline "<Show> – <Venue>, <City>" (no "review" word) must match a
// credit-less short-title show at its own venue. Nero (4 letters) was missed by the first pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findMatchingShows } = require('./outlet-listing-helpers.js');
const { useShowsFixture } = require('./shows-json-fixture.js');

const nero = { id: 'nero-off-west-end-2026', title: 'Nero', venue: 'Southwark Playhouse', openingDate: '2026-11-06', previewsStartDate: '2026-11-02', closingDate: '2026-12-05', status: 'open', category: 'off-west-end', creativeTeam: [], cast: [] };
process.on('exit', useShowsFixture([nero]));
const ids = (h, slug, pub) => findMatchingShows(h, slug, [nero], '', { publishDate: pub, nowMs: Date.parse(pub) }).map((s) => s.id);

test('Reviews Hub "Nero – Southwark Playhouse Elephant, London" matches Nero', () => {
  assert.deepEqual(ids('Nero – Southwark Playhouse Elephant, London', '/nero-southwark-playhouse-elephant-london/', '2026-11-08'), [nero.id]);
});
test('the real Reviews Hub headline, dash flush against the title ("Nero- Southwark ..."), matches Nero', () => {
  // The feed item as published 2026-11-08 09:59 UTC; the credit-less show row has no cast/creative yet.
  assert.deepEqual(ids('Nero- Southwark Playhouse Elephant, London', '/nero-southwark-playhouse-elephant-london/', '2026-11-08'), [nero.id]);
  // A hyphen inside a word never splits a headline.
  assert.deepEqual(ids('Nero-esque – Southwark Playhouse, London', '/nero-esque-southwark-playhouse-london/', '2026-11-08'), []);
  assert.deepEqual(ids('Nero- Hampstead Theatre, London', '/nero-hampstead-theatre-london/', '2026-11-08'), []);
});
test('news about the title at the venue does not match', () => {
  assert.deepEqual(ids('Nero cast announced for Southwark Playhouse Elephant', '/nero-cast-announced-for-southwark-playhouse-elephant/', '2026-11-08'), []);
});
test('same shape at another venue does not match', () => {
  assert.deepEqual(ids('Nero – Hampstead Theatre, London', '/nero-hampstead-theatre-london/', '2026-11-08'), []);
});
test('same shape outside the run window does not match', () => {
  assert.deepEqual(ids('Nero – Southwark Playhouse Elephant, London', '/nero-southwark-playhouse-elephant-london/', '2027-03-01'), []);
});
test('title-venue headlines with a news or ticket tail do not match', () => {
  for (const h of ['Nero – Southwark Playhouse extends run', 'Nero – Southwark Playhouse: cast announced',
    'Nero - Southwark Playhouse interview: the director on Rome', 'Nero – Southwark Playhouse | Tickets']) {
    assert.deepEqual(ids(h, '/x/', '2026-11-08'), [], h);
  }
});
