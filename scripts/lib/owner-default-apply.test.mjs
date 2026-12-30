import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findOverdueDefaults } = require('./owner-default-apply.js');
const now = new Date('2026-12-30T00:00:00Z');
const base = { identifier: 'BRO-1', updatedAt: '2026-12-22T00:00:00Z', comments: { nodes: [] },
  description: 'DECISION NEEDED: Which check?\nMy recommendation: A\nDefault: A' };

test('advises on old written defaults, without acting', () => {
  assert.deepEqual(findOverdueDefaults([base], now).map((x) => x.identifier), ['BRO-1']);
  assert.equal(findOverdueDefaults([{ ...base, updatedAt: '2026-12-23T00:00:00Z' }], now).length, 1);
  assert.equal(findOverdueDefaults([{ ...base, updatedAt: '2026-12-23T00:00:01Z' }], now).length, 0);
});

test('does not advise on incomplete, answered, or undated records', () => {
  for (const issue of [
    { ...base, comments: undefined }, { ...base, updatedAt: 'invalid' },
    { ...base, description: 'DECISION NEEDED: Which check?\nDefault: A' },
    { ...base, comments: { nodes: [{ body: 'OWNER ANSWER: B' }] } },
    { ...base, description: base.description + '\nDEFAULT-APPLIED: A' },
  ]) assert.deepEqual(findOverdueDefaults([issue], now), []);
});
