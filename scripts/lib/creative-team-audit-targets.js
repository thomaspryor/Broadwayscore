'use strict';
/**
 * Which shows audit-creative-team-serp.js checks (extracted for tests, BRO-8655).
 *
 * Before BRO-8655 only active shows were audited, so a show added after it had
 * already closed was never checked. Inter Alia (Wyndham's 2026) arrived closed
 * with an invented director ("Sherlock Yip"; the reviews credit Justin Martin).
 * closedWithinDays widens the net to runs that closed recently.
 */

const ACTIVE = new Set(['open', 'previews', 'upcoming', 'announced']);
const NON_IBDB_CATEGORIES = new Set(['off-broadway', 'west-end', 'off-west-end']);

/**
 * @param {object} show
 * @param {{now?: Date, closedWithinDays?: number, includeVerified?: boolean, showId?: string|null}} [opts]
 * @returns {boolean}
 */
function isCreativeAuditTarget(show, { now = new Date(), closedWithinDays = 0, includeVerified = false, showId = null } = {}) {
  if (!show || !NON_IBDB_CATEGORIES.has(show.category) || show.ibdbUrl) return false;
  const team = Array.isArray(show.creativeTeam) ? show.creativeTeam : [];
  if (team.length === 0) return false;
  if (!includeVerified && team.every((m) => m && m._source)) return false;
  // An explicit --show is audited whatever its status.
  if (showId) return show.id === showId || show.slug === showId;
  if (ACTIVE.has(show.status)) return true;
  if (closedWithinDays > 0 && show.status === 'closed' && show.closingDate) {
    const closed = new Date(`${show.closingDate}T00:00:00Z`);
    if (isNaN(closed.getTime())) return false;
    const days = (now.getTime() - closed.getTime()) / 86400000;
    return days >= 0 && days <= closedWithinDays; // a future closingDate is not 'closed within'
  }
  return false;
}

module.exports = { isCreativeAuditTarget, ACTIVE, NON_IBDB_CATEGORIES };
