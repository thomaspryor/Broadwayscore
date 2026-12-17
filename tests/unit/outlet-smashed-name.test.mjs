// BRO-5823: an outlet name with its spaces or punctuation dropped ("EveningStandard",
// read off a Theatre Record page) must resolve to the registered outlet, not mint an
// unregistered id that the corpus-drift identity audit then flags. Earlier passes on
// this card patched the same class one alias at a time (metrolondon, jewishchronicle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeOutlet, buildSmashedNameIndex } = require('../../scripts/lib/review-normalization.js');
const registry = require('../../data/outlet-registry.json');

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

test('smashed index only maps a form to an outlet whose own names produce it, and drops shared forms', () => {
  const index = buildSmashedNameIndex();
  const owners = new Map();
  for (const [id, data] of Object.entries(registry.outlets)) {
    for (const name of [id, data.displayName, data.name, ...(data.aliases || [])]) {
      const sm = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (sm.length < 6) continue;
      if (!owners.has(sm)) owners.set(sm, new Set());
      owners.get(sm).add(id);
    }
  }
  for (const [sm, canonical] of index) {
    const set = owners.get(sm);
    assert.ok(set, `${sm} has no registry owner`);
    if (set.size > 1) assert.equal(canonical, null, `${sm} is shared by ${[...set]} and must not resolve`);
    else assert.equal(canonical, [...set][0]);
  }
});
