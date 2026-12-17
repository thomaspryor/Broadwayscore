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

const isoDay = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const showsEdit = (a) => a && a.type === 'data-edit' && a.file === 'shows.json';

function dropPrematureClose(plan, shows, today = new Date().toISOString().slice(0, 10)) {
  const dropped = [];
  if (!plan || !Array.isArray(plan.actions)) return { plan, dropped };
  const list = Array.isArray(shows) ? shows : [];
  const byId = new Map(list.map((s) => [s.id, s]));
  const closingFor = (showId) => {
    let d = null;
    for (const a of plan.actions) {
      if (showsEdit(a) && a.showId === showId && a.field === 'closingDate') d = isoDay(a.newValue);
    }
    return d || isoDay(byId.get(showId)?.closingDate);
  };
  plan.actions = plan.actions.filter((a) => {
    if (!showsEdit(a) || a.field !== 'status' || String(a.newValue).trim().toLowerCase() !== 'closed') return true;
    const closing = closingFor(a.showId);
    if (closing && closing > today) { dropped.push({ showId: a.showId, closingDate: closing }); return false; }
    return true;
  });
  if (dropped.length && Array.isArray(plan.steps)) {
    // Drop a status->closed step unless it names a different show that the plan still edits.
    const ids = dropped.map((d) => d.showId);
    const others = plan.actions.map((a) => a && a.showId).filter((id) => id && !ids.includes(id));
    plan.steps = plan.steps.filter((s) => !(typeof s === 'string' && /\bstatus\b/i.test(s) && /\bclosed\b/i.test(s)
      && !others.some((id) => s.includes(id))));
  }
  if (dropped.length && typeof plan.summary === 'string') {
    plan.summary = plan.summary
      .replace(/,?\s*(and\s+)?(update|set|change)s?\s+(the\s+show['’]?s?\s+)?status[^.,]*closed['’]?/i, '')
      .replace(/\s+,/g, ',').trim();
  }
  if (dropped.length && plan.actions.length === 0) {
    plan.canCreatePlan = false;
    plan.reason = 'The only change was marking a show closed before its future closing date; needs a manual look.';
  }
  return { plan, dropped };
}

module.exports = { dropPrematureClose };
