'use strict';

// Shared embargo dates for scheduling and review provenance (BRO-8770).
// Keep this module independent of record grading and census collection: server
// routes and lightweight audits also validate lane provenance.

// Press embargo lifts, local hour on opening day. Broadway ~22:00 ET (860 and ODC
// postmortem), West End ~21:00 UK. A show's `reviewEmbargoAt` (ISO UTC, shows.json) wins over the
// market hour on its press night. A date-only override keeps the market hour explicitly assumed.
const EMBARGO_HOUR_LOCAL = { broadway: 22, 'off-broadway': 22, 'west-end': 21, 'off-west-end': 21 };

// Same-night overrides start at opening-day noon. Before 04:00 belongs to the preceding night.
const OVERRIDE_NIGHT_FROM_HOUR = 12;
const OVERRIDE_NIGHT_TO_HOUR_NEXT_DAY = 4;
// The orchestrator dispatches the probe once per run, and its evening crons fire about an hour before the
// market default (opening-night-orchestrator.yml schedule) with a [-150, +180] min start window (probeDue).
// An override more than this far from the market default is not reached by any scheduled run.
const OVERRIDE_REACH_MIN = { before: 180, after: 120 };

const MIN = 60000;

/** The market's fixed-hour embargo for the opening day, ignoring any per-show override. */
function marketEmbargoAt(show) {
  const { MARKET_TZ, utcFromZoned } = require('./opening-night-windows');
  const tz = MARKET_TZ[show.category];
  const hour = EMBARGO_HOUR_LOCAL[show.category];
  if (!tz || hour == null || !show.openingDate) return null;
  return utcFromZoned(show.openingDate, hour, 0, tz).toISOString();
}

/**
 * Why a show's reviewEmbargoAt cannot be used, or null when it is absent or valid. It must be an ISO time
 * with Z or an explicit offset, or a calendar date when only the day is known.
 * Earlier dates, dates after closing and dates over 30 nights later cannot move the night.
 */
