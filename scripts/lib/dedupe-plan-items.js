/**
 * dedupe-plan-items.js (BRO-9457): the planner LLM sometimes lists the same
 * fix twice, so the owner's approval email shows "1. X / 2. X" and it is
 * unclear whether one approval applies the change once or twice.
 *
 * Deliberately conservative (checked against all saved plans in
 * data/pending-fixes): only an ADJACENT, fully identical item is dropped, in
 * steps and in actions alike. Plans repeat identical-looking items on
 * purpose (a script run in batches "1 of 3, 2 of 3", the same step text for
 * different shows), and actions run in order (execute-approved-fix.js), so
 * a non-adjacent repeat or a differing description is never a duplicate, and
 * run-script actions are never dropped at all (not idempotent).
 */
'use strict';

function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

function dropAdjacent(items, keep = () => false) {
  if (!Array.isArray(items)) return items;
  const out = [];
  let prev = null;
  for (const item of items) {
    const key = typeof item === 'string' ? item.trim() : stableKey(item);
    if (key === prev && !keep(item)) continue;
    out.push(item);
    prev = key;
  }
  return out;
}

const dedupeSteps = (steps) => dropAdjacent(steps);
const dedupeActions = (actions) => dropAdjacent(actions, (a) => a && a.type === 'run-script');

function dedupePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  if (Array.isArray(plan.steps)) plan.steps = dedupeSteps(plan.steps);
  if (Array.isArray(plan.actions)) plan.actions = dedupeActions(plan.actions);
  return plan;
}

module.exports = { dedupeSteps, dedupeActions, dedupePlan };
