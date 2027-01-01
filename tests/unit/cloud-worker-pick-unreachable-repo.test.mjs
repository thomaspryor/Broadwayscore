// BRO-10326: the picker must not offer a card whose work is in a repo the routine cannot reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { workInUnreachableRepo, skipReason, historySkipReason } = require('../../scripts/lib/cloud-worker-pick.js');

const now = Date.parse('2027-01-01T12:00:00Z');
const card = (description, extra = {}) => ({
  identifier: 'BRO-1', title: 'Fix four instruction files', priority: 3,
  state: { type: 'unstarted', name: 'Todo' }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  description: `${description}\n\nVERIFY: node --test tests/unit/x.test.mjs`, ...extra,
});

test('BRO-9794 shapes are skipped with a named reason', () => {
  for (const text of [
    'That repo ships by PR. Attach thomaspryor/tech-scorecard first.',
    'The work and the test are in the thomaspryor/tech-scorecard repo.',
  ]) {
    assert.equal(skipReason(card(text), now, { tier: 'p2' }), 'other-repo', text);
    assert.equal(historySkipReason(card('Plain card.'), [{ body: text, createdAt: '2026-12-26T00:00:00Z' }], now), 'other-repo', text);
  }
});

test('attached repos, and cards that only talk about another repo, are still picked', () => {
  for (const text of [
    'The work is in the thomaspryor/Broadwayscore repo.',
    'The work is in thomaspryor/broadway-scorecard-data.',
    'Attach thomaspryor/BroadwayScorecard-app first.',
    'The picker took it although its pause report says the work is in thomaspryor/tech-scorecard.',
    'The daily copy to thomaspryor/tech-scorecard drops a note.',
  ]) {
    assert.equal(workInUnreachableRepo([text]), false, text);
    assert.equal(skipReason(card(text), now, { tier: 'p2' }), null, text);
  }
});