function embargoOverrideProblem(show) {
  if (!show || show.reviewEmbargoAt == null) return null;
  const v = show.reviewEmbargoAt;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const ms = Date.parse(`${v}T12:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== v) return `reviewEmbargoAt ${v} does not parse`;
    // Date evidence says which night, never which hour. Validate the market-hour instant too.
    const at = marketEmbargoAt({ ...show, openingDate: v });
    if (!at) return 'reviewEmbargoAt has no press-night market';
    return embargoOverrideProblem({ ...show, reviewEmbargoAt: at });
  }
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    return `reviewEmbargoAt ${JSON.stringify(v)} is not an ISO time with Z or an offset`;
  }
  const ms = Date.parse(v);
  // Date.parse rolls an impossible date forward (Feb 30 -> Mar 2); the written fields must round-trip.
  const [y, mo, d, h, mi] = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/).slice(1).map(Number);
  const f = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (!Number.isFinite(ms) || f.getUTCFullYear() !== y || f.getUTCMonth() !== mo - 1 || f.getUTCDate() !== d || f.getUTCHours() !== h || f.getUTCMinutes() !== mi) {
    return `reviewEmbargoAt ${v} does not parse`;
  }
  const { MARKET_TZ, utcFromZoned } = require('./opening-night-windows');
  const tz = MARKET_TZ[show.category];
  if (!tz) return `reviewEmbargoAt set on a show whose category ${show.category || '(none)'} has no press-night market`;
  if (!show.openingDate || !/^\d{4}-\d{2}-\d{2}$/.test(show.openingDate)) return 'reviewEmbargoAt set but openingDate is missing';
  const from = utcFromZoned(show.openingDate, OVERRIDE_NIGHT_FROM_HOUR, 0, tz).getTime();
  if (ms < from) {
    return `reviewEmbargoAt ${v} is not on or after the opening night of ${show.openingDate} (${tz}, starting at ${OVERRIDE_NIGHT_FROM_HOUR}:00)`;
  }
  const night = localPressNight(ms, tz);
  if (night > shiftDay(show.openingDate, 30)) {
    return `reviewEmbargoAt ${v} is more than 30 days after openingDate ${show.openingDate}`;
  }
  if (show.closingDate && night > show.closingDate) {
    return `reviewEmbargoAt ${v} has a press night after closingDate ${show.closingDate}`;
  }
  return null;
}

/**
 * A valid override the scheduled orchestrator cannot reach (it fires near the market default), or null.
 * Advisory: the override is still honored, but the probe must be dispatched by hand.
 */
function embargoOverrideReachWarning(show) {
  if (!show || show.reviewEmbargoAt == null || embargoOverrideProblem(show)) return null;
  // The punctual clock schedules the later date directly, independent of opening-day crons.
  if (pressNightDate(show) > show.openingDate) return null;
  const def = marketEmbargoAt({ ...show, openingDate: pressNightDate(show) });
  if (!def) return null;
  const diffMin = (Date.parse(defaultEmbargoAt(show)) - Date.parse(def)) / MIN;
  if (diffMin < -OVERRIDE_REACH_MIN.before || diffMin > OVERRIDE_REACH_MIN.after) {
    return `reviewEmbargoAt ${show.reviewEmbargoAt} is ${Math.round(diffMin)} min from the market default ${def}; no scheduled orchestrator run starts the probe for it, dispatch press-night-probe.yml by hand`;
  }
  return null;
}

/** {at, source: 'override'|'market-default'|null, problem}. An invalid override is ignored, never used. */
function embargoInfo(show) {
  const problem = embargoOverrideProblem(show);
  if (show && show.reviewEmbargoAt != null && !problem) {
    const assumed = /^\d{4}-\d{2}-\d{2}$/.test(show.reviewEmbargoAt);
    const at = assumed ? marketEmbargoAt({ ...show, openingDate: show.reviewEmbargoAt }) : new Date(show.reviewEmbargoAt).toISOString();
    return { at, source: 'override', assumed, problem: null };
  }
  const at = show ? marketEmbargoAt(show) : null;
  // BRO-7740: the market hour is a guess, never a fact. Every consumer that times anything off the embargo must
  // check `assumed` and cover the plausible early-drop range (Blue Man Group's reviews came an hour early).
  return { at, source: at ? 'market-default' : null, assumed: !!at, problem };
}

/** True when the show's embargo is only the market hour (nobody set or confirmed it). */
function embargoAssumed(show) {
  return !!embargoInfo(show).assumed;
}

/** The market-local press night, separate from the first-performance/opening-party date. */
function pressNightDate(show) {
  if (!show) return null;
  if (show.reviewEmbargoAt == null) return show.openingDate || null;
  const info = embargoInfo(show);
  if (info.source !== 'override') return show.openingDate || null;
  const { MARKET_TZ } = require('./opening-night-windows');
  const tz = MARKET_TZ[show.category];
  return localPressNight(info.at, tz);
}

/** Shared by validation and scheduling so upper bounds use the same local night. */
function localPressNight(instant, tz) {
  const at = new Date(instant);
  const day = require('./local-date').localDateString(at, tz);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(at));
  return hour < OVERRIDE_NIGHT_TO_HOUR_NEXT_DAY ? shiftDay(day, -1) : day;
}

function defaultEmbargoAt(show) {
  return embargoInfo(show).at;
}

/**
 * Where a record's embargo came from, by comparison: the probe workflow always passes --embargo-at, so the
 * CLI cannot see whether the default was used. 'override' when it equals the show's exact override, 'override-date' for an assumed hour,
 * 'market-default' when it equals the market hour, 'manual' otherwise (an operator's explicit time).
 */
function classifyEmbargo(show, embargoAt) {
  const ms = Date.parse(embargoAt);
  if (!show || !Number.isFinite(ms)) return 'manual';
  const info = embargoInfo(show);
  if (info.source === 'override' && Date.parse(info.at) === ms) return info.assumed ? 'override-date' : 'override';
  const def = marketEmbargoAt(show);
  if (def && Date.parse(def) === ms) return 'market-default';
  return 'manual';
}

/** YYYY-MM-DD shifted by whole days (UTC), for the publish-date grace window. */
function shiftDay(day, delta) {
  if (!delta) return String(day).slice(0, 10);
  const ms = Date.parse(`${String(day).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(ms) ? String(day).slice(0, 10) : new Date(ms + delta * 86400000).toISOString().slice(0, 10);
}

module.exports = {
  EMBARGO_HOUR_LOCAL, marketEmbargoAt, embargoOverrideProblem, embargoOverrideReachWarning, embargoInfo, embargoAssumed, pressNightDate, defaultEmbargoAt, classifyEmbargo, shiftDay,
};
