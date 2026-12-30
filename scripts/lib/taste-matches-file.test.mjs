// BRO-10298: the matches file the daily job writes keeps to the rules in taste-matches.js.
// LIVE-DATA-LANE: reads data/taste-matches.json, which the daily taste-matches job commits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import taste from './taste-matches.js';

const { cleanWhy, titleKey } = taste;

test('the committed file follows the rules', () => {
  const { shows } = JSON.parse(readFileSync(new URL('../../data/taste-matches.json', import.meta.url), 'utf8'));
  assert.ok(Object.keys(shows).length > 100);
  for (const [id, { t, m }] of Object.entries(shows)) for (const x of m) {
    assert.equal(cleanWhy(x.why), x.why, `${id}: ${x.why}`);
    assert.ok(x.s === 2 || x.s === 3);
    assert.notEqual(titleKey(x.t), titleKey(t), `${id} is matched with itself`);
  }
});
