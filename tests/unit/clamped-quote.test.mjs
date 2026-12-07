// Score-rail review card (2026-12-07, ship-check): the two-line quote clamp
// must stay usable without a mouse and without JavaScript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/components/ReviewsList.tsx', import.meta.url), 'utf8');
const clamp = src.slice(src.indexOf('function ClampedQuote('), src.indexOf('const ReviewCard = memo('));

test('an expanded quote keeps a focusable collapse button', () => {
  assert.match(clamp, /data-testid="review-quote-less"/);
  assert.match(clamp, /aria-expanded=\{true\}/);
});
test('focus landing on a clipped link opens the quote', () => {
  assert.match(clamp, /onFocusCapture=/);
});
test('selecting text does not toggle the quote', () => {
  assert.match(clamp, /getSelection\(\)/);
});
test('without JavaScript quotes are shown whole', () => {
  assert.match(src, /<noscript hidden.*review-quote.*line-clamp:unset/);
});
