/**
 * BRO-6843: a fast extra tap on a ScrollRow arrow at the end of the row must
 * not fall through to the poster under it. Requires the real helper.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { scrollArrowState, SCROLL_ARROW_GRACE_MS } = require('../../src/lib/scroll-row-arrow.js');

test('scrollArrowState: shown while there is more row, absorbing right after a tap, hidden otherwise', () => {
  assert.equal(scrollArrowState({ canScroll: true, recentlyTapped: false }), 'shown');
  assert.equal(scrollArrowState({ canScroll: true, recentlyTapped: true }), 'shown');
  assert.equal(scrollArrowState({ canScroll: false, recentlyTapped: true }), 'absorbing');
  assert.equal(scrollArrowState({ canScroll: false, recentlyTapped: false }), 'hidden');
});

test('the grace window covers the PostHog gap between the 2nd and 3rd tap (about 0.5 s)', () => {
  assert.ok(SCROLL_ARROW_GRACE_MS >= 600 && SCROLL_ARROW_GRACE_MS <= 1500);
});

test('ScrollRow draws both arrows through scrollArrowState and keeps them disabled (a disabled button still catches the tap)', () => {
  const src = readFileSync(new URL('../../src/components/ScrollRow.tsx', import.meta.url), 'utf8');
  assert.match(src, /scrollArrowState\(/);
  assert.match(src, /arrowClass\(canLeft, -1\)/);
  assert.match(src, /arrowClass\(canRight, 1\)/);
  assert.doesNotMatch(src, /canRight \? '' : 'invisible'/);
  assert.match(src, /'absorbing' \? 'opacity-0/);
});
