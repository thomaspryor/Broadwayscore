// LIVE-DATA-LANE: resolves real outlet names against the live outlet registry (BRO-5823), so it runs in check-corpus-drift.yml
// BRO-5823: an outlet name with its spaces or punctuation dropped ("EveningStandard",
// read off a Theatre Record page) must resolve to the registered outlet, not mint an
// unregistered id that the corpus-drift identity audit then flags. Earlier passes on
// this card patched the same class one alias at a time (metrolondon, jewishchronicle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeOutlet, smashedNameIndexFromRegistry } = require('../../scripts/lib/review-normalization.js');

for (const [input, canonical] of [
  ['eveningstandard', 'standard'],
  ['EveningStandard', 'standard'],
  ['Evening-Standard!', 'standard'],
  ['houstonpress', 'houston-press'],
  ['weekendnotes', 'weekend-notes'],
]) {
  test(`smashed outlet name ${JSON.stringify(input)} resolves to ${canonical}`, () => {
    assert.equal(normalizeOutlet(input), canonical);
  });
}

test('an unknown smashed name still falls back to its own slug', () => {
  assert.equal(normalizeOutlet('zzqqunregisteredtheatreblog'), 'zzqqunregisteredtheatreblog');
});

test('a name with non-ASCII letters is never matched by its smashed form', () => {
  assert.notEqual(normalizeOutlet('HoustónPress'), 'houston-press');
});

test('index: a form two outlets share resolves to neither; _aliasIndex names count; short forms skipped', () => {
  const index = smashedNameIndexFromRegistry({
    outlets: {
      'stage-light': { displayName: 'Stage Light', aliases: ['stage light'] },
      stagelightmag: { displayName: 'StageLight Mag', aliases: ['stage-light'] },
      'river-review': { displayName: 'River Review', aliases: [] },
      'ab-cd': { displayName: 'AB CD', aliases: [] },
    },
    _aliasIndex: { _note: 'x', 'the river reviewer': 'river-review' },
  });
  assert.equal(index.get('stagelight'), null);
  assert.equal(index.get('stagelightmag'), 'stagelightmag');
  assert.equal(index.get('riverreview'), 'river-review');
  assert.equal(index.get('theriverreviewer'), 'river-review');
  assert.equal(index.has('abcd'), false);
});
