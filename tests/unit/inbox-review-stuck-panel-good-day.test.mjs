import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');
const { renderIdleHtml } = require('../../scripts/lib/board-summary.js');

// BRO-10390: the real Dec 30 row (5 stuck cards, the limit), rendered by the real panel.
const panel = (count) => R.htmlToLines(renderIdleHtml(
  [{ date: '2026-12-30', count, oldestDays: 21, aged: 1, dated: 122, far: 4 }],
  (s) => String(s), { now: new Date('2026-12-30T12:00:00Z') }));
const claim = { issue: '1 card has been quiet for 21 days', quote: 'Longest quiet: 21 days. 1 of them were touched this week' };

test('a good-day stuck panel does not raise its oldest card as a problem', () => {
  assert.equal(R.isGoodDayStuckClaim(claim, panel(5)), true);
});

test('a quote of the panel heading alone is dropped on a good day too', () => {
  assert.equal(R.isGoodDayStuckClaim({ quote: 'Stuck: quiet for 7 days or open for 21, nothing scheduled' }, panel(5)), true);
});

test('a bad day, another quote, or another report is still judged', () => {
  assert.equal(R.isGoodDayStuckClaim(claim, panel(13)), false);
  assert.equal(R.isGoodDayStuckClaim({ quote: 'site: 2 issues' }, panel(5)), false);
  assert.equal(R.isGoodDayStuckClaim(claim, 'Longest quiet: 21 days.'), false);
});

test('the reviewer applies it to every listed candidate', () => {
  assert.match(readFileSync(new URL('../../scripts/inbox-review.js', import.meta.url), 'utf8'), /!R\.isGoodDayStuckClaim\(c, reports\[i\]\.body\)/);
});
