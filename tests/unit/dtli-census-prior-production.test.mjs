import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseDtli } = require('../../scripts/lib/review-census.js');

const item = (outlet, date, href) => `<div class="review-item"><div class="review_image"><div>${outlet}</div></div>
<h2 class="review-item-critic-name">Some<br/>Critic</h2><h3 class="review-item-date">${date}</h3>
<p class="paragraph">Text of the notice that is long enough to count as an excerpt for the parser here.</p>
<a href="${href}" target="_blank" class="button-pink review-item-button">READ THE REVIEW</a></div>`;
const page = [
  item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html'),
  item('TheaterMania', 'November 12, 2026', 'https://www.theatermania.com/new-run.html'),
].join('\n');
const show = { id: 'x-off-broadway-2026', title: 'X', category: 'off-broadway', openingDate: '2026-11-10', previewsStartDate: '2026-10-28', status: 'open' };

test('DTLI census drops a prior staging notice dated years before this production', () => {
  const urls = parseDtli(page, 'x-off-broadway-2026', show).map((r) => r.url);
  assert.deepEqual(urls, ['https://www.theatermania.com/new-run.html']);
});

test('without a show record every notice is kept (fail open)', () => {
  assert.equal(parseDtli(page, 'x-off-broadway-2026').length, 2);
});

test('a page with only prior-staging notices is empty but not a broken parser', () => {
  const oldOnly = item('The New York Times', 'November 24, 2014', 'http://www.nytimes.com/2014/11/25/theater/old-run.html');
  const rows = parseDtli(oldOnly, 'x-off-broadway-2026', show);
  assert.equal(rows.length, 0);
  assert.equal(rows.droppedOutOfRun, 1);
  assert.equal(parseDtli(page, 'x-off-broadway-2026', show).droppedOutOfRun, 1);
});
