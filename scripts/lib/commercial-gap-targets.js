'use strict';
/**
 * BRO-9171 (owner, 2026-12-14: "This needs to be automatic. And updated frequently!"): the shows whose
 * profitability page has holes readers notice most. Running, previewing and upcoming commercial Broadway
 * shows with no capitalization or no weekly running cost, researched again at most every GAP_RECHECK_DAYS.
 * Soonest-opening and least-recently-researched first. The daily deep-research run takes the first few;
 * the monthly research cap (money-research-budget.js) bounds the spend.
 */
const { isCommercialScope } = require('./commercial-scope');

const GAP_RECHECK_DAYS = 14;
const GAP_STATUSES = new Set(['open', 'previews', 'upcoming', 'announced']);

/**
 * @param {object[]} shows shows.json shows
 * @param {object} commShows commercial.json .shows
 * @param {object} pending commercial-pending-review.json .shows (a row waiting there is not re-researched)
 * @param {string} nowIso
 * @returns {{slug:string, missing:string[]}[]}
 */
function missingFigureTargets(shows, commShows, pending, nowIso, recheckDays = GAP_RECHECK_DAYS) {
  const now = Date.parse(nowIso);
  const out = [];
  for (const s of shows || []) {
    if (!s || !s.slug || !GAP_STATUSES.has(s.status) || !isCommercialScope(s)) continue;
    const e = (commShows || {})[s.slug] || null;
    if (e && (e.nonprofitOrg || e.designation === 'Nonprofit' || e.recouped)) continue;
    if ((pending || {})[s.slug]) continue;
    const missing = [];
    if (!e || !Number.isFinite(e.capitalization)) missing.push('capitalization');
    if (!e || !Number.isFinite(e.weeklyRunningCost)) missing.push('weeklyRunningCost');
    if (!missing.length) continue;
    const last = e && e.lastResearchedAt ? Date.parse(e.lastResearchedAt) : NaN;
    if (Number.isFinite(last) && now - last < recheckDays * 86400000) continue;
    out.push({ slug: s.slug, missing, last: Number.isFinite(last) ? last : 0, starts: s.openingDate || s.previewsStartDate || '9999' });
  }
  // Never-researched first, then oldest research; ties: the show opening soonest.
  out.sort((a, b) => a.last - b.last || String(a.starts).localeCompare(String(b.starts)));
  return out.map(({ slug, missing }) => ({ slug, missing }));
}

module.exports = { missingFigureTargets, GAP_RECHECK_DAYS };
