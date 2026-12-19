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
  // id -> latest week-end among recent issues that linked it
  const lastWeekEnd = new Map();
  for (const i of priorIssues || []) {
    if (!i || !i.weekStart || i.weekStart < cutoff) continue;
    const end = addDays(i.weekStart, 6);
    for (const id of i.featuredShowIds || []) {
      if (!lastWeekEnd.has(id) || lastWeekEnd.get(id) < end) lastWeekEnd.set(id, end);
    }
  }
  return (show) => {
    const end = show && lastWeekEnd.get(show.id);
    if (!end) return false;
    // No openingDate: we cannot tell, keep the old (suppressing) behaviour.
    if (!show.openingDate) return true;
    return end >= show.openingDate;
  };
}

// Known residual (reviewed 2026-11-29): a non-opening link to a show in the
// issue for its OWN opening week (e.g. a casting note before reviews landed)
// still counts as coverage. Coming Up looks ahead from weekEnd, so the common
// Desire-shaped case is closed; a per-issue openingShowIds field would close
// the rest if it ever shows up.
