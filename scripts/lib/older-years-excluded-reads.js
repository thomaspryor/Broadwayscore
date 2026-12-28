'use strict';
/**
 * Decision ledger check for the older-years audit (BRO-7660). Pure: no fs.
 *
 * scripts/lib/fixtures/older-years-excluded-reads.json freezes every review file the
 * show-review-gap audit listed as an automated wrongProduction / wrongShow / nonReview
 * exclusion on a show that opened before 2024, with the decision reached after reading it.
 * A decision made by a data plan must agree with the LAST bro-7660 plan action on that file.
 * A row that needed no edit must say which of three situations it is in, and why.
 */
const FLAG_FIELDS = ['wrongProduction', 'wrongShow', 'isNonReview', 'nonReviewFlag', 'showNotMentioned'];
// Human clear markers and the flags they switch off, even when the plan leaves the flag itself alone.
const CLEAR_MARKERS = {
  wrongProductionManualClear: ['wrongProduction'],
  wrongShowManualClear: ['wrongShow'],
  nonReviewManualClear: ['isNonReview', 'nonReviewFlag'],
  wrongArticleManualClear: ['wrongArticle'],
};
const NO_EDIT = {
  'already-counted': 'cleared', // the exclusion was gone when the text was read
  'copy-of-another-row': 'confirmed', // excluded as a duplicate of a file that is decided on its own
  'no-stored-text': 'undecidable', // nothing to read in the repo or on the live page
};
const PLAN_STATUSES = new Set(['pending', 'approved', 'executing', 'applied']);

/** Final decision per review file over all plans, oldest first: { file: { decision, plan } }. */
function decisionsFromPlans(plans) {
  const flags = new Map();
  const live = plans.filter((p) => PLAN_STATUSES.has(p.status))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  for (const p of live) {
    for (const a of (p.plan && p.plan.actions) || []) {
      if (a.type !== 'review-field-edit') continue;
      const isFlag = FLAG_FIELDS.includes(a.field) && typeof a.newValue === 'boolean';
      const isMarker = a.newValue === true && Object.hasOwn(CLEAR_MARKERS, a.field);
      if (!isFlag && !isMarker) continue;
      const rec = flags.get(a.file) || { values: {}, plan: null };
      for (const flag of isFlag ? [a.field] : CLEAR_MARKERS[a.field]) rec.values[flag] = isFlag && a.newValue;
      rec.plan = p.issueNumber;
      flags.set(a.file, rec);
    }
  }
  return Object.fromEntries([...flags].map(([file, r]) => [file, {
    decision: Object.values(r.values).includes(true) ? 'confirmed' : 'cleared', plan: r.plan,
  }]));
}

/** Problems with the ledger; [] when every row is decided with a reason. */
function undecidedRows(rows, plans) {
  const byFile = decisionsFromPlans(plans);
  const problems = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.file)) problems.push(`${r.file}: listed twice`);
    seen.add(r.file);
    if (typeof r.reason !== 'string' || r.reason.trim().length < 15) problems.push(`${r.file}: no reason`);
    const planned = byFile[r.file];
    if (r.noEdit) {
      if (NO_EDIT[r.noEdit] !== r.decision) problems.push(`${r.file}: ${r.noEdit} cannot be "${r.decision}"`);
      if (planned) problems.push(`${r.file}: marked no-edit but ${planned.plan} edits it`);
    } else if (!planned) problems.push(`${r.file}: no landed plan decides it`);
    else if (planned.decision !== r.decision || planned.plan !== r.plan) {
      problems.push(`${r.file}: ledger says ${r.decision} by ${r.plan}, plans say ${planned.decision} by ${planned.plan}`);
    }
  }
  return problems;
}

module.exports = { decisionsFromPlans, undecidedRows };
