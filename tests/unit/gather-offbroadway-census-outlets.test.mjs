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

// Selecting the outlet was not enough: the date-filtered search missed reviews
// Google cannot date (Exeunt, Stage and Cinema, Off-Off-Online).
const { shouldRetryUndated } = require('../../scripts/lib/serp-undated-retry');
const base = { category: 'off-broadway', closingDate: '2026-05-10', startDate: '2026-04-24', hasDateRange: true, now: Date.parse('2026-12-29') };

test('date-blind census outlets get one undated retry on off-broadway shows', () => {
  for (const outletId of ['exeunt-magazine', 'stageandcinema', 'off-off-online']) {
    assert.equal(shouldRetryUndated({ ...base, outletId }), true, outletId);
    assert.equal(shouldRetryUndated({ ...base, outletId, category: 'broadway' }), false);
    assert.equal(shouldRetryUndated({ ...base, outletId, hasDateRange: false }), false);
  }
  assert.equal(shouldRetryUndated({ ...base, outletId: 'nytimes' }), false);
});

test('shows closed over three years ago still retry every outlet', () => {
  assert.equal(shouldRetryUndated({ ...base, outletId: 'nytimes', category: 'broadway', closingDate: '2020-01-01' }), true);
});

test('the off-broadway retry stays off where another production could slip in', () => {
  const b = { ...base, outletId: 'exeunt-magazine' };
  assert.equal(shouldRetryUndated({ ...b, callerDateRange: true }), false);
  assert.equal(shouldRetryUndated({ ...b, hasSameTitleShow: true }), false);
  assert.equal(shouldRetryUndated({ ...b, startDate: '2027-03-01', closingDate: null }), false);
  assert.equal(shouldRetryUndated({ ...b, startDate: null }), false);
  assert.equal(shouldRetryUndated({ ...b, hasPriorRuns: true }), false);
  assert.equal(shouldRetryUndated({ ...b, env: { SERP_UNDATED_RETRY_DISABLED: '1' } }), false);
});

test('url discovery uses the retry rule', () => {
  const src = require('node:fs').readFileSync(require.resolve('../../scripts/lib/url-discovery'), 'utf8');
  const call = src.slice(src.indexOf('if (shouldRetryUndated({')).split('})) {')[0];
  for (const arg of ['callerDateRange: !!options.dateRange', 'hasSameTitleShow: hasSameTitleShow(review.showId)', 'hasPriorRuns:', 'startDate:']) {
    assert.ok(call.includes(arg), arg);
  }
});

test('an off-domain Fallback 2 answer does not stop the undated retry for a date-blind outlet', () => {
  const src = require('node:fs').readFileSync(require.resolve('../../scripts/lib/url-discovery'), 'utf8');
  const drop = src.indexOf('if (DATE_FILTER_BLIND_OUTLETS.includes(outletId)) results = _dropOffDomainOnly(query, results);');
  assert.ok(drop > src.indexOf('Fallback search (no site:)') && drop < src.indexOf('if (shouldRetryUndated({'));
});
