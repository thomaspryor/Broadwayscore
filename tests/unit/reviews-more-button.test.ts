/**
 * BRO-8937: the "Show N more reviews" button must give feedback while loading
 * and after a failed load (rage clicks on /show/galileo).
 * Run: npx tsx --test tests/unit/reviews-more-button.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { moreButtonLabel, shouldStartMoreLoad } from '../../src/lib/reviews-more';

test('idle label shows the hidden count, singular and plural', () => {
  assert.equal(moreButtonLabel('idle', false, 14), 'Show 14 more reviews');
  assert.equal(moreButtonLabel('idle', false, 1), 'Show 1 more review');
});
test('loading and error states say so', () => {
  assert.match(moreButtonLabel('loading', false, 14), /Loading/);
  assert.match(moreButtonLabel('error', false, 14), /retry/i);
});
test('expanded always reads Show less', () => {
  for (const s of ['idle', 'loading', 'error'] as const) assert.equal(moreButtonLabel(s, true, 14), 'Show less');
});
test('a click during loading is ignored; idle and error can start a load', () => {
  assert.equal(shouldStartMoreLoad('loading'), false);
  assert.equal(shouldStartMoreLoad('idle'), true);
  assert.equal(shouldStartMoreLoad('error'), true);
});
test('ReviewsList wires the helpers into the button', () => {
  const src = fs.readFileSync('src/components/ReviewsList.tsx', 'utf8');
  assert.match(src, /moreButtonLabel\(moreState/);
  assert.match(src, /shouldStartMoreLoad\(moreState\)/);
  assert.match(src, /setMoreState\('idle'\); \}, \[moreKey\]/, 'stale loading/error resets when the data key changes');
  // BRO-9037: a late answer for an old key must not touch the new state; success clears, failure shows the retry label.
  assert.match(src, /if \(moreKeyRef\.current !== moreKey\) return;\s*setMoreState\(ok \? 'idle' : 'error'\)/);
  assert.match(src, /if \(rest\) setMoreState\('idle'\); \}, \[rest\]/, 'a prefetch that fills the list drops a stale error label');
  assert.match(src, /if \(!rows\) return loadedKeyRef\.current === key;/, 'a failed click fetch after the prefetch landed still has the list: not an error');
  assert.match(src, /id=\{listId\}/, 'aria-controls={listId} must point at an element');
});
