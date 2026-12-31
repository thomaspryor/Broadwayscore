'use strict';
/**
 * gap-recovery-opening-window.js (BRO-7389, BRO-8215, BRO-8731): which shows get
 * subscriber text recovery (every unattended browser-adapter outlet of the
 * show's market) during their opening window, instead of waiting for the
 * 01:30 nightly.
 *
 * Why: the first pass (CI: ScrapingBee / Browserbase, no subscriber session)
 * gets only page one of an NYT review (the-charioteer-off-broadway-2026:
 * 2,479 chars, tier truncated) or a multi-show child section below the floor
 * (the-unbelievers-off-broadway-2026: 2,399 chars; the-verge-off-broadway-2026:
 * 1,627 chars). The whole text comes only from the subscriber-browser route
 * (gap-recovery-driver, Mac launchd), which ran once a night, so each opening's
 * NYT review was fixed hours to two days after press night, by hand or by the
 * nightly. The opening-window job runs that same driver for nytimes only,
 * every 20 minutes, for shows whose opening is within WINDOW_DAYS.
 */

const DAY_MS = 86400000;
const WINDOW_DAYS = 4; // press night plus the stragglers; matches opening-grade's window shape

// Subscriber-browser outlets recovered per market. BRO-8215 added The Stage beside NYT, but the map
// still held ONE outlet per market, so the Times, Sunday Times, Telegraph and FT reviews of London
// openings waited for the 01:30 nightly (BRO-8731: Fourteen Again 2026-12-02, the Times review was a
// paywall stub from 23:42Z to 03:00Z; 117 such >2h text lags since 2026-09-01). The list is now
// derived: every outlet of every browser adapter that runs unattended (nightly !== false, so a
// low-yield adapter is never switched on by being named in --outlet: adapterUsable treats an explicit
// outlet as opt-in), whose outlet-registry home region is the show's market. Home region only: a
// show's score uses only its own country's reviews (owner decision 2026-12-03). The driver opens a
// browser session lazily, so an outlet with no open gap for the show costs nothing.
const CATEGORY_MARKET = Object.freeze({
  broadway: 'ny',
  'off-broadway': 'ny',
  'west-end': 'uk',
  'off-west-end': 'uk',
});
const MARKETS = new Set(Object.keys(CATEGORY_MARKET));

// Registry regions per market. A region outside both (dual, chicago, ...) throws for an adapter
// outlet rather than defaulting to New York, so a future adapter is never silently misrouted.
const REGION_MARKET = Object.freeze({ london: 'uk', uk: 'uk', nyc: 'ny', us: 'ny' });

/** Home market of a registry outlet ('uk' | 'ny'); no region means a New York outlet (nytimes has none). Pure. */
function outletHomeMarket(registryEntry, id = '?') {
  const region = registryEntry && registryEntry.region;
  if (region === undefined || region === null) return 'ny';
  const m = REGION_MARKET[region];
  if (!m) throw new Error(`outletHomeMarket: subscriber outlet ${id} has registry region "${region}", which maps to no market (add it to REGION_MARKET)`);
  return m;
}

/**
 * Sorted registry outlet ids the opening-window job recovers for a category. Pure given its inputs.
 * @param {string} category
 * @param {{adapters?: Object, registry?: Object}} [deps] defaults: browser-outlet-adapters ADAPTERS, data/outlet-registry.json
 */
function subscriberOutletsFor(category, { adapters, registry } = {}) {
  const market = CATEGORY_MARKET[category];
  if (!market) return [];
  const A = adapters || require('./browser-outlet-adapters').ADAPTERS;
  const R = registry || loadRegistry();
  const out = new Set();
  for (const a of Object.values(A)) {
    if (a.nightly === false) continue;
    for (const id of a.outletIds) {
      if (!R[id]) throw new Error(`subscriberOutletsFor: adapter outlet ${id} is not in outlet-registry.json`);
      if (outletHomeMarket(R[id], id) === market) out.add(id);
    }
  }
  return [...out].sort();
}

