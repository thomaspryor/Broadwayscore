/**
 * AdSense test roster (BRO-9485). Imports the real functions (CLAUDE.md §15).
 * Key cases: returning readers who never re-reported after launch, and stale
 * cached exposures, must land in the arm PostHog actually assigned.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  assignArm, assignedVariant, summarizeArms, sampleRatioP, clusteredRate, rateRatio,
  variantConfigProblems, NO_AD_COUNTRIES,
} = require('../../scripts/lib/ads-test-roster.js');

// Synthetic ids; expected variants are what PostHog's /flags endpoint served
// for them on 2026-12-17 (the local hash also matched 1,533 of 1,538 real
// post-launch exposures; the 5 misses were stale-cache reports).
const SERVED = [
  ['synth-ads-test-1', 'ads'],
  ['synth-ads-test-2', 'no-ads'],
  ['synth-ads-test-3', 'no-ads'],
  ['synth-ads-test-4', 'ads'],
  ['synth-ads-test-5', 'ads'],
  ['synth-ads-test-6', 'no-ads'],
];
const ADS_ID = 'synth-ads-test-1';
const NOADS_ID = 'synth-ads-test-2';

test('local hash matches the variant PostHog served', () => {
  for (const [id, v] of SERVED) assert.equal(assignedVariant(id), v, id);
});

test('flag hash is uniform enough for a 50/50 split', () => {
  let ads = 0;
  for (let i = 0; i < 20000; i++) if (assignedVariant(`id-${i}`) === 'ads') ads++;
  assert.ok(ads > 9700 && ads < 10300, String(ads));
});

test('returning no-ads reader without a new exposure still counts, in their hashed arm', () => {
  assert.deepEqual(assignArm({ everExposed: true, eligibleIds: [NOADS_ID], postExposures: [] }), { arm: 'no-ads', reason: 'returning-no-new-exposure' });
});

test('a stale cached exposure does not move a reader out of their assigned arm', () => {
  assert.deepEqual(assignArm({ everExposed: true, eligibleIds: [ADS_ID], postExposures: ['no-ads', 'ads'] }), { arm: 'ads', reason: 'stale-exposure' });
});

test('never-exposed, no eligible pageview since launch, or ids in both arms are excluded', () => {
  assert.equal(assignArm({ everExposed: false, eligibleIds: [ADS_ID] }).reason, 'never-eligible');
  assert.equal(assignArm({ everExposed: true, eligibleIds: [] }).reason, 'no-eligible-pageview');
  assert.equal(assignArm({ everExposed: true, eligibleIds: [ADS_ID, NOADS_ID] }).reason, 'ids-in-both-arms');
  assert.equal(assignArm({ everExposed: true, eligibleIds: [ADS_ID, 'synth-ads-test-4'] }).arm, 'ads');
});

test('summarizeArms counts returning readers and totals', () => {
  const { arms, excluded } = summarizeArms([
    { everExposed: true, eligibleIds: [ADS_ID], postExposures: ['ads'], showPageviews: 3, ticketClicks: 1, activeDays: 2, adFills: 2 },
    { everExposed: true, eligibleIds: [NOADS_ID], postExposures: [], showPageviews: 5, activeDays: 3 },
    { everExposed: true, eligibleIds: [], showPageviews: 9 },
  ]);
  assert.equal(arms.ads.people, 1);
  assert.equal(arms.ads.viaExposure, 1);
  assert.equal(arms['no-ads'].viaReturning, 1);
  assert.equal(arms['no-ads'].showPageviews, 5);
  assert.equal(arms.ads.returnedPeople, 1);
  assert.deepEqual(arms.ads.perPerson, [[1, 3]]);
  assert.deepEqual(excluded, { 'no-eligible-pageview': 1 });
});

test('sample ratio check', () => {
  assert.ok(sampleRatioP(500, 500) > 0.99);
  assert.ok(Math.abs(sampleRatioP(826, 742) - 0.034) < 0.003);
  assert.ok(sampleRatioP(1000, 800) < 0.001);
});

test('person-clustered interval is wider when clicks bunch up in one person', () => {
  const spread = Array.from({ length: 100 }, (_, i) => [i < 10 ? 1 : 0, 2]);
  const bunched = Array.from({ length: 100 }, (_, i) => [i === 0 ? 10 : 0, 2]);
  const s = clusteredRate(spread);
  const k = clusteredRate(bunched);
  assert.equal(s.rate, k.rate);
  assert.ok(k.variance > 5 * s.variance);
  const rr = rateRatio(s, s);
  assert.ok(Math.abs(rr.ratio - 1) < 1e-9 && rr.low < 1 && rr.high > 1);
  assert.equal(rateRatio(null, s), null);
});

test('readout refuses a flag whose variants changed', () => {
  assert.deepEqual(variantConfigProblems([{ key: 'ads', rollout_percentage: 50 }, { key: 'no-ads', rollout_percentage: 50 }]), []);
  assert.equal(variantConfigProblems([{ key: 'ads', rollout_percentage: 0 }, { key: 'no-ads', rollout_percentage: 100 }]).length, 1);
});

test('no-ad country list matches src/lib/ads.ts', () => {
  const src = fs.readFileSync(new URL('../../src/lib/ads.ts', import.meta.url), 'utf8');
  const block = src.match(/NO_AD_COUNTRIES[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/)[1];
  const fromTs = [...block.matchAll(/'([A-Z]{2})'/g)].map((m) => m[1]);
  assert.deepEqual([...NO_AD_COUNTRIES].sort(), fromTs.sort());
});
