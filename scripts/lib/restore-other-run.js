'use strict';
/**
 * restore-other-run (BRO-10536): putting a hidden review back must not put back another run's date or quote.
 *
 * An Enemy of the People 2012 was restored on the strength of its article, still carrying "March 18th, 2024" (the
 * 2024 revival's opening) and the same critic's 2024 Show Score quote. Both had come from the revival, and once the
 * wrong-run flag was gone they were on the page, and the zero-tolerance contamination gate turned red. The verdict
 * was right; the two fields were not. So the restore is refused until earlier actions have cleared them. A correction
 * later in the plan does not count: if it then failed its own check, the review would already be live.
 *
 * Dates are judged by the class-A veto the gate itself uses, plus one step it leaves out: a date inside a same-titled
 * run but outside every run this show declares, however long after that run's opening. Anything unknown (no opening
 * date, a run without a closing date, a tour) is not evidence and lets the restore through.
 */
const { makeClassAVeto, classAApplies, normalizeShowTitle, isClassAExempt } = require('./cross-market-contamination');
const { dateCouldBelongToShow } = require('./rejected-show-score-excerpt');
const { declaredRunsForPrompt } = require('./declared-runs');
const { isUkTourVenue } = require('./market-label');
const { parseDate } = require('./date-utils');

/** The edits that put a file hidden as another run or another show back on the page: the flag emptied, or its marker set. */
const FLAGS = new Set(['wrongProduction', 'wrongShow']);
const CLEAR_MARKERS = new Set(['wrongProductionManualClear', 'wrongShowManualClear']);
const isRestoreEdit = (a) => !!a && ((FLAGS.has(a.field) && !a.newValue) || (CLEAR_MARKERS.has(a.field) && !!a.newValue));

const DAY = 86400000;
const ms = (v) => { const d = parseDate(v); return d ? d.getTime() : NaN; };

/** Same-titled productions, this one included (the audit's own title relation). */
function titleGroup(show, shows) {
  const title = normalizeShowTitle(show && show.title);
  return title ? (shows || []).filter((s) => s && s.id && normalizeShowTitle(s.title) === title) : [];
}

/**
 * The date is inside this run, and that means something. A run with no closing date, or one of over a year, holds
 * almost any later date by coincidence. Those are left to the class-A rule, which looks at the opening.
 */
const MAX_TELLING_RUN_DAYS = 365;
function runHolds(run, pub) {
  const start = ms(run.previewsStartDate || run.openingDate);
  const end = ms(run.closingDate) + DAY;
  return pub >= start && pub < end && (end - start) / DAY <= MAX_TELLING_RUN_DAYS;
}

/**
 * The same-titled sibling whose run a review's publishDate belongs to, or null.
 * @returns {{sibId: string, why: 'class-a'|'inside-sibling-run'}|null}
 */
function otherRunOfDate(data, show, shows) {
  if (!data || !data.publishDate || !show || data._auditAllowCrossMarket || !classAApplies(show)) return null;
  const pub = ms(data.publishDate);
  if (!Number.isFinite(pub)) return null;
  const group = titleGroup(show, shows);
  if (group.length < 2) return null;
  const verdict = makeClassAVeto(group, parseDate).classify(data, show);
  if (verdict.isClassA) return { sibId: verdict.sibId, why: 'class-a' };
  // A UK tour's page rarely has its last stop's dates (Little Shop was still playing five weeks past its closing date).
  if (isUkTourVenue(show.venue)) return null;
  const own = { ...show, priorRuns: declaredRunsForPrompt(show) || [] };
  if (dateCouldBelongToShow(data.publishDate, own)) return null;
  if (isClassAExempt(show, data.publishDate, parseDate, { data, shows: group })) return null;
  const holder = group.find((s) => s.id !== show.id && classAApplies(s) && runHolds(s, pub));
  return holder ? { sibId: holder.id, why: 'inside-sibling-run' } : null;
}

/**
 * Why this edit may not put the review back yet, or null.
 * @param {object} record   the record as the edit would leave it
 * @param {object} action   the review-field-edit
 * @param {{show:object, shows:object[], foreignExcerpts?:Array<{field:string, showId:string, file:string|null}>}} ctx
 */
function restoreOtherRunProblem(record, action, { show, shows, foreignExcerpts = [] }) {
  if (!isRestoreEdit(action)) return null;
  const found = [];
  const clear = [];
  const date = otherRunOfDate(record, show, shows);
  if (date) { found.push(`publishDate ${record.publishDate} belongs to the run ${date.sibId}`); clear.push('publishDate'); }
  for (const x of foreignExcerpts) { found.push(`${x.field} quotes ${x.showId}/${x.file}`); clear.push(x.field); }
  if (!found.length) return null;
  return `${action.field}: putting this review back would show another production's details (${found.join('; ')}). `
    + `Put ${clear.map((f) => `${f}=null`).join(', ')} (or the right value) before this edit in the plan; if the review is of that run, move it there instead. Only if its own page proves the date, set _auditAllowCrossMarket=true first`;
}

module.exports = { isRestoreEdit, otherRunOfDate, restoreOtherRunProblem };
