import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { todayTixTitle } = require('../../scripts/lib/todaytix-title');
const { slugify } = require('../../scripts/lib/deduplication');
const { withMarketSuffix } = require('../../scripts/lib/market-slug');

test('TodayTix run labels are removed before title-based IDs are minted', () => {
  for (const [input, expected] of [
    ['Degenerates (Dec-Jan)', 'degenerates-off-broadway-2026'],
    ['A Show (December 2026 - January 2027)', 'a-show-off-broadway-2026'],
    ['A Show (Summer)', 'a-show-off-broadway-2026'],
  ]) {
    assert.equal(`${withMarketSuffix(slugify(todayTixTitle(input)), 'off-broadway')}-2026`, expected);
  }
});

test('real title parentheses and a bare season are preserved', () => {
  for (const input of ['Hamlet (May)', 'A Show (The Musical)', 'Summer', '(Summer)']) {
    assert.equal(todayTixTitle(input), input);
  }
});
