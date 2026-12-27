'use strict';
/**
 * BRO-9409: West End opening-night drafts vs the Sunday roundup.
 *
 * 1. A West End show that already went out in a SENT West End weekly roundup
 *    needs no one-off opening-night email (owner, 2026-12-15: "I sent these two
 *    out in the Sunday Roundup so I won't be sending them as one-offs"). Its
 *    unsent draft is deleted and no new draft is made, so the "updated with new
 *    numbers" and reminder emails stop too.
 * 2. A show whose opening date is filled in late (One Day: opened 2026-12-11,
 *    date written 2026-12-15 from its reviews) is past the workflow's 2-day
 *    lookback the moment it gets a date, so it was never drafted. Such shows are
 *    picked up for up to LATE_OPENING_MAX_AGE_DAYS while they have no tracker
 *    record, pass the workflow's readiness gate, and (West End) no sent roundup
 *    covers them. They are past their draft deadline, so the workflow's
 *    deadline override drafts them on the first run.
 *
 * Pure: callers pass every input. Unit tests: roundup-covered-drafts.test.mjs.
 */

const { wasCoveredByWeeklyRoundup } = require('./missed-broadcasts');
const { unsentDraftRecords } = require('./broadcast-refresh');

const { evaluateBroadcastReadiness } = require('./broadcast-readiness');
const { isLondonMarket } = require('./venue-classification');

const LATE_OPENING_MAX_AGE_DAYS = 10;
const MS_PER_DAY = 86_400_000;

/**
 * Issues that actually went out (verify-sent-vs-state stamps sentAt) AFTER
 * press night, so a "Coming Up" link sent before the show opened never counts
 * as coverage. This is the predicate that deletes a draft, so it is stricter
 * than wasCoveredByWeeklyRoundup (which also counts unsent issues).
 */
function issuesSentAfter(issues, openingDate) {
  const opened = Date.parse(`${openingDate}T23:59:59Z`);
  return (issues || []).filter((i) => {
    if (!i || !i.sentAt) return false;
    const sent = Date.parse(String(i.sentAt).replace(' ', 'T').replace(/\+00$/, 'Z'));
    return Number.isFinite(sent) && Number.isFinite(opened) && sent > opened;
  });
}

/** True when a West End roundup SENT after press night featured this show. */
// Only the issue for the week the show opened in counts: a later week's
// "Coming Up" or catch-up link is not the opening's coverage (newsletter weeks
// run Monday weekStart to Sunday).
function issuesForOpeningWeek(issues, openingDate) {
  const opened = Date.parse(`${openingDate}T00:00:00Z`);
  return (issues || []).filter((i) => {
    const start = Date.parse(`${i && i.weekStart}T00:00:00Z`);
    return Number.isFinite(start) && Number.isFinite(opened) && opened >= start && opened <= start + 6 * MS_PER_DAY;
  });
}

function wasCoveredBySentWeeklyRoundup(issues, showId, openingDate) {
  if (typeof openingDate !== 'string') return false;
  return wasCoveredByWeeklyRoundup(issuesForOpeningWeek(issuesSentAfter(issues, openingDate), openingDate), showId, openingDate);
}

/**
 * BRO-9683: the West End roundup for the show's opening week is drafted, not
 * yet sent, and already features the show (generate.mjs/the Sunday refresh
 * put it there). A one-off opening-night email would then go out the same day
 * as the roundup (owner, 2026-12-20, Cirque Alice: "It doesn't make sense to
 * send out an opening night email ... and then also send out the Sunday
 * roundup"). Requires the show to be featured, the same test the deadline and
 * missed-broadcast sweeps use (wasCoveredByWeeklyRoundup), so a held show is
 * never paged as missed and a roundup that left it out never swallows it.
 */
function pendingInUnsentWeeklyRoundup(issues, showId, openingDate) {
  if (typeof openingDate !== 'string' || !showId) return false;
  return issuesForOpeningWeek(issues, openingDate)
    .some((i) => i.edition === 'west-end' && !i.sentAt
      && Array.isArray(i.featuredShowIds) && i.featuredShowIds.includes(showId));
}

