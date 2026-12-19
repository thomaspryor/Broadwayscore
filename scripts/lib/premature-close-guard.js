/**
 * premature-close-guard.js (BRO-9458): a closing ANNOUNCEMENT is not a closing.
 * On 2026-12-15 the planner answered a reader report ("Galileo closes Jan 10,
 * 2027") with closingDate AND status open->closed, which would have shown the
 * show as closed four weeks early. The closing date is recorded; status flips
 * to closed only when the date has passed (the status pipeline does that).
 *
 * dropPrematureClose(plan, shows, today): removes data-edit actions that set a
 * show's status to "closed" while its closingDate (existing, or set by an
 * action in the same plan) is after `today`, plus the step text that mentions
 * closing the status. Returns { plan, dropped }.
 */
'use strict';

function isoDay(v) {
  if (typeof v !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const t = Date.parse(`${v} 12:00:00 UTC`); // "January 10, 2027"
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
}
const showsEdit = (a) => a && a.type === 'data-edit' && a.file === 'shows.json';

const isClose = (a) => showsEdit(a) && a.field === 'status' && String(a.newValue).trim().toLowerCase() === 'closed';

// shows === null means the shows file could not be read: a close cannot be checked, so it is refused.
function dropPrematureClose(plan, shows, today = new Date().toISOString().slice(0, 10)) {
  const dropped = [];
  if (!plan || !Array.isArray(plan.actions)) return { plan, dropped };
  const refuse = (reason) => { plan.canCreatePlan = false; plan.reason = reason; return { plan, dropped }; };
  if (shows === null || shows === undefined) {
    return plan.actions.some(isClose) ? refuse('A show status change to closed could not be checked against its closing date (shows data unreadable); needs a manual look.') : { plan, dropped };
  }
  const byId = new Map((Array.isArray(shows) ? shows : []).map((s) => [s.id, s]));
  const closingFor = (showId) => {
    let d = null;
    for (const a of plan.actions) {
      if (showsEdit(a) && a.showId === showId && a.field === 'closingDate') d = isoDay(a.newValue);
    }
    return d || isoDay(byId.get(showId)?.closingDate);
  };
  const keep = [];
  for (const a of plan.actions) {
    const closing = isClose(a) ? closingFor(a.showId) : null;
    // The status pipeline closes a show only once its closing date has passed, so the closing day itself is still open.
    if (closing && closing >= today) dropped.push({ showId: a.showId, closingDate: closing });
    else keep.push(a);
  }
  if (!dropped.length) return { plan, dropped };
  plan.actions = keep;
  if (keep.length === 0) return refuse('The only change was marking a show closed before its future closing date; needs a manual look.');
  // The approval text is free prose: with another status->closed in the plan we cannot tell which sentence is which, so refuse.
  if (keep.some(isClose)) return refuse('The plan closes more than one show and one close is before its closing date; needs a manual look.');
  if (Array.isArray(plan.steps)) {
    plan.steps = plan.steps.filter((s) => !(typeof s === 'string' && /\bclosed?\b/i.test(s) && !/\bclosing\b/i.test(s)));
  }
  if (typeof plan.summary === 'string') {
    plan.summary = plan.summary
      .replace(/,?\s*(and\s+)?(update|set|change|mark|flip)s?\s+[^.,]*?\b(status|closed)\b[^.,]*?closed['’]?/i, '')
      .replace(/\s+,/g, ',').trim();
  }
  return { plan, dropped };
}

module.exports = { dropPrematureClose, isoDay, isClose };
