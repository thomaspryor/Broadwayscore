/**
 * Pure show-change diffs, shared by scripts/detect-show-changes.js (follower
 * emails) and scripts/write-show-events.js (iOS closing alerts, BRO-6219).
 * No I/O: every function takes plain values and returns plain values.
 */

const { isBroadwayCategory, isOffBroadwayCategory } = require('./venue-classification');

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * How a closing date changed between two snapshots.
 * @param {string|null|undefined} prev
 * @param {string|null|undefined} curr
 * @returns {'closing-announced'|'closing-extended'|'closing-shortened'|null}
 *   null when nothing changed, or the date was removed (nothing to announce).
 */
function diffClosingDate(prev, curr) {
  if (prev === curr) return null;
  if (!prev && curr) return 'closing-announced';
  if (prev && curr) {
    const prevDate = new Date(prev);
    const currDate = new Date(curr);
    if (currDate > prevDate) return 'closing-extended';
    if (currDate < prevDate) return 'closing-shortened';
  }
  return null;
}

/**
 * A closing date further out than this sends no alert (owner, 2026-12-11; the
 * iOS "closing date announced" push has used the same 60 days since
 * 2026-11-17). A date months away is not urgent news, so it only annoys.
 */
const CLOSING_ALERT_MAX_DAYS_OUT = 60;

/** Days from New York's today to a YYYY-MM-DD date, or null for a malformed or impossible date. */
function daysUntil(closingDate, now = new Date()) {
  if (typeof closingDate !== 'string' || !YMD.test(closingDate)) return null;
  const close = new Date(`${closingDate}T00:00:00Z`);
  // Reject impossible dates that Date would roll over (2027-02-30 -> March 2).
  if (Number.isNaN(close.getTime()) || close.toISOString().slice(0, 10) !== closingDate) return null;
  // Shows close on New York dates; after ~7pm ET the UTC date is already tomorrow.
  const nyToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
  return Math.round((close.getTime() - Date.parse(`${nyToday}T00:00:00Z`)) / 86_400_000);
}

/**
 * True when a closing date is close enough to alert followers about: New
 * York's today up to CLOSING_ALERT_MAX_DAYS_OUT days ahead. Past, missing or
 * malformed dates are false.
 * @param {string|null|undefined} closingDate YYYY-MM-DD
 * @param {Date} [now]
 */
function isClosingAlertWorthy(closingDate, now = new Date(), maxDaysOut = CLOSING_ALERT_MAX_DAYS_OUT) {
  const daysOut = daysUntil(closingDate, now);
  return daysOut !== null && daysOut >= 0 && daysOut <= maxDaysOut;
}

/**
 * The closing change a follower email reports: diffClosingDate, but only when
 * the new date is within CLOSING_ALERT_MAX_DAYS_OUT days (else null).
 */
function closingAlertChange(prev, curr, now = new Date()) {
  return isClosingAlertWorthy(curr, now) ? diffClosingDate(prev, curr) : null;
}

/**
 * Defer, don't drop: when a show's closing date changed to a date still more
 * than 60 days out, keep the previous closingDate in the baseline so the next
 * runs keep seeing the change, and it is reported once the date comes within
 * 60 days. Without this the far date becomes the baseline and the change is
 * never reported at all. Returns a new state object; dates that are past or
 * malformed are not held (they would never qualify).
 */
function holdDeferredClosingDates(currentState, previousState, now = new Date()) {
  const out = { ...currentState };
  for (const [showId, current] of Object.entries(currentState || {})) {
    const prev = previousState && previousState[showId];
    if (!prev || !current || prev.closingDate === current.closingDate) continue;
    if (!diffClosingDate(prev.closingDate, current.closingDate)) continue;
    const daysOut = daysUntil(current.closingDate, now);
    if (daysOut === null || daysOut <= CLOSING_ALERT_MAX_DAYS_OUT) continue;
    out[showId] = { ...current, closingDate: prev.closingDate ?? null };
  }
  return out;
}

const isClosingType = type => typeof type === 'string' && type.startsWith('closing-');

