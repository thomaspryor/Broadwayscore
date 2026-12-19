'use strict';
/**
 * Which shows the creative-team retro audits check (extracted for tests, BRO-8655).
 *
 * Before BRO-8655 only active shows were audited, so a show added after it had
 * already closed was never checked. Inter Alia (Wyndham's 2026) arrived closed
 * with an invented director ("Sherlock Yip"; the reviews credit Justin Martin).
 * closedWithinDays widens the net to runs that closed recently.
 *
 * BRO-9119: the SERP audit skipped every Broadway show and every show with an
 * ibdbUrl, on the assumption that IBDB audits covered them. The IBDB audit
 * (audit-creative-team.js) is manual and report-only, and was never re-run, so
 * Just in Time (Broadway, with an ibdbUrl) kept Violet's writers, written by
 * the pre-2026-05-26 unverified LLM fallback, for ten months. Every show with
 * unsourced creativeTeam members now has exactly one route:
 *   'ibdb' - Broadway with an ibdbUrl: compare against IBDB (authoritative,
 *            one page fetch, no SERP spend). audit-creative-team.js --unsourced.
 *   'serp' - Off-Broadway / West End / Off-West End (IBDB has no page for the
 *            production; an ibdbUrl there points at a different, Broadway
 *            production), and Broadway with no ibdbUrl. audit-creative-team-serp.js.
 */

const ACTIVE = new Set(['open', 'previews', 'upcoming', 'announced']);
const NON_IBDB_CATEGORIES = new Set(['off-broadway', 'west-end', 'off-west-end']);
const IBDB_CATEGORIES = new Set(['broadway']);

/**
 * PURE. The audit that should check this show's creativeTeam, or null.
 * @param {object} show
 * @param {{now?: Date, closedWithinDays?: number, includeVerified?: boolean, showId?: string|null}} [opts]
 * @returns {'ibdb'|'serp'|null}
 */
function creativeAuditRoute(show, { now = new Date(), closedWithinDays = 0, includeVerified = false, showId = null } = {}) {
  if (!show) return null;
  let route = null;
  if (NON_IBDB_CATEGORIES.has(show.category)) route = 'serp';
  else if (IBDB_CATEGORIES.has(show.category)) route = show.ibdbUrl ? 'ibdb' : 'serp';
  if (!route) return null;
  const team = Array.isArray(show.creativeTeam) ? show.creativeTeam : [];
  if (team.length === 0) return null;
  if (!includeVerified && team.every((m) => m && m._source)) return null;
  // An explicit --show is audited whatever its status.
  if (showId) return (show.id === showId || show.slug === showId) ? route : null;
  if (ACTIVE.has(show.status)) return route;
  if (closedWithinDays > 0 && show.status === 'closed' && show.closingDate) {
    const closed = new Date(`${show.closingDate}T00:00:00Z`);
    if (isNaN(closed.getTime())) return null;
    const days = (now.getTime() - closed.getTime()) / 86400000;
    return days >= 0 && days <= closedWithinDays ? route : null; // a future closingDate is not 'closed within'
  }
  return null;
}

/** SERP audit scope (audit-creative-team-serp.js). */
function isCreativeAuditTarget(show, opts = {}) {
  return creativeAuditRoute(show, opts) === 'serp';
}

/** IBDB audit scope for audit-creative-team.js --unsourced. */
function isIbdbCreativeAuditTarget(show, opts = {}) {
  return creativeAuditRoute(show, opts) === 'ibdb';
}

module.exports = { creativeAuditRoute, isCreativeAuditTarget, isIbdbCreativeAuditTarget, ACTIVE, NON_IBDB_CATEGORIES, IBDB_CATEGORIES };
