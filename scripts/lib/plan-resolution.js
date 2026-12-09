'use strict';
// BRO-9047: a card can hold two fix plans (data/pending-fixes/bro-7842.json and bro-7842-b.json).
// Dispatching plan b with issue_number=bro-7842 loaded the wrong file and refused with a bare
// "Plan ID mismatch". When the plan_id does not match <issue>.json, look at the sibling plans of the
// same card for the one that holds it, so the refusal can name the issue_number to dispatch.
const fs = require('fs');
const path = require('path');

// "bro-7842-b" and "bro-7842" are the same card; "504-systematic" and "504" likewise.
function planFamily(issue) {
  return String(issue).toLowerCase().replace(/-[a-z0-9]{1,12}$/i, (m, off, s) => (/^[a-z]+-\d+$/.test(s.slice(0, off)) || /^\d+$/.test(s.slice(0, off)) ? '' : m));
}

/**
 * -> the issue_number (file basename) of a sibling plan whose planId equals `planId`, or null.
 * Never returns `issue` itself.
 */
function findPlanIssueById(dir, issue, planId) {
  if (!planId || !fs.existsSync(dir)) return null;
  const family = planFamily(issue);
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    if (id.toLowerCase() === String(issue).toLowerCase()) continue;
    if (planFamily(id) !== family) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (p && p.planId === planId) return id;
    } catch { /* unreadable sibling: skip */ }
  }
  return null;
}

/** The refusal text for a plan_id that does not match the loaded plan (planData null: <issue>.json does not exist). */
function planMismatchMessage({ expectedPlanId, planData, issue, dir }) {
  const sibling = findPlanIssueById(dir, issue, expectedPlanId);
  if (sibling) {
    return `Plan ID mismatch: link carries ${expectedPlanId}, which belongs to data/pending-fixes/${sibling}.json, not ${issue}.json. ` +
      `Re-dispatch with issue_number=${sibling} (same plan_id and mode). Refusing to execute.`;
  }
  return `Plan ID mismatch: link carries ${expectedPlanId || '(none)'}, ` +
    `current plan is ${(planData && planData.planId) || '(unversioned)'} — the plan was ` +
    `regenerated after this link was issued. Refusing to execute.`;
}

module.exports = { findPlanIssueById, planMismatchMessage, planFamily };
