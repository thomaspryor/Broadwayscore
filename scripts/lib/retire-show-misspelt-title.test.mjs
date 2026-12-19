// BRO-8475: retire-show accepts a duplicate whose title is a misspelling of the kept row's
// (real rows from shows.json 2026-11-30). Real module is require()d (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { applyRetireShow } = require('./retire-show-action.js');

const kept = { id: 'liza-pulman-and-joe-stilgoe-hooray-for-holly-off-west-end-2026', title: 'Liza Pulman And Joe Stilgoe: Hooray For Holly', venue: 'Lyric Hammersmith', market: 'west-end', category: 'off-west-end', status: 'upcoming', previewsStartDate: '2026-12-14', closingDate: '2026-12-15' };
const typo = { ...kept, id: 'liza-pulman-and-joestiloe-hooray-for-holly-off-west-end-2026', title: 'Liza Pulman And JoeStiloe: Hooray For Holly' };
const run = (dup, over = {}) => {
  const shows = [structuredClone(kept), { ...structuredClone(dup), ...over }];
  const r = applyRetireShow(shows, { id: dup.id, expectTitle: shows[1].title, duplicateOf: kept.id, reason: 'BRO-8475 test' }, { reviewCount: () => 0, retire: () => true });
  return { r, shows };
};

test('accepts the misspelt-title duplicate', () => {
  const { r, shows } = run(typo);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map(s => s.id), [kept.id]);
});

test('still refuses a different show, a far title, another house, or another run', () => {
  assert.equal(run(typo, { title: 'Liza Pulman And Someone Else: Hooray For Holly' }).r.ok, false, 'different words');
  assert.equal(run(typo, { venue: 'Wilton\'s Music Hall' }).r.ok, false, 'house');
  assert.equal(run(typo, { previewsStartDate: '2027-12-14', closingDate: '2027-12-15' }).r.ok, false, 'return run');
  const long = { ...kept, title: 'The Complete Works Of Shakespeare Part 1' };
  const part2 = { ...long, id: 'part-2', title: 'The Complete Works Of Shakespeare Part 2' };
  const rr = (k, d) => applyRetireShow([structuredClone(k), structuredClone(d)], { id: d.id, expectTitle: d.title, duplicateOf: k.id, reason: 'x' }, { reviewCount: () => 0, retire: () => true });
  assert.equal(rr(long, part2).ok, false, 'Part 1 vs Part 2');
  assert.equal(rr({ ...long, title: 'Summer Gala Concert Evening 2026' }, { ...part2, title: 'Summer Gala Concert Evening 2027' }).ok, false, 'year');
  assert.equal(rr({ ...long, title: 'An Evening With Dan Smith Live Tonight' }, { ...part2, title: 'An Evening With Don Smith Live Tonight' }).ok, false, 'name swap');
  assert.equal(rr({ ...long, title: 'An Evening With Christine Smith Live' }, { ...part2, title: 'An Evening With Christina Smith Live' }).ok, false, 'long same-word name swap');
  const short = { ...kept, title: 'Hamlet' };
  const r = applyRetireShow([structuredClone(short), { ...structuredClone(short), id: 'hamlet-x', title: 'Hamlat' }], { id: 'hamlet-x', expectTitle: 'Hamlat', duplicateOf: kept.id, reason: 'x' }, { reviewCount: () => 0, retire: () => true });
  assert.equal(r.ok, false, 'short titles never match by distance');
});

// BRO-8338: leading article plus trailing plural of one run (real rows, Boston, 2026-12-02).
test('accepts "The X Nutcracker" vs "X Nutcrackers" same house and run, refuses a different title', () => {
  const k = { id: 'the-extraordinary-nutcracker-regional-2026', title: 'The Extraordinary Nutcracker', venue: 'Arlekin Players Theatre, Boston, MA', market: 'regional', category: 'regional', status: 'upcoming', openingDate: '2026-12-05', discoverySource: 'cityfinder-boston' };
  const d = { ...k, id: 'extraordinary-nutcrackers-regional-2026', title: 'Extraordinary Nutcrackers' };
  const rr = (dd) => applyRetireShow([structuredClone(k), structuredClone(dd)], { id: dd.id, expectTitle: dd.title, duplicateOf: k.id, reason: 'x' }, { reviewCount: () => 0, retire: () => true });
  assert.equal(rr(d).ok, true, rr(d).reason);
  assert.equal(rr({ ...d, title: 'Extraordinary Nutcrackers Two' }).ok, false, 'different title');
  assert.equal(rr({ ...d, venue: 'Other House, Boston, MA' }).ok, false, 'other house');
});

// BRO-8338 edge cases: the article+plural rule must stay narrow.
test('article+plural rule: short, non-article and different-word titles are refused', () => {
  const base = { id: 'k', title: 'The Extraordinary Nutcracker', venue: 'Arlekin Players Theatre, Boston, MA', market: 'regional', category: 'regional', status: 'upcoming', openingDate: '2026-12-05', discoverySource: 'cityfinder-boston' };
  const rr = (kt, dt) => applyRetireShow([{ ...structuredClone(base), title: kt }, { ...structuredClone(base), id: 'd', title: dt }], { id: 'd', expectTitle: dt, duplicateOf: 'k', reason: 'x' }, { reviewCount: () => 0, retire: () => true });
  assert.equal(rr('The Cats', 'Cat').ok, false, 'short title');
  assert.equal(rr('The Extraordinary Nutcracker', 'Extraordinary Nutcracker Gala').ok, false, 'extra word');
  assert.equal(rr('The Extraordinary Nutcracker', 'Remarkable Nutcrackers').ok, false, 'different word');
  assert.equal(rr('Extraordinary Nutcracker Tales', 'Extraordinary Nutcracker Tale').ok, true, 'plural of last word, same run');
});