function loadRegistry() {
  const raw = require('../../data/outlet-registry.json');
  return raw.outlets || raw;
}

/** Shows whose opening night is within the last `days` (and not in the future by more than 1 day). */
function selectOpeningWindowShows(shows, { nowMs = Date.now(), days = WINDOW_DAYS } = {}) {
  const lo = nowMs - days * DAY_MS;
  const hi = nowMs + DAY_MS;
  return (shows || []).filter((s) => {
    if (!s || !s.id || !MARKETS.has(s.category)) return false;
    if (/^cancel/i.test(String(s.status || ''))) return false;
    if (typeof s.openingDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.openingDate)) return false;
    const t = Date.parse(`${s.openingDate}T23:59:59Z`);
    return t >= lo && t <= hi;
  }).map((s) => s.id);
}

// BRO-8491: the window above is keyed on openingDate, but a review can turn up after it. Cirque Alice was
// added to shows.json 5 days after it opened (Times review filed 2026-12-20T21:43Z, window over 12-19);
// Mother Russia carried its first-preview date as openingDate (2026-12-11, really 12-17), so it was out of
// the window on its real press night; Cloud 9's and The Jungle Book's second Times reviews came 5 days in.
// Each waited for the 01:30 nightly. So a show also qualifies when a subscriber outlet's review was FOUND
// in the last `days` and still has no full text, whatever its openingDate says.
const GAP_SHOW_DAYS = 60;    // only look inside shows that began previews or opened this recently
const GAP_PUBLISH_DAYS = 14; // an old review newly found (backfill) is the nightly's job

/** Ids worth reading review files for: a window market, not cancelled, began (previews or opening) in the last GAP_SHOW_DAYS. Pure. */
function gapCandidateShows(shows, { nowMs = Date.now(), showDays = GAP_SHOW_DAYS } = {}) {
  return (shows || []).filter((s) => {
    if (!s || !s.id || !MARKETS.has(s.category) || /^cancel/i.test(String(s.status || ''))) return false;
    return [s.previewsStartDate, s.openingDate].some((d) => {
      const t = Date.parse(`${String(d || '').slice(0, 10)}T00:00:00Z`);
      return Number.isFinite(t) && t <= nowMs + DAY_MS && t >= nowMs - showDays * DAY_MS;
    });
  }).map((s) => s.id);
}

/**
 * Shows with an open full-text gap on a subscriber review found within `days`. Pure.
 * @param {Array} shows
 * @param {Array<{showId:string, outletId:string, firstSeenAt?:string, publishDate?:string}>} gaps open gaps (readOpenGaps)
 */
function selectRecentGapShows(shows, gaps, { nowMs = Date.now(), days = WINDOW_DAYS, deps } = {}) {
  const category = new Map((shows || []).filter((s) => s && s.id).map((s) => [s.id, s.category]));
  const candidates = new Set(gapCandidateShows(shows, { nowMs }));
  const out = new Set();
  for (const g of gaps || []) {
    if (!g || !candidates.has(g.showId)) continue;
    if (!subscriberOutletsFor(category.get(g.showId), deps).includes(g.outletId)) continue;
    const seen = Date.parse(g.firstSeenAt || '');
    if (!Number.isFinite(seen) || seen < nowMs - days * DAY_MS || seen > nowMs + DAY_MS) continue;
    const published = require('./date-utils').toDateMs(g.publishDate);
    if (Number.isFinite(published) && published < nowMs - GAP_PUBLISH_DAYS * DAY_MS) continue;
    out.add(g.showId);
  }
  return [...out];
}

/** Open text gaps of the candidate shows, by the driver's own definition of open (text-gap-metric; `published` as there). Reads files. */
function readOpenGaps({ dir, shows, nowMs = Date.now(), registry, published } = {}) {
  const fs = require('fs');
  const path = require('path');
  const { rows } = require('./text-gap-metric').scanCorpus({
    dir, shows: new Map((shows || []).filter((s) => s && s.id).map((s) => [s.id, s])), outlets: registry || loadRegistry(),
    nowMs, published, showFilter: new Set(gapCandidateShows(shows, { nowMs })),
  });
  const out = [];
  for (const r of rows) {
    if (!r.open) continue;
    let f;
    try { f = JSON.parse(fs.readFileSync(path.join(dir, r.showId, r.file), 'utf8')); } catch { continue; }
    out.push({ showId: r.showId, outletId: r.outletId, file: r.file, firstSeenAt: f.firstSeenAt || null, publishDate: f.publishDate || null });
  }
  return out;
}

