// BRO-5123: the sourcedStarDeals switch (merge --opt=sourcedStarDeals=true).
// Star deals come only from sourced grossParticipation entries; the unsourced
// KNOWN_STAR_DEALS list no longer prices a show, and its three shows are held.
// require()s the real model, helpers and run-field lists (§15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { calculateRecoupment, calculateLifetimeRecoupment, KNOWN_STAR_DEALS } = require('../../scripts/lib/recoupment-model');
const { weeklyParticipationCost, sourcedGrossParticipation } = require('../../scripts/lib/gross-participation');
const { clearStaleModelFields } = require('../../scripts/lib/model-run-fields');

const WEEK = 7 * 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const now = new Date();
const first = new Date(now.getTime() - 60 * WEEK);
const weekly = {};
for (let i = 0; i < 59; i++) weekly[iso(new Date(first.getTime() + (i + 0.5) * WEEK))] = { gross: 1_400_000, performances: 8 };
const deal = { who: 'Star', pct: 10, basis: 'gross', weeklyGuarantee: 150_000, asOf: '2025-01-01', sourceType: 'trade', sourceUrl: 'https://example.com/deal' };

test('the three unsourced star-deal shows are held, not priced, under the switch', () => {
  assert.deepEqual(Object.keys(KNOWN_STAR_DEALS).sort(), ['gypsy-2024', 'hells-kitchen', 'the-music-man-2022']);
  for (const slug of Object.keys(KNOWN_STAR_DEALS)) {
    const show = { slug, title: slug, type: 'musical', previewsStartDate: iso(first), openingDate: iso(new Date(first.getTime() + 4 * WEEK)) };
    const comm = { capitalization: 20_000_000, weeklyRunningCost: 800_000 };
    const r = calculateRecoupment(show, comm, null, weekly, { sourcedStarDeals: true });
    assert.equal(r.starDealUnknown, true, slug);
    assert.ok(!r.warnings.some((w) => /^Star deal: \+\$/.test(w)), `${slug} still priced from the unsourced list`);
    assert.equal(calculateLifetimeRecoupment(show, comm, { gross: 60_000_000 }, { sourcedStarDeals: true }).starDealUnknown, true, slug);
  }
});

test('double counting: an entry must say whether the running cost already pays the star', () => {
  assert.match(sourcedGrossParticipation({ grossParticipation: [deal] }).ignored[0].reason, /inRunningCost/);
  const outside = { ...deal, inRunningCost: false };
  const inside = { ...deal, inRunningCost: true };
  // 10% of $1.4M = $140K < $150K guarantee: the whole guarantee is extra only when the cost excludes the star.
  assert.equal(weeklyParticipationCost([outside], 1_400_000), 150_000);
  assert.equal(weeklyParticipationCost([inside], 1_400_000), 0);
  // 10% of $2M = $200K: only the $50K above the guarantee is new when the cost includes it.
  assert.equal(weeklyParticipationCost([outside], 2_000_000), 200_000);
  assert.equal(weeklyParticipationCost([inside], 2_000_000), 50_000);
});

test('the merge run wires the switch and writes and clears modelStarDealUnknown', () => {
  const src = readFileSync(new URL('../../scripts/merge-model-recoupment.js', import.meta.url), 'utf8');
  assert.match(src, /SOURCED_STAR_DEALS \? \{ sourcedStarDeals: true \}/);
  assert.match(src, /--opt=sourcedStarDeals=true/);
  assert.match(src, /comm\.modelStarDealUnknown = true/);
  const comm = { modelRecoupmentPct: [1, 2, 3], modelStarDealUnknown: true };
  clearStaleModelFields(comm);
  assert.equal('modelStarDealUnknown' in comm, false);
});
