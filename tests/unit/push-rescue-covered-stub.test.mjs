import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { coveredBySibling, replayPlan, SIBLING_WHY } = require('../../scripts/lib/push-rescue.js');

const url = 'https://example.com/reviews/a-show';
const stub = { showId: 's', outletId: 'o', criticName: 'Unknown', url, contentTier: 'stub', originalScore: '4/5', source: 'x', ingestOrigin: 'a', ingestOriginBy: 'b' };
const full = { ...stub, criticName: 'Jane Critic', fullText: 'words '.repeat(300), contentTier: 'complete', assignedScore: 74, source: 'y', ingestOrigin: 'c', ingestOriginBy: 'd' };
const j = JSON.stringify;
// The gate's liveness check reads shows.json; stand in for it.
const isLive = (d) => !d.duplicateOf && !d.wrongShow && !d.wrongProduction;
const covered = (raw, mains) => coveredBySibling(raw, mains.map((m) => ({ name: 's/o--jane-critic.json', raw: m })), 's', { isLive });

test('a textless placeholder stub main holds under the byline is covered (BRO-10131)', () => {
  assert.equal(covered(j(stub), [j(full)]), true);
});

test('anything the stub holds that main lacks keeps it', () => {
  assert.equal(covered(j({ ...stub, dtliExcerpt: 'only here' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, originalScore: '2/5' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, url: `${url}-2` }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, fullText: 'some text' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, criticName: 'Other Person' }), [j(full)]), false);
  assert.equal(covered(j(stub), [j({ ...full, fullText: '' })]), false);
  assert.equal(covered(j(stub), [j({ ...full, wrongShow: true })]), false);
});

test('same article matches across http/https and www, as the gate matches it', () => {
  assert.equal(covered(j({ ...stub, url: 'http://www.example.com/reviews/a-show' }), [j(full)]), true);
});

test('a sibling the gate would not count as an owner covers nothing', () => {
  assert.equal(covered(j(stub), [j({ ...full, criticName: 'Unknown' })]), false);
  assert.equal(covered(j(stub), [j({ ...full, duplicateOf: 'x.json' })]), false);
  assert.equal(covered(j({ ...stub, wrongProduction: true }), [j({ ...full, wrongProduction: true })]), false);
});

test('a URL the gate would not treat as one article covers nothing', () => {
  const bad = 'https://example.com/undefined';
  assert.equal(covered(j({ ...stub, url: bad }), [j({ ...full, url: bad })]), false);
});

test('replayPlan skips a covered stub instead of restoring it', () => {
  const plan = replayPlan({ adds: ['s/o--unknown.json'], mainBlob: new Map(), touchedOnMain: new Set(), rescueBlob: new Map(), covered: () => true });
  assert.deepEqual(plan.restore, []);
  assert.equal(plan.skipped[0].why, SIBLING_WHY);
  assert.equal(plan.keepForHuman, false);
});
