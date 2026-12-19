/**
 * dedupe-plan-items.js (BRO-9457): the planner LLM sometimes lists the same
 * fix twice, so the owner's approval email shows "1. X / 2. X" and it is
 * unclear whether one approval applies the change once or twice.
 *
 * Deliberately conservative (checked against all saved plans in
 * data/pending-fixes): only an ADJACENT, fully identical item is dropped, in
 * steps and in actions alike (actions compare without their free-text description). Plans repeat identical-looking items on
 * purpose (a script run in batches "1 of 3, 2 of 3", the same step text for
 * different shows), and actions run in order (execute-approved-fix.js), so
 * a non-adjacent repeat is never a duplicate, and
 * run-script actions are never dropped at all (not idempotent).
 */
'use strict';

function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

function actionKey(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return stableKey(a);
  const { description, ...rest } = a; // eslint-disable-line no-unused-vars
  return stableKey(rest); // the planner words one edit two ways; the second would then fail its old-value check
}

function dropAdjacent(items, keyOf, keep = () => false) {
  if (!Array.isArray(items)) return items;
  const out = [];
  let prev = null;
  for (const item of items) {
    const key = keyOf(item);
    if (key === prev && !keep(item)) continue;
    out.push(item);
    prev = key;
  }
  return out;
}

const dedupeSteps = (steps) => dropAdjacent(steps, (s) => (typeof s === 'string' ? s.trim() : stableKey(s)));
const dedupeActions = (actions) => dropAdjacent(actions, actionKey, (a) => a && a.type === 'run-script');

function dedupePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  // Steps are the email's prose for the actions. With run-script batches kept, collapsing
  // their identical step text would show fewer runs than will execute, so leave steps alone.
  const hasRuns = Array.isArray(plan.actions) && plan.actions.some((a) => a && a.type === 'run-script');
  if (Array.isArray(plan.steps) && !hasRuns) plan.steps = dedupeSteps(plan.steps);
  if (Array.isArray(plan.actions)) plan.actions = dedupeActions(plan.actions);
  return plan;
}

module.exports = { dedupeSteps, dedupeActions, dedupePlan };