/**
 * Pending (queued, not yet sent) closing changes that no longer hold: the
 * show's current date is outside the 60-day window, or differs from the date
 * the change was about. Returns a new changes object.
 */
function prunePendingClosingChanges(changes, currentState, now = new Date()) {
  const out = {};
  for (const [showId, list] of Object.entries(changes || {})) {
    const current = currentState && currentState[showId];
    const date = current ? current.closingDate : null;
    const kept = (list || []).filter(c => {
      if (!isClosingType(c.type)) return true;
      if (!isClosingAlertWorthy(date, now)) return false;
      return !c.closingDate || c.closingDate === date;
    });
    if (kept.length) out[showId] = kept;
  }
  return out;
}

/** New York shows only for v1: London closing dates are often booking tranches (olt-enrichment.js). */
function isNycCategory(category) {
  const show = { category };
  return isBroadwayCategory(show) || isOffBroadwayCategory(show);
}

// A feed with fewer shows than this is a bad checkout, not a quiet day (~2,600 today).
const MIN_SHOWS = 1000;
// More than this many genuinely new closing dates in one run is a data glitch
// (a baseline wipe, a bulk re-import), not news. They are recorded silently.
const MAX_NEW_EVENTS = 15;

/**
 * Which show_events rows a run should write. The table's unique key
 * (show_id, type, value) is the diff, so there is no baseline file to go stale:
 *
 *   - a date already recorded for the show is never recorded again
 *   - dates recorded under an id the show had before a rename count as its own
 *     (oldIds, scripts/lib/show-renames.js), and are recorded again under the new id, seeded
 *   - a show with no events yet and a date  -> closing-announced
 *   - a show with earlier events and a new date -> closing-moved
 *   - the very first run (table empty) records everything as `seeded`, so the
 *     dates that existed when this shipped never read as news
 *   - a run that would announce more than MAX_NEW_EVENTS dates records them
 *     all as seeded and reports `capped` for a human to look at
 *
 * @param {{shows: Array<{id:string,status?:string,category?:string,closingDate?:string|null}>,
 *          existing: Array<{show_id:string,type:string,value:string}>,
 *          oldIds?: Map<string,string[]>, maxNew?: number}} input
 */
function planShowEvents({ shows, existing, oldIds = new Map(), maxNew = MAX_NEW_EVENTS }) {
  if (!Array.isArray(shows) || shows.length < MIN_SHOWS) {
    return { abort: `only ${Array.isArray(shows) ? shows.length : 0} shows in the feed (minimum ${MIN_SHOWS})`, events: [], capped: false, seededRun: false };
  }
  const firstRun = existing.length === 0;
  const byShow = new Map();
  for (const e of existing) {
    const set = byShow.get(e.show_id) || new Set();
    set.add(e.value);
    byShow.set(e.show_id, set);
  }

  const fresh = [];
  const carried = [];
  for (const s of shows) {
    if (!s || !s.id || !s.closingDate || !YMD.test(s.closingDate)) continue;
    if (s.status === 'closed' || !isNycCategory(s.category)) continue;
    const known = new Set([s.id, ...(oldIds.get(s.id) || [])].flatMap(id => [...(byShow.get(id) || [])]));
    if (known.has(s.closingDate)) {
      if (!byShow.get(s.id)?.has(s.closingDate)) carried.push({ show_id: s.id, type: 'closing-announced', value: s.closingDate, seeded: true });
      continue;
    }
    fresh.push({
      show_id: s.id,
      type: known.size > 0 ? 'closing-moved' : 'closing-announced',
      value: s.closingDate,
    });
  }

  const capped = !firstRun && fresh.length > maxNew;
  const seeded = firstRun || capped;
  return {
    abort: null,
    events: [...fresh.map(e => ({ ...e, seeded })), ...carried],
    capped,
    seededRun: firstRun,
  };
}

module.exports = { diffClosingDate, closingAlertChange, isClosingAlertWorthy, holdDeferredClosingDates, prunePendingClosingChanges, isClosingType, CLOSING_ALERT_MAX_DAYS_OUT, isNycCategory, planShowEvents, MIN_SHOWS, MAX_NEW_EVENTS };
