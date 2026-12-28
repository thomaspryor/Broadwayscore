// grace-window.mjs — "was this show's OPENING already covered by a recent
// issue?" for the 14-day catch-up windows in generate.mjs (OB openings,
// London openings, the WE edition's Broadway openings).
//
// WHY (BRO-8520, 2026-11-29): the old check was "show id appears in any recent
// issue's featuredShowIds". featuredShowIds holds every show the issue linked,
// and verify-sent-vs-state.mjs rewrites it from every /show/ link in the SENT
// email, so a "Coming Up" or casting mention of a show that had not opened yet
// counts. Desire Under the Elms (Off West End) was listed as coming up in the
// 2026-11-02 WE issue, opened 2026-11-14, and was then silently dropped from
// the 2026-11-16 issue's catch-up even though no issue ever showed its score.
// Same class as The Real Ivanov (2026-08-30), which got only an in-week bypass.
//
// Rule: a prior issue can only have covered a show's opening if that issue's
// week (weekStart .. weekStart+6) ended on or after the show's openingDate.
// A mention in an earlier issue was by definition not its opening coverage.

const addDays = (ymd, n) => {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * @param {Array<{weekStart:string, featuredShowIds?:string[]}>} priorIssues
 *   this edition's earlier issues (already edition-scoped by the caller)
 * @param {string} cutoff  YYYY-MM-DD; issues with weekStart < cutoff are ignored
 * @returns {(show:{id:string, openingDate?:string|null}) => boolean}
 */
export function makeOpeningCoveredCheck(priorIssues, cutoff) {
  const coveredEnd = makeOpeningCoverageEnd(priorIssues, cutoff);
  return (show) => {
    if (!show) return false;
    const end = coveredEnd.lastLinked(show.id);
    if (!end) return false;
    // No openingDate: we cannot tell, keep the old (suppressing) behaviour.
    if (!show.openingDate) return true;
    return end >= show.openingDate;
  };
}

/**
 * The week-end date of the latest recent issue that covered a show's opening,
 * or null when none did (BRO-9681). Reviews published after that date are news
 * the readers have not seen yet. lastLinked(id) is the latest linking issue's
 * week-end regardless of opening date.
 */
export function makeOpeningCoverageEnd(priorIssues, cutoff) {
  // id -> latest week-end among recent issues that linked it
  const lastWeekEnd = new Map();
  for (const i of priorIssues || []) {
    if (!i || !i.weekStart || i.weekStart < cutoff) continue;
    const end = addDays(i.weekStart, 6);
    for (const id of i.featuredShowIds || []) {
      if (!lastWeekEnd.has(id) || lastWeekEnd.get(id) < end) lastWeekEnd.set(id, end);
    }
  }
  const fn = (show) => {
    const end = show && lastWeekEnd.get(show.id);
    if (!end) return null;
    if (!show.openingDate) return end;
    return end >= show.openingDate ? end : null;
  };
  fn.lastLinked = (id) => lastWeekEnd.get(id) || null;
  return fn;
}

// Known residual (reviewed 2026-11-29): a non-opening link to a show in the
// issue for its OWN opening week (e.g. a casting note before reviews landed)
// still counts as coverage. Coming Up looks ahead from weekEnd, so the common
// Desire-shaped case is closed; a per-issue openingShowIds field would close
// the rest if it ever shows up.

// A show whose opening an earlier issue already covered comes back once its
// reviews have really moved on (owner, 2026-12-20, BRO-9681): Penelope was in
// the Dec 13 email on 3 reviews, then drew 4 more including The New York Times,
// and the roundup left it out. It returns when at least FRESH_RETURN_MIN reviews
// came out after that issue's week ended AND they at least match the count it
// had then (its review total at least doubled). A Tier 1 review alone is not
// enough: HOLE! led the Dec 13 email on 12 reviews and adding The New Yorker
// and three more is not a reason to run it again. Once is enough: the
// returning issue becomes the new coverage date, so it cannot repeat weekly
// unless another wave of reviews lands.
// A review dated the covering issue's Sunday counts as already shown: the draft
// is refreshed on send day, and Penelope's two Dec 13 reviews were in the Dec 13
// email (it needed 3 to be scored there at all).
export const FRESH_RETURN_MIN = 3;

/**
 * @param {Array<{date:string|null, outlet:string|null, tier:number|null}>} reviews published reviews
 * @param {string|null} coveredEnd YYYY-MM-DD week-end of the issue that covered it
 * @returns {null | {newCount:number, oldCount:number, tier1Outlets:string[]}}
 */
export function freshReviewReturn(reviews, coveredEnd, asOf = null) {
  if (!coveredEnd) return null;
  // Undated reviews count as old (conservative); nothing after asOf (the
  // current issue's week end) counts, so rebuilding an old week stays stable.
  const all = (reviews || []).filter(Boolean).filter(r => !asOf || !r.date || r.date <= asOf);
  const fresh = all.filter(r => r.date && r.date > coveredEnd);
  const oldCount = all.length - fresh.length;
  const tier1Outlets = [...new Set(fresh.filter(r => r.tier === 1 && r.outlet).map(r => r.outlet))];
  if (fresh.length < FRESH_RETURN_MIN) return null;
  if (fresh.length < oldCount) return null;
  return { newCount: fresh.length, oldCount, tier1Outlets };
}

/**
 * Is this opening part of THIS issue's opening news? (BRO-9681)
 * Opened Monday..Sunday of the issue week, or last Saturday/Sunday too late for
 * last week's email (that email never covered it). Earlier weekdays are
 * "opened recently", so the week's opening count stays true.
 */
export function isWeekNewsOpening(openingDate, weekStart, weekEnd, coveredBefore) {
  if (!openingDate) return false;
  if (openingDate >= weekStart && openingDate <= weekEnd) return true;
  return openingDate >= addDays(weekStart, -2) && openingDate < weekStart && !coveredBefore;
}

/** True when a show's run was over before `day` (YYYY-MM-DD). A run ending on `day` is still on. */
export function runEndedBefore(show, day) {
  if (!show) return false;
  return show.closingDate ? show.closingDate < day : show.status === 'closed';
}