/** Shows one tick recovers: opening-window shows first, then shows with a freshly found gap. Pure. */
function selectTickShows(shows, gaps, opts = {}) {
  return [...new Set([...selectOpeningWindowShows(shows, opts), ...selectRecentGapShows(shows, gaps, opts)])];
}

/** argv for one driver run: this market's subscriber outlets, live, this show. */
function driverArgsFor(showId, category, deps) {
  const outlets = subscriberOutletsFor(category, deps);
  if (!outlets.length) throw new Error(`driverArgsFor(${showId}): no subscriber outlet for category ${category}`); // no silent NYT default (BRO-8215)
  return [`--show=${showId}`, `--outlet=${outlets.join(',')}`, '--recent-only'];
}

// The 01:30 nightly takes the whole recovery lock for up to 90 min and records
// 'busy' (no retry) if a child holds it, so ticks stay out of 01:20-03:10 local.
function inNightlyWindow(date = new Date()) {
  const m = date.getHours() * 60 + date.getMinutes();
  return m >= 80 && m < 190;
}

// A driver run started now may last its whole TIME_BUDGET_MIN, and more: the driver starts that clock
// after planning and pending pushes and checkpoints after it (gap-recovery-driver.js). Starting one that
// could still run at 01:20 lets the nightly find the lock held and record 'busy' with no retry (BRO-8731
// review: more outlets per run makes full-budget runs likelier). True if [now, now+budget+margin]
// touches the nightly window.
const NIGHTLY_GUARD_MARGIN_MIN = 10;
function runWouldReachNightly(date = new Date(), budgetMin = 15) {
  if (inNightlyWindow(date)) return true;
  const m = date.getHours() * 60 + date.getMinutes();
  const end = m + Math.max(0, Number(budgetMin) || 0) + NIGHTLY_GUARD_MARGIN_MIN;
  return (m < 80 && end >= 80) || end >= 1440 + 80;
}

// BRO-8491: the window job must not share the global per-UTC-day accept ceiling (default 40). On
// 2026-12-16 the day's backlog sweeps had already accepted 44, so every 20-minute window run printed
// "Daily ceiling 40 (accepted today so far: 44)", planned 0 items, and The King's Ransom Times review
// (published 21:00Z) sat as a paywall stub until a manual run at 13:26Z next day. Same class: Cloud 9,
// The Jungle Book, Fourteen Again. A per-run cap (GAP_RECOVERY_RUN_CEILING) replaces the daily count.
const WINDOW_RUN_CEILING = 20;
/** Child env for one window driver run: per-run accept cap (an explicit operator value wins), no paid fetch. Pure. */
function windowDriverEnv(env = process.env) {
  const own = String(env.GAP_RECOVERY_RUN_CEILING || '').trim();
  return {
    ...env,
    TIME_BUDGET_MIN: env.TIME_BUDGET_MIN || '15',
    GAP_RECOVERY_DISABLE_PAID: '1',
    GAP_RECOVERY_RUN_CEILING: /^\d+$/.test(own) ? own : String(WINDOW_RUN_CEILING),
  };
}

module.exports = { WINDOW_RUN_CEILING, windowDriverEnv, CATEGORY_MARKET, REGION_MARKET, NIGHTLY_GUARD_MARGIN_MIN, subscriberOutletsFor, outletHomeMarket, loadRegistry, selectOpeningWindowShows, gapCandidateShows, selectRecentGapShows, readOpenGaps, selectTickShows, driverArgsFor, inNightlyWindow, runWouldReachNightly, WINDOW_DAYS };
