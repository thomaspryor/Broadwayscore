import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const { ticketLinkClass } = require('../../src/lib/ticket-link-class');
const page = readFileSync(new URL('../../src/app/compare/[shows]/page.tsx', import.meta.url), 'utf8');
const { COMPARE_GRID } = require('../../src/components/compare/CompareShowHeader');

test('partner pills retain readable light text on their dark background', () => {
  for (const position of [0, 1]) {
    const result = ticketLinkClass('bg-white/[0.06] text-gray-300 hover:text-white', true, position);
    assert.doesNotMatch(result, /text-gray-900/);
    assert.match(result, position ? /text-accent-gold\/85/ : /text-gray-300/);
  }
});

test('comparison rows reserve space for the Performances label', () => {
  assert.match(COMPARE_GRID, /grid-cols-\[88px_minmax\(0,1fr\)_minmax\(0,1fr\)\]/);
  assert.match(page, /label="Performances"/);
  assert.match(page, /\$\{COMPARE_GRID\} py-2\.5/);
});

test('closed shows do not expose lottery or rush offers in either column or the summary', () => {
  for (const side of ['A', 'B']) {
    assert.match(page, new RegExp(`const lotteryRush${side} = show${side}\\.status === 'closed' \\? undefined : getLotteryRush\\(show${side}\\.id\\)`));
  }
  assert.match(page, /openLotteryPrice\(lotteryRushA\)/);
  assert.match(page, /openLotteryPrice\(lotteryRushB\)/);
});
