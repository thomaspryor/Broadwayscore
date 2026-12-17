/**
 * dedupe-plan-items.js (BRO-9457): the planner LLM sometimes lists the same
 * fix twice, so the owner's approval email shows "1. X / 2. X" and it is
 * unclear whether one approval applies the change once or twice.
 *
 * Steps are display text: an exact repeat (ends trimmed) is dropped, first
 * wins. Actions are executed in order (execute-approved-fix.js), so only an
 * ADJACENT repeat is dropped (rebuild, edit, rebuild keeps both rebuilds), and
 * the free-text `description` is ignored when comparing, because the planner
 * words the same edit differently.
 */
'use strict';

function stableKey(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

function actionKey(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return stableKey(action);
  const { description, ...rest } = action; // eslint-disable-line no-unused-vars
  return stableKey(rest);
}

function dedupeSteps(steps) {
  if (!Array.isArray(steps)) return steps;
  const seen = new Set();
  return steps.filter((s) => {
    const key = typeof s === 'string' ? s.trim() : stableKey(s);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupeActions(actions) {
  if (!Array.isArray(actions)) return actions;
  const out = [];
  let prev = null;
  for (const a of actions) {
    const key = actionKey(a);
    if (key === prev) continue;
    out.push(a);
    prev = key;
  }
  return out;
}

function dedupePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  if (Array.isArray(plan.steps)) plan.steps = dedupeSteps(plan.steps);
  if (Array.isArray(plan.actions)) plan.actions = dedupeActions(plan.actions);
  return plan;
}

module.exports = { dedupeSteps, dedupeActions, dedupePlan };
