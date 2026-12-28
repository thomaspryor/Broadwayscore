import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { selectRegistryOutlets } = require('../../scripts/lib/gather-registry-outlets');

const registry = { outlets: {
  'off-off-online': { tier: 3 },
  'front-row-center': { tier: 3 },
  'tv-and-city': { tier: 3 },
  stageandcinema: { tier: 3, region: 'us' },
  'exeunt-magazine': { tier: 2 },
  'unrelated-blog': { tier: 3 },
  'london-only': { tier: 2, region: 'london' },
} };
const ids = category => selectRegistryOutlets(registry, category).map(o => o.id);

test('off-broadway includes census outlets without widening to unrelated blogs', () => {
  const selected = ids('off-broadway');
  for (const id of ['off-off-online', 'front-row-center', 'stageandcinema', 'tv-and-city', 'exeunt-magazine']) assert.ok(selected.includes(id), id);
  assert.ok(!selected.includes('unrelated-blog'));
  assert.ok(!selected.includes('london-only'));
});

test('off-broadway census outlets precede a crowded tier 3 within the budget', () => {
  const outlets = {};
  for (let i = 0; i < 100; i++) outlets[`tier2-${i}`] = { tier: 2 };
  for (let i = 0; i < 160; i++) outlets[`aaa-${i}`] = { tier: 3, region: 'us' };
  Object.assign(outlets, registry.outlets);
  const selected = selectRegistryOutlets({ outlets }, 'off-broadway')
    .sort((a, b) => a.tier - b.tier); // Same stable sort as the SERP caller.
  for (const id of ['off-off-online', 'front-row-center', 'stageandcinema', 'tv-and-city']) {
    const index = selected.findIndex(outlet => outlet.id === id);
    assert.ok(index >= 0 && index < 150, id);
  }
});

test('other markets keep their existing selection', () => {
  assert.deepEqual(ids('broadway').sort(), ['exeunt-magazine', 'stageandcinema']);
  assert.deepEqual(ids('west-end'), ['london-only']);
});
