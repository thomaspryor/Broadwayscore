'use strict';

// BRO-9596: undated NY listings must remain announced. A sourced season
// window is triage evidence, never an invented preview/opening/closing date.
const NY_CATEGORIES = new Set(['broadway', 'off-broadway']);
const UPCOMING_BASELINE = new Set(require('../../data/audit/undated-upcoming-baseline.json').ids);
const isNy = (show) => !!show && NY_CATEGORIES.has(show.category || (!show.market || show.market === 'broadway' ? 'broadway' : null)) && !show.isTour;
const undated = (show) => !show.openingDate && !show.previewsStartDate && !show.closingDate;

function announcedRunWindowProblem(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'announcedRunWindow: expected { start, end, sourceUrl } or null';
  const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
    && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  if (!validDate(value.start) || !validDate(value.end) || value.start > value.end) return 'announcedRunWindow: start/end must be ordered ISO dates';
  try {
    const url = new URL(value.sourceUrl);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid source');
  } catch { return 'announcedRunWindow: sourceUrl must be an https source'; }
  return null;
}

function undatedUpcomingProblem(show) {
  return isNy(show) && show.status === 'upcoming' && undated(show)
    ? 'status:upcoming has no preview, opening or closing date; use announced until a run date is confirmed'
    : null;
}

function undatedUpcomingFinding(show) {
  const message = undatedUpcomingProblem(show);
  if (!message) return null;
  // Only the frozen, unrepaired rows are advisory during rollout. The pending
  // plan supplies both fields, so a later status regression fails immediately.
  const baselined = UPCOMING_BASELINE.has(show.id)
    && show.announcedRunWindow == null && show.statusBackfillSource == null;
  return { message, severity: baselined ? 'warning' : 'error' };
}

function undatedSeasonProblems(show, shows, today) {
  if (!isNy(show) || !['announced', 'upcoming'].includes(show.status) || !undated(show)) return [];
  const window = show.announcedRunWindow;
  if (!window || announcedRunWindowProblem(window) || window.start > today) return [];
  const problems = [];
  if (window.end < today) problems.push(`announced window ended ${window.end} with no run dates; verify the season announcement (${window.sourceUrl})`);
  // Preserve room names: two stages in a building can host simultaneous runs.
  const venueKey = (v) => typeof v === 'string' ? v.trim().toLowerCase()
    .replace(/[\u2018\u2019]/g, "'").replace(/\btheatre\b/g, 'theater').replace(/^the\s+/, '').replace(/\s+/g, ' ') : '';
  const venue = venueKey(show.venue);
  if (!venue || /^(tba|tbd|unknown|to be announced)$/.test(venue)) return problems;
  const titleKey = (v) => String(v || '').trim().toLowerCase();
  for (const other of shows || []) {
    if (!isNy(other) || other.id === show.id || !['open', 'closed'].includes(other.status)
      || titleKey(other.title) === titleKey(show.title) || venueKey(other.venue) !== venue) continue;
    if (!other.openingDate || other.openingDate < window.start || other.openingDate > today) continue;
    problems.push(`${other.id} opened ${other.openingDate} at this venue since the announced window began; verify a replacement or rescheduling (${window.sourceUrl})`);
  }
  return problems;
}

module.exports = { announcedRunWindowProblem, undatedUpcomingProblem, undatedUpcomingFinding, undatedSeasonProblems };