/**
 * Unsent West End drafts whose every show went out in a sent roundup.
 * @param {object} sentShows   opening-night-sent.json `shows`
 * @param {object[]} issues    newsletter-state.json `issues`
 * @param {Map<string,object>} showsById
 * @returns {{broadcastKey:string, draftId:string, ids:string[]}[]}
 */
function roundupCoveredDrafts(sentShows, issues, showsById) {
  const out = [];
  for (const e of unsentDraftRecords(sentShows)) {
    if (e.market !== 'west-end' || !e.ids.length) continue;
    const covered = e.ids.every((id) => {
      const s = showsById.get(id);
      // Off-West-End shows draft under the west-end market too (BRO-9683).
      return s && isLondonMarket(s.category) && wasCoveredBySentWeeklyRoundup(issues, id, s.openingDate);
    });
    if (covered) out.push({ broadcastKey: e.broadcastKey, draftId: e.record.draftId, ids: e.ids });
  }
  return out;
}

// A record that shows a draft, a send or a discard. The overdue alert writes a
// bare stub ({ lastOverdueAlertAt }) for every pending id; that is not one.
function isRealRecord(r) {
  return !!(r && (r.draftId || r.sentAt || r.discardedAt || r.completed || r.method));
}

/** True when a real tracker record (per-show, market: key or combo) names the show. */
function hasTrackerRecord(sentShows, showId) {
  if (!sentShows) return false;
  if (isRealRecord(sentShows[showId])) return true;
  return Object.entries(sentShows).some(([k, r]) => {
    const i = k.indexOf(':');
    return i > 0 && !k.startsWith('push') && k.slice(i + 1).split('+').includes(showId) && isRealRecord(r);
  });
}

function dayStartUtc(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return NaN;
  return Date.parse(`${dateStr}T00:00:00Z`);
}

/**
 * Opened 3..LATE_OPENING_MAX_AGE_DAYS days ago (older than the normal lookback),
 * never drafted, ready on review count, and not already covered by a sent
 * West End roundup. These are opening dates that arrived late.
 * @param {object} p
 * @param {object[]} p.shows          shows.json rows
 * @param {object} p.sentShows        opening-night-sent.json `shows`
 * @param {object[]} p.issues         newsletter-state.json `issues`
 * @param {object[]} p.reviews       reviews.json rows (readiness uses the workflow's own gate)
 * @param {number} p.lookbackDays     the run's normal lookback (shows inside it are already found)
 * @param {number} [p.nowMs]
 * @returns {string[]} show ids
 */
function lateDatedOpenings({ shows, sentShows, issues, reviews, lookbackDays, nowMs = Date.now() }) {
  const byShow = new Map();
  for (const r of reviews || []) {
    if (!r || !r.showId) continue;
    if (!byShow.has(r.showId)) byShow.set(r.showId, []);
    byShow.get(r.showId).push(r);
  }
  const today = dayStartUtc(new Date(nowMs).toISOString().slice(0, 10));
  const out = [];
  for (const s of shows || []) {
    if (!s || !s.openingDate || s.type === 'opera') continue;
    if (s.status !== 'open') continue;
    // Intentionally NOT isBroadwayCategory: a show with no category is never broadcast (the workflow's finder lists
    // explicit categories), so a null category must not become a Broadway draft here.
    const market = s.category === 'west-end' ? 'west-end' : s.category === 'broadway' ? 'broadway' : null;
    if (!market) continue;
    const opened = dayStartUtc(s.openingDate);
    if (!Number.isFinite(opened)) continue;
    const ageDays = Math.round((today - opened) / MS_PER_DAY);
    if (ageDays <= lookbackDays || ageDays > LATE_OPENING_MAX_AGE_DAYS) continue;
    if (hasTrackerRecord(sentShows, s.id)) continue;
    if (!evaluateBroadcastReadiness(byShow.get(s.id) || [], market).ready) continue;
    if (market === 'west-end' && wasCoveredBySentWeeklyRoundup(issues, s.id, s.openingDate)) continue;
    out.push(s.id);
  }
  return out;
}

module.exports = {
  LATE_OPENING_MAX_AGE_DAYS,
  wasCoveredBySentWeeklyRoundup, pendingInUnsentWeeklyRoundup, roundupCoveredDrafts, hasTrackerRecord,
  lateDatedOpenings,
};
