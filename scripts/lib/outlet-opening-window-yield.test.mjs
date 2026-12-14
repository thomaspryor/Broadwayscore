// BRO-9286: a closed show yields to a running same-country production of a related title (Lear at the Yard vs
// Sheffield's King Lear, Dec 2026: the poller filed Yard reviews on the closed Crucible show by title).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { yieldClosedToRunningRelated } = require('./outlet-opening-window.js');

const yard = { id: 'lear-off-west-end-2026', title: 'Lear', market: 'west-end', category: 'off-west-end', venue: 'The Yard Theatre', status: 'open' };
const crucible = { id: 'king-lear-crucible-regional-2026', title: 'King Lear', market: 'regional', category: 'regional', venue: 'Crucible Theatre, Sheffield', status: 'closed' };
const chicago = { id: 'king-lear-regional-2026', title: 'King Lear', market: 'regional', category: 'regional', venue: 'Theater Wit, Chicago, IL', status: 'closed' };
const ids = (xs) => xs.map((s) => s.id);

test('closed King Lear (UK) yields to the running Lear (UK)', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, yard])), [yard.id]);
});
test('a closed show in another country is left to the other gates', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([chicago, yard])), [chicago.id, yard.id]);
});
test('unrelated titles, no running match, or a single match: unchanged', () => {
  const other = { ...yard, id: 'x', title: 'Hamlet' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, other])), [crucible.id, other.id]);
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, chicago])), [crucible.id, chicago.id]);
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible])), [crucible.id]);
});
test('the poller applies it before page-confirm (venueDropped keeps yielded shows out of the candidates)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /const titleMatched = ow\.yieldClosedToRunningRelated\(titleMatchedAll\)/);
  assert.match(src, /const venueDropped = new Set\(titleMatchedAll\.filter/);
});
