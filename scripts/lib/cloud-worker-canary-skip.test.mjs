import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { headlessUnfitReason, skipReason } = require('./cloud-worker-pick.js');
const { canaryCardTitle } = require('./autofix-canary.js');

// BRO-10017: built from the filer's own title so a rename there fails here.
test('the Mac dispatch canary card is never fit for a cloud worker', () => {
  const card = { title: canaryCardTitle('2026-12-26'), description: 'VERIFY: node scripts/check-canary-marker.js --date=2026-12-26' };
  assert.equal(headlessUnfitReason(card, { appRepo: true }), 'dispatch-probe');
  const issue = { ...card, identifier: 'BRO-1', priority: 2, state: { name: 'Todo', type: 'unstarted' }, comments: { nodes: [] }, labels: { nodes: [] }, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z' };
  assert.equal(skipReason(issue, Date.parse('2026-12-27T00:00:00Z')), 'dispatch-probe');
});

test('a card that only mentions a canary is not caught', () => {
  const reason = headlessUnfitReason({ title: 'Fix the canary health row wording', description: 'VERIFY: node --test scripts/lib/x.test.mjs' });
  assert.notEqual(reason, 'dispatch-probe');
});
