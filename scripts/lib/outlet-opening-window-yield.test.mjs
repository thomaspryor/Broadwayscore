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

const LEAR = { text: 'Lear review – a bold new staging /2026/12/lear-review/' };
test('closed King Lear (UK) yields to the running Lear (UK) when the item names only "Lear"', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, yard], LEAR)), [yard.id]);
});
test('an item that names "King Lear" keeps the closed King Lear', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, yard], { text: 'King Lear review: Sheffield' })), [crucible.id, yard.id]);
});
test('no item text: no yield', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, yard])), [crucible.id, yard.id]);
});
test('a closed show in another country is left to the other gates', () => {
  assert.deepEqual(ids(yieldClosedToRunningRelated([chicago, yard], LEAR)), [chicago.id, yard.id]);
});
test('unrelated titles, no running match, or a single match: unchanged', () => {
  const other = { ...yard, id: 'x', title: 'Hamlet' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, other], LEAR)), [crucible.id, other.id]);
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, chicago], LEAR)), [crucible.id, chicago.id]);
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible], LEAR)), [crucible.id]);
});
test('real catalog pairs the item names in full keep the closed show (Romeo and Juliet / & Juliet, Six Degrees / SIX)', () => {
  const rj = { id: 'romeo-and-juliet-off-broadway-2026', title: 'Romeo and Juliet', market: 'off-broadway', category: 'off-broadway', venue: 'X', status: 'closed' };
  const andJ = { id: 'and-juliet-2022', title: '& Juliet', market: 'broadway', category: 'broadway', venue: 'Sondheim Theatre', status: 'open' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([rj, andJ], { text: 'Romeo and Juliet review /romeo-and-juliet-review/' })), [rj.id, andJ.id]);
  const sixDeg = { id: 'six-degrees-of-separation-2017', title: 'Six Degrees of Separation', market: 'broadway', category: 'broadway', venue: 'Ethel Barrymore', status: 'closed' };
  const six = { id: 'six-2021', title: 'SIX', market: 'broadway', category: 'broadway', venue: 'Lena Horne', status: 'open' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([sixDeg, six], { text: 'Six Degrees of Separation, revisited' })), [sixDeg.id, six.id]);
});
test('the other direction, an announced rival, or an identical title: no yield', () => {
  const annieClosed = { id: 'annie-2020', title: 'Annie', market: 'broadway', category: 'broadway', venue: 'Palace Theatre', status: 'closed' };
  const agyg = { id: 'agyg-2026', title: 'Annie Get Your Gun', market: 'broadway', category: 'broadway', venue: 'Booth Theatre', status: 'open' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([annieClosed, agyg], { text: 'Annie Get Your Gun review' })), [annieClosed.id, agyg.id]);
  const announcedLear = { ...yard, status: 'announced' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, announcedLear], LEAR)), [crucible.id, announcedLear.id]);
  const previewsLear = { ...yard, status: 'previews' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, previewsLear], LEAR)), [previewsLear.id]);
  const sameTitle = { ...yard, id: 'king-lear-2026', title: 'King Lear' };
  assert.deepEqual(ids(yieldClosedToRunningRelated([crucible, sameTitle], { text: 'King Lear review' })), [crucible.id, sameTitle.id]);
});
test('a yield is logged with both ids', () => {
  const lines = [];
  yieldClosedToRunningRelated([crucible, yard], { ...LEAR, log: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /king-lear-crucible-regional-2026 yields to running lear-off-west-end-2026/);
});
test('the poller applies it after the named-house rule on the headline and slug, and yielded shows stay out of page-confirm', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../outlet-listing-poller.js', import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // BRO-8742: the yield output passes through the home-market tie-break, which only narrows it, before venueDropped.
  assert.match(src, /const houseKept = ow\.yieldClosedToRunningRelated\(\s*preferNamedVenue\(titleMatched/);
  assert.match(src, /const venueKept = preferOutletHomeMarket\(houseKept,/);
  assert.match(src, /text: `\$\{headline \|\| ''\} \$\{urlSlug \|\| ''\}`/);
  assert.match(src, /const venueDropped = new Set\(titleMatched\.filter\(\(s\) => !venueKept\.includes\(s\)\)/);
});
