'use strict';

/**
 * BRO-9171 (owner, 2026-12-14): weekly costs from the owner's private industry
 * sources never appear as a figure, only as a range of about ±5% ("$700K–$770K"
 * for $735K).
 *
 * Such a record stores ONLY the range: weeklyRunningCostRange { low, high }
 * (multiples of $10K) with weeklyRunningCost null. No single figure exists in
 * the data, so nothing downstream (break-even math, gaps, percentages, client
 * payloads, exports, emails, an old build after a rollback) can print or
 * back-compute one. A range-only cost therefore takes no part in break-even
 * comparisons; it is shown, never computed with.
 *
 * costRange() turns a private figure into the stored bounds when a fix plan is
 * written; the figure itself never goes into a public file.
 */

const HALF_WIDTH = 0.05;
const STEP = 10_000;
/** Widest allowed range (high / low): ±5% rounding gives about 1.1; a small cost can be wider. */
const MAX_SPREAD = 1.25;

/** { low, high } rounded to the nearest $10K, or null for no usable value. */
function costRange(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const low = Math.round((value * (1 - HALF_WIDTH)) / STEP) * STEP;
  const high = Math.round((value * (1 + HALF_WIDTH)) / STEP) * STEP;
  return { low, high: Math.max(high, low + STEP) };
}

/** Why a stored weeklyRunningCostRange is unusable, or null when it is fine. */
function costRangeProblem(range) {
  if (!range || typeof range !== 'object') return 'must be { low, high }';
  const { low, high } = range;
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0) return 'low and high must be positive numbers';
  if (low % STEP || high % STEP) return `low and high must be multiples of $${STEP / 1000}K`;
  if (high <= low) return 'high must be above low';
  if (high / low > MAX_SPREAD) return `high is more than ${MAX_SPREAD}x low`;
  return null;
}

/** The record's stored range when it is usable, else null. */
function rangeOf(record) {
  const r = record && record.weeklyRunningCostRange;
  return r && !costRangeProblem(r) ? { low: r.low, high: r.high } : null;
}

const isRangeOnlyCost = (record) => rangeOf(record) != null;

const k = (n) => (n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2).replace(/0$/, '')}M` : `$${Math.round(n / 1000)}K`);

/** "$700K–$770K" (en dash) for a { low, high } range, or null. */
function costRangeText(range) {
  if (!range || costRangeProblem(range)) return null;
  return `${k(range.low)}–${k(range.high)}`;
}

const PRIVATE_SOURCE_RE = /\bindustry source\b/i;
/**
 * BRO-9171 (Dec 18): a record that still holds a single figure from a private industry source (the
 * data fix needs a private-safe plan action, BRO-9565) is read as range-only everywhere it is loaded:
 * the figure becomes its ±5% range and the source loses the quote that repeats it. Any other record
 * comes back unchanged (same object).
 */
function asRangeOnlyIfPrivate(record) {
  if (!record || typeof record !== 'object' || !Number.isFinite(record.weeklyRunningCost)) return record;
  if (!PRIVATE_SOURCE_RE.test(String(record.weeklyRunningCostSource || ''))) return record;
  // modelCostBasis repeats the figure and modelBreakeven is the figure plus royalties and rent, so
  // both go too (ship-check, Dec 18); the email already prints no break-even for these shows.
  return { ...record, weeklyRunningCost: null, weeklyRunningCostRange: rangeOf(record) || costRange(record.weeklyRunningCost), weeklyRunningCostSource: 'Industry source: weekly operating budget', modelCostBasis: null, modelBreakeven: null };
}

module.exports = { HALF_WIDTH, STEP, MAX_SPREAD, PRIVATE_SOURCE_RE, costRange, costRangeProblem, rangeOf, isRangeOnlyCost, costRangeText, asRangeOnlyIfPrivate };
