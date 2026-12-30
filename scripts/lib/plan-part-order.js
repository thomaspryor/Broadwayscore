'use strict';
/**
 * BRO-10225: a long plan is split into <id>, <id>-b, <id>-c, and execute-approved-fix.yml runs each in its own
 * concurrency group. A part that checks out review-texts before the part ahead of it has pushed can move a stale copy
 * of a file over that part's edits, with both runs green. Parts after the first carry `afterPlan`; the executor
 * refuses one whose predecessor has not finished.
 */
const fs = require('fs');
const path = require('path');
const { alreadyAppliedResult } = require('./plan-status');

const FINISHED = new Set(['applied', 'partial', 'rejected', 'superseded']);
const PLAN_ID_RE = /^[a-z0-9][a-z0-9-]*$/i;

/** -> null when `planData` may run now, else why not. `plansDir` holds the predecessor's <id>.json. */
function partOrderProblem(planData, plansDir) {
  const after = planData && planData.afterPlan;
  if (!after) return null;
  if (!PLAN_ID_RE.test(String(after))) return `afterPlan "${after}" is not a plan id`;
  let prev;
  try {
    prev = JSON.parse(fs.readFileSync(path.join(plansDir, `${after}.json`), 'utf8'));
  } catch (e) {
    return `this part runs after ${after}, whose plan file cannot be read (${e.code || e.message})`;
  }
  if (!FINISHED.has(prev.status)) return `this part runs after ${after}, which is "${prev.status}". Apply ${after} first (with --wait), then dispatch this part again. A validation-failed one cannot be re-run as it is: fix it, set it back to "pending" and land that. If that attempt is abandoned, mark this part "superseded".`;
  if (alreadyAppliedResult(after, prev) === 'applied-elsewhere') return `this part runs after ${after}, which was only run locally (executedIn: local). Reset it to "pending", apply it in CI, then dispatch this part again.`;
  return null;
}

module.exports = { partOrderProblem };
