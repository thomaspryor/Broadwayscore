'use strict';

/**
 * BRO-9171 (owner, 2026-12-14): weekly costs from the owner's private industry
 * sources never appear as a figure, only as a range of about ±5% ("$700K–$770K"
 * for $735K). A commercial.json record opts in with weeklyRunningCostRangeOnly:
 * true; every public surface (show page, /biz table, CSV/JSON export, monthly
 * email) prints costRangeText() and never the stored number.
 */

const HALF_WIDTH = 0.05;
const STEP = 10_000;

function isRangeOnlyCost(record) {
  return !!record && record.weeklyRunningCostRangeOnly === true && Number.isFinite(record.weeklyRunningCost) && record.weeklyRunningCost > 0;
}

/** { low, high } rounded to the nearest $10K, or null for no usable value. */
function costRange(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const low = Math.round((value * (1 - HALF_WIDTH)) / STEP) * STEP;
  const high = Math.round((value * (1 + HALF_WIDTH)) / STEP) * STEP;
  return { low, high: Math.max(high, low + STEP) };
}

const k = (n) => (n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2).replace(/0$/, '')}M` : `$${Math.round(n / 1000)}K`);

/** "$700K–$770K" (en dash), or null. */
function costRangeText(value) {
  const r = costRange(value);
  return r ? `${k(r.low)}–${k(r.high)}` : null;
}

module.exports = { HALF_WIDTH, isRangeOnlyCost, costRange, costRangeText };
