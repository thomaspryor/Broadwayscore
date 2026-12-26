// A closed show with no closing date must not be moved to West End: validate-data.js
// rejects that combination, and the move lands after its check, so main goes red.
// Run: node --test scripts/lib/london-category-undated.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { settledLondonCategory } = require('./london-category.js');
const { healShows } = require('./heal-shows.js');
const { applyAddShow } = require('./add-show-action.js');

const row = (o) => ({ id: 'x', title: 'X', slug: 'x', category: 'off-west-end', venue: 'Harold Pinter Theatre', status: 'closed', closingDate: null, images: {}, ...o });
const healed = (show) => {
  const data = { shows: [show] };
  healShows(data, { today: '2026-12-23', imagesPresent: false, imageExists: () => false, imageSources: {}, reviewCountByShow: {} });
  return data.shows[0].category;
};

test('closed and undated: the stored move to West End waits, the built site still shows it there', () => {
  for (const closingDate of [null, undefined, '']) {
    assert.deepEqual(settledLondonCategory(row({ closingDate })), { category: 'off-west-end', reason: null, held: 'west-end' });
  }
  assert.equal(healed(row({})), 'west-end');
});

test('once the closing date is known, the move happens', () => {
  assert.equal(settledLondonCategory(row({ closingDate: '2026-07-04' })).category, 'west-end');
  assert.equal(healed(row({ closingDate: '2026-07-04' })), 'west-end');
});

test('an open undated show still moves by venue alone', () => {
  assert.equal(settledLondonCategory(row({ status: 'open' })).category, 'west-end');
  assert.equal(healed(row({ status: 'open' })), 'west-end');
});

test('an undated closed row at an Off-West End venue still leaves West End', () => {
  assert.equal(settledLondonCategory(row({ category: 'west-end', venue: 'Donmar Warehouse' })).category, 'off-west-end');
});

test('add-show refuses a closed undated show at a West End venue and names the fix', () => {
  const show = { type: 'play', tags: [], market: 'west-end', openingDate: '2026-06-24', ...row({}), id: 'example-tribute-off-west-end-2026', slug: 'example-tribute-off-west-end-2026', title: 'Example Tribute' };
  const r = applyAddShow([], { show });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no closingDate/);
});
