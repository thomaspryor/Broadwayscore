// LIVE-DATA-LANE: asserts on the disposition ledger that the weekly catalog-gap job reads, so it runs against live data in check-corpus-drift.yml
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the false Can See lead has a documented disposition', () => {
  const { titles } = JSON.parse(readFileSync(new URL('../../data/audit/catalog-gap-dispositions.json', import.meta.url), 'utf8'));
  assert.equal(titles['can see'].decision, 'not-a-show');
  assert.match(titles['can see'].reason, /headline/i);
});
