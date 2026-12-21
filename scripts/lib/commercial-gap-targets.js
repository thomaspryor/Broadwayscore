'use strict';
/**
 * BRO-9171 (owner, 2026-12-14: "This needs to be automatic. And updated frequently!"): the shows whose
 * profitability page has holes readers notice most. Running, previewing and upcoming commercial Broadway
 * shows with no capitalization or no weekly running cost, researched again at most every GAP_RECHECK_DAYS.
 * Soonest-opening and least-recently-researched first. The daily deep-research run takes the first few;
 * the monthly research cap (money-research-budget.js) bounds the spend.
 */
const { isCommercialScope } = require('./commercial-scope');
const { isRangeOnlyCost } = require('./cost-range');

const GAP_RECHECK_DAYS = 14;
const GAP_STATUSES = new Set(['open', 'previews', 'upcoming', 'announced']);

/**
 * @param {object[]} shows shows.json shows
 * @param {object} commShows commercial.json .shows
 * @param {object} pending commercial-pending-review.json .shows (a row waiting there is not re-researched)
 * @param {string} nowIso
 * @param {number} [recheckDays]
 * @param {object} [tries] slug -> ISO time of the last gap try (data/commercial-gap-tries.json), stamped before the
 *   call so a failed or empty try also waits recheckDays. Kept apart from lastResearchedAt, which other code reads as
 *   "research finished" (3-day catch-up queue, cost-anchor refresh).
 * @returns {{slug:string, missing:string[]}[]}
 */
function missingFigureTargets(shows, commShows, pending, nowIso, recheckDays = GAP_RECHECK_DAYS, tries = {}) {
  const now = Date.parse(nowIso);
  const out = [];
  for (const s of shows || []) {
    if (!s || !s.slug || !GAP_STATUSES.has(s.status) || !isCommercialScope(s)) continue;
    const e = (commShows || {})[s.slug] || null;
    if (e && (e.nonprofitOrg || e.designation === 'Nonprofit' || e.recouped)) continue;
    if ((pending || {})[s.slug]) continue;
    const missing = [];
    if (!e || !Number.isFinite(e.capitalization)) missing.push('capitalization');
    // A private-source cost range (BRO-9171) is a known cost: no research for it.
    if (!e || (!Number.isFinite(e.weeklyRunningCost) && !isRangeOnlyCost(e))) missing.push('weeklyRunningCost');
    if (!missing.length) continue;
    const times = [e && e.lastResearchedAt, (tries || {})[s.slug]].map(t => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
    const last = times.length ? Math.max(...times) : NaN;
    if (Number.isFinite(last) && now - last < recheckDays * 86400000) continue;
    out.push({ slug: s.slug, missing, last: Number.isFinite(last) ? last : 0, starts: s.openingDate || s.previewsStartDate || '9999' });
  }
  // Never-researched first, then oldest research; ties: the show opening soonest.
  out.sort((a, b) => a.last - b.last || String(a.starts).localeCompare(String(b.starts)));
  return out.map(({ slug, missing }) => ({ slug, missing }));
}

// The 3-attempt cap stops a show being re-researched over and over in one stretch, not forever: after its third try a
// show rests until this many days have passed since its LAST try, then its count starts over (only the latest try
// date is stored, so this is a rest after the last try, not a strict "3 per rolling 30 days"). A lifetime cap had stopped 45 of 47 TBD shows for good (Dec 2026), so a recoupment,
// closing or cost report after their third try was never looked for, and the 6-month re-research never fired.
const RESEARCH_ATTEMPT_WINDOW_DAYS = 30;
const MAX_RESEARCH_ATTEMPTS = 3;

// commercial.json records stamp lastResearchedAt; pending rows (backfill, no-data, lifecycle) stamp researchedAt.
function lastTryAt(entry) {
  return (entry && (entry.lastResearchedAt || entry.researchedAt)) || '';
}

/** Whether this show's research attempts are used up for now. Pure. */
function researchAttemptsExhausted(entry, nowIso, max = MAX_RESEARCH_ATTEMPTS, windowDays = RESEARCH_ATTEMPT_WINDOW_DAYS) {
  if (!entry || (entry.researchAttempts || 0) < max) return false;
  const last = Date.parse(lastTryAt(entry) || '');
  if (!Number.isFinite(last)) return true; // a maxed count with no date: keep the old behaviour
  return Date.parse(nowIso) - last < windowDays * 86400000;
}

/** The attempt count to store after a research pass starting now: a stale window starts over at 1. Pure. */
function nextResearchAttempts(entry, nowIso, windowDays = RESEARCH_ATTEMPT_WINDOW_DAYS) {
  const last = Date.parse(lastTryAt(entry) || '');
  const stale = Number.isFinite(last) && Date.parse(nowIso) - last >= windowDays * 86400000;
  return stale ? 1 : ((entry && entry.researchAttempts) || 0) + 1;
}

// The batch checkpoint (deep-research-progress.json) skips a show already researched this batch. A show named with
// --shows goes through anyway (a person or thread named it on purpose, BRO-9171), unless it finished within the last
// NAMED_RERUN_COOLDOWN_MS: re-dispatching the same list after a timeout must not pay for the shows that already finished.
const NAMED_RERUN_COOLDOWN_MS = 2 * 3_600_000;
// --force with a named show always runs it (a deliberate re-run right after a fix).
function skipCompletedThisBatch(slug, progress, { named = false, force = false, nowMs = Date.now() } = {}) {
  if (!progress || !Array.isArray(progress.completed) || !progress.completed.includes(slug)) return false;
  if (!named) return true;
  if (force) return false;
  const at = progress.completedAt && progress.completedAt[slug];
  const t = at ? Date.parse(at) : NaN;
  // A completion with no time (older progress files) is not recent as far as anyone can tell: let the named show run.
  return Number.isFinite(t) && nowMs - t < NAMED_RERUN_COOLDOWN_MS;
}
// Records a completion once (no duplicate slugs) with its time.
function markCompletedThisBatch(progress, slug, atIso = new Date().toISOString()) {
  if (!Array.isArray(progress.completed)) progress.completed = [];
  if (!progress.completed.includes(slug)) progress.completed.push(slug);
  if (!progress.completedAt || typeof progress.completedAt !== 'object') progress.completedAt = {};
  progress.completedAt[slug] = atIso;
  return progress;
}

module.exports = { skipCompletedThisBatch, markCompletedThisBatch, NAMED_RERUN_COOLDOWN_MS, missingFigureTargets, GAP_RECHECK_DAYS, researchAttemptsExhausted, nextResearchAttempts, RESEARCH_ATTEMPT_WINDOW_DAYS, MAX_RESEARCH_ATTEMPTS };
