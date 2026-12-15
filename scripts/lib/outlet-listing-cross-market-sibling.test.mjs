// BRO-9420: NYSR's "It's a Wonderful Life: It's a Generally Wonderful Show" (2026-11-23) was missed by the first
// pass. The West End show "It's a Wonderful Life" matched on its full title, the cross-market guard refused it, and
// Broadway's "It's A Wonderful Life: A Live Radio Play" was dropped from page-confirm as ambiguous with that
// London show. Only a same-market sibling is a rival.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const BWAY = { id: 'its-a-wonderful-life-a-live-radio-play-2026', title: 'It’s A Wonderful Life: A Live Radio Play', status: 'open', market: 'broadway', category: 'broadway', openingDate: '2026-11-23', previewsStartDate: '2026-11-04' };
const WEST = { id: 'its-a-wonderful-life-off-west-end-2026', title: 'It’s a Wonderful Life', status: 'open', market: 'west-end', category: 'off-west-end', openingDate: '2026-11-24', previewsStartDate: '2026-11-19' };
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([BWAY, WEST]));
require('./show-names').setPressNameShows([BWAY, WEST]);
const { findPageConfirmCandidates } = require('./outlet-listing-helpers');

const item = { url: 'https://nystagereview.com/2026/11/23/its-a-wonderful-life-its-a-generally-wonderful-show/', headline: 'It’s a Wonderful Life: It’s a Generally Wonderful Show', publishDate: '2026-11-23', description: '' };
const opts = { alreadyMatched: [WEST], reviewOnlyFeed: true, nowMs: Date.parse('2026-11-23') };

test('Broadway show is a page-confirm candidate despite a same-titled West End show', () => {
  const c = findPageConfirmCandidates(item, [BWAY, WEST], opts);
  assert.deepEqual(c.map((x) => x.show.id), [BWAY.id]);
});

test('same-market sibling with the same main title is still ambiguous', () => {
  const twin = { ...WEST, id: 'its-a-wonderful-life-other-2026', market: 'broadway', category: 'off-broadway' };
  const c = findPageConfirmCandidates(item, [BWAY, twin], { ...opts, alreadyMatched: [twin] });
  assert.deepEqual(c, []);
});

test('a cross-market transfer sharing a credited name stays a rival (same production, same credits)', () => {
  const transfer = { ...WEST, creativeTeam: [{ name: 'Joe Landry', role: 'Playwright' }] };
  const bway = { ...BWAY, creativeTeam: [{ name: 'Joe Landry', role: 'Playwright' }] };
  const c = findPageConfirmCandidates(item, [bway, transfer], opts);
  assert.deepEqual(c, []);
});

test('page naming only the London cast does not confirm the Broadway show', () => {
  const { pageConfirmsShow } = require('./outlet-listing-helpers');
  const bway = { ...BWAY, creativeTeam: [{ name: 'Jerry Zaks', role: 'Director' }], cast: [{ name: 'Mark Linn Baker' }] };
  assert.equal(pageConfirmsShow('It’s a Wonderful Life at Jermyn Street Theatre, directed by Tom Brown, with Jane Smith', bway), false);
});

test('a page-confirmed Broadway show outranks the London title-only match; same-market matches stay', () => {
  const { dropShowsOutrankedByConfirmed } = require('./outlet-listing-helpers');
  assert.deepEqual(dropShowsOutrankedByConfirmed([WEST], [BWAY]).map((s) => s.id), []);
  assert.deepEqual(dropShowsOutrankedByConfirmed([WEST, BWAY], [BWAY]).map((s) => s.id), [BWAY.id]);
  const twin = { ...WEST, id: 'twin', market: 'broadway' };
  assert.deepEqual(dropShowsOutrankedByConfirmed([twin], [BWAY]).map((s) => s.id), ['twin']);
});
