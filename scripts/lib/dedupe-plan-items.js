/**
 * dedupe-plan-items.js (BRO-9457): the planner LLM sometimes lists the same
 * fix twice (identical steps or identical actions), so the owner's approval
 * email shows "1. X / 2. X" and it is unclear whether one approval applies the
 * change once or twice. Collapse exact duplicates before the plan is saved or
 * emailed. Order is kept; the first occurrence wins.
 */
'use strict';

function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

function normalize(item) {
  if (typeof item === 'string') return item.replace(/\s+/g, ' ').trim().toLowerCase();
  return stableKey(item);
}

function dedupeItems(items) {
  if (!Array.isArray(items)) return items;
  const seen = new Set();
  return items.filter((item) => {
    const key = normalize(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  if (Array.isArray(plan.steps)) plan.steps = dedupeItems(plan.steps);
  if (Array.isArray(plan.actions)) plan.actions = dedupeItems(plan.actions);
  return plan;
}

module.exports = { dedupeItems, dedupePlan };
