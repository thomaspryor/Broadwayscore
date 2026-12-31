'use strict';
/**
 * Opening-window mode for scripts/outlet-listing-poller.js (BRO-7051).
 *
 * The daily poller found a Theater Pizzazz review 18h late because it runs once a day.
 * Opening-window mode runs every 3h but only for shows 0-3 days past opening (London 0-7), only for
 * outlets that review those shows' markets, and only through free feeds / listing pages.
 * No SERP, and paid page fetches are capped per run.
 *
 * Pure functions only (no I/O) so tests require() the real filters.
 */

const { hasExcerpt } = require('./excerpt-fields');
const { toDateMs } = require('./date-utils');
const { getRegionalCountry } = require('./market-label');

const WINDOW_DAYS_PAST = 3;
// BRO-7401: Off-West End reviews come later than a press-night lane. Over 1,975 Off-West End reviews
// since 2026-06, 81% were published within 3 days of opening and 92% within 7; Everything Theatre's
// Dogstar review (opened 2026-11-09) went up on day 5, after this window had closed, and the
// aggregator-gap sweep found it first. Off-West End shows stay in the window for 7 days.
// BRO-8828: West End reviews lag the same way (1,641 since 2026-06-15: 80% within 3 days, 92% within 7), but West End still
// had the 3-day default. West End Best Friend posted Monument (opened 2026-12-09) at 07:33 UTC on 2026-12-13, day 4: the
// 08:27 and 10:45 window runs read the item and dropped it, and the sweep filed it at 11:09. FEED_LATE_DAYS below (BRO-8125)
// now matches such an item too, but only if another show got the outlet read that run. Days 4-7 keep its page check
// (PAGE_CHECK_AFTER_DAYS).
const WINDOW_DAYS_BY_CATEGORY = Object.freeze({ 'off-west-end': 7, 'west-end': 7 });
const DAY_MS = 24 * 60 * 60 * 1000;
// BRO-7574: outlets that publish well after press night. One Minute Critic posted The Visitors 5
// days after opening (The Heart and Slanted Floors the day after), past the 0-3 day window, so the
// sweep found them first. These outlets are matched against shows up to N days past opening.
// BRO-8035: LondonTheatre1 posts late and in bursts (106 reviews since 2026-05: 94% within 3 days, the rest to
// +12). Lives of Others and The Moth were both posted 2026-11-02 ~00:10 UTC, between the daily poller's runs
// (16:56 on 11-01, 20:33 on 11-02), so the sweep found them first; The Bridge (posted 11-04 14:14) was the same.
// The 3-hourly window poller (2026-11-06) now covers the 0-3/0-7 day cases (West End 0-7 since BRO-8828); this
// 10-day window covers a London review posted on day 8-10. Same 10-day window as One Minute Critic.
// BRO-7402: Front Row Center posts late too. Of 229 reviews of shows opened since 2025-06, 58% went up
// within 3 days of opening, 85% within 10 (median day 2, p90 day 12). Tristan & Yseult (+4d) and
// Wuthering Heights (opened 2026-11-19, reviewed 11-24, +5d) fell past the 3-day window and the sweep found them.
// BRO-7436: Lighting & Sound America posts late. Of 117 NYC reviews of shows opened since 2025-06, 58% went up
// within 3 days of opening, 80% within 10, 85% within 14 (median day 1, p75 day 6, p90 day 12). Its RSS holds only
// the latest publishing day and the daily poller runs at 6am ET, before that day's posts, so a day-4+ review was read
// by no feed run: Other Bodies (opened 2026-11-23, posted 12-02, +9d) and The Visitors (11-09, posted 11-19, +10d)
// came in by the sweep or a later gather.
// Theater Scene (cousin, same class): 260 reviews since 2025-06, median day 8, p75 day 15. Its feed reaches back ~18
// days so the daily run reads it, but up to a day late: The Morbs, Parcel from America, Tristan & Yseult and 2:22 A
// Ghost Story were all found by the sweep 2.6-6.4 days after press night, past the 0-3 day window.
// BRO-9079: The Stage posts late too. Of 447 reviews of shows opened since 2025-06, 79% went up within 3 days of opening,
// 93% within 10. The Lives of Others (West End, press night 10-29, reviewed 11-02, +4d) fell past the 3-day West End window
// and the audit sweep found it. (BRO-8828 made that window 7 days; this entry now covers days 8-10.)
// BRO-8125: the NYT too. Of 219 reviews of shows opened since 2025-06, 87% went up within 3 days of opening, 96% within 10.
// Spring Awakening (opened 2026-12-13, posted 12-17 10:02 UTC): the 10:37 and 13:05 window runs read the NYT feed with the
// review in it, but the show had left the 3-day pool, and the sweep filed it at 15:08. Same class: The Lives of Others
// (+4d), Blue Man Group (+6d), Now You See Me Live (+7d).
// BRO-9900: OpeningNight.Online reviews few shows, so the reviewed-this-market gate would rarely read it; listed here it is
// read whenever a late-window show exists (Rowling In It was posted 4 days after opening).
const LATE_PUBLISHER_WINDOW_DAYS = { nytimes: 10, thestage: 10, 'one-minute-critic': 10, londontheatre1: 10, 'front-row-center': 10, 'lighting-and-sound-america': 14, 'theater-scene': 14, openingnight: 7 };
// BRO-8125 cousins: every other outlet's feed is read each run anyway, so its items are also matched against shows up to
// 7 days past opening. 7 first-pass misses in 2026-11-12..12-18 at 7 other outlets (Culture Sauce, TheaterMania,
// The Spy in the Stalls, ...) were posted on days 4-7. Shows past the normal window (lateOnlyShowIds) are always
// page-confirmed, at every outlet: a title match alone, enough on days 0-3, files nothing for them. Those checks have their
// own LATE_PAGE_CHECKS_PER_RUN budget, so they never use up press night's; over it, the item waits for the next run. Which
// outlets are read still depends on the normal window alone (windowDaysFor, windowRunOutlets): these shows start no extra feed reads.
// Since BRO-8828 this only adds Broadway and Off-Broadway shows: both London markets' normal window is already 7 days.
const FEED_LATE_DAYS = 7;
// BRO-9201: West End days 4-7 start outlet reads (WINDOW_DAYS_BY_CATEGORY) but are still page-checked on the late budget:
// a title match alone would file "Why X is extending" news, and their checks would use up press night's.
const PAGE_CHECK_AFTER_DAYS = Object.freeze({ 'west-end': WINDOW_DAYS_PAST });
const LATE_PAGE_CHECKS_PER_RUN = 3; // of the run's paid cap (DEFAULT_MAX_PAID), at most
// Markets with a press night. Tours and regional stops have none (BRO-4724).
const WINDOW_CATEGORIES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);
const WINDOW_STRATEGIES = new Set(['rss', 'sitemap', 'listing-html', 'wp-api']);
const DEFAULT_MAX_PAID = 15;
// Worst-case price per paid fetch (Bright Data unlocker, ~$1.50/1k; Scrapingdog is 5-15x cheaper).
const WORST_CASE_USD_PER_PAID_CALL = 0.0015;

function utcDay(d) {
  const t = Date.parse(d);
  return Number.isFinite(t) ? Math.floor(t / DAY_MS) : null;
}

/** Days past opening a show of this category stays in the window. */
function windowDaysFor(category) {
  return WINDOW_DAYS_BY_CATEGORY[category] ?? WINDOW_DAYS_PAST;
}

// BRO-7401: a running show with no openingDate yet (press night not in shows.json) still has a press
// night somewhere after previews start. The Ugly One (Arcola, previews 2026-11-17) had openingDate null
// until after 2026-11-21 08:56 UTC, so the 01:16/02:15/05:22/07:36 window runs left it out of the match
// pool even though they read Everything Theatre's review (posted 2026-11-20 23:40); the sweep found it at
// 07:57. Such a show stays in the window from previews start for (p90 previews-to-press-night gap per
// market, 2026 shows.json: OWE 10, WE 17, OB 19, BW 30) plus the market's normal window. (West End: 17 + 7 = 24 days since BRO-8828.)
const UNDATED_PRESS_NIGHT_DAYS = Object.freeze({ 'off-west-end': 10, 'west-end': 17, 'off-broadway': 19, broadway: 30 });
const UNDATED_STATUSES = new Set(['previews', 'open']);

// Markets where openingDate == previewsStartDate is common (2026-06..12 openings: Off-Broadway 73 of 275, Off-West End
// 49 of 213; West End 8 of 74, Broadway 0 of 32). On the West End equal dates stay a real press night.
// BRO-8749: Broadway too. That count read the dates after they were corrected: Now You See Me Live carried openingDate
// 2026-11-11 (its first preview) until 11-19 while its press night was 11-16, so from 11-15 it was past the 3-day window
// and the 11-18 20:35 and 11-19 02:37 UTC runs read Front Row Center's review and dropped it. No Broadway show of the
// 16 opened 2026-06..12 truly opened on its first preview, so the longer allowance costs nothing there.
const PLACEHOLDER_DATE_CATEGORIES = new Set(['off-west-end', 'off-broadway', 'broadway']);

/** UTC day the window counts from, and the extra days it allows: openingDate, else (running, undated) previewsStartDate.
 *  BRO-7471: an openingDate equal to previewsStartDate is read as undated. It is usually the previews date
 *  copied in as a placeholder: Nine Night (Kiln, previews 2026-11-12, press night 2026-11-20) carried
 *  openingDate 2026-11-12 on 2026-11-23, so the window runs after its WhatsOnStage review went up (14:23)
 *  left it out of the pool and the sweep filed it at 17:19. A show that really opens on its first night
 *  keeps the same start day and only gets the undated allowance on top. */
function windowAnchor(s) {
  const d = utcDay(s.openingDate);
  const placeholder = d !== null && PLACEHOLDER_DATE_CATEGORIES.has(s.category) && s.previewsStartDate && utcDay(s.previewsStartDate) === d;
  if (d !== null && !(placeholder && UNDATED_STATUSES.has(s.status))) return { day: d, extra: 0 };
  if (!UNDATED_STATUSES.has(s.status)) return null;
  const p = utcDay(s.previewsStartDate);
  return p === null ? null : { day: p, extra: UNDATED_PRESS_NIGHT_DAYS[s.category] ?? WINDOW_DAYS_PAST };
}

// BRO-8190: a running show whose stored openingDate is still a few days AHEAD is in the window too. The stored
// date is often the announced one and lags a press night that moved earlier: Spring Awakening (Off-Broadway)
// carried openingDate 2026-12-17 on 2026-12-14 while its press night was 12-13, so every window run that day
// left it out of the match pool although they read TheaterMania's review (posted 15:00 UTC); a hand ingest
// filed it at 16:19. The daily run already matches every previewing show, so this adds no new kind of match.
// Known limit: titleOnlyAtOpening (outlet-listing-helpers.js) still refuses a title-only page dated >1 day before the
// stored openingDate; widening it would let preview features confirm as reviews. Credit or venue matches work.
const EARLY_PRESS_NIGHT_DAYS = 4;

/** Shows whose openingDate is 0..N UTC days ago, N = windowDaysFor(category) unless maxDaysPast is
 *  given (status-independent: a press night can pass while status is still "previews" or "upcoming").
 *  A previewing/open show with no openingDate counts from previewsStartDate (see windowAnchor), and
 *  one whose openingDate is up to EARLY_PRESS_NIGHT_DAYS ahead counts as well. */
function selectWindowShows(allShows, now = Date.now(), { maxDaysPast = null } = {}) {
  const today = Math.floor(now / DAY_MS);
  return allShows.filter((s) => {
    if (!WINDOW_CATEGORIES.has(s.category)) return false;
    const a = windowAnchor(s);
    if (a === null) return false;
    const limit = (maxDaysPast ?? windowDaysFor(s.category)) + a.extra;
    const ahead = a.day - today;
    // Only a real stored press night (extra 0): an undated show counts from previews start, which must have come.
    if (ahead > 0) return a.extra === 0 && UNDATED_STATUSES.has(s.status) && ahead <= EARLY_PRESS_NIGHT_DAYS;
    return today - a.day <= limit;
  });
}

/** Shows inside the longest late-publisher window (superset of selectWindowShows). */
const LATE_WINDOW_MAX_DAYS = Math.max(WINDOW_DAYS_PAST, ...Object.values(WINDOW_DAYS_BY_CATEGORY), ...Object.values(LATE_PUBLISHER_WINDOW_DAYS));
function selectLateWindowShows(allShows, now = Date.now()) {
  return selectWindowShows(allShows, now, { maxDaysPast: LATE_WINDOW_MAX_DAYS });
}

// BRO-7402: shows that closed within this many days before the poller's lookback cutoff stay matchable.
const RECENTLY_CLOSED_GRACE_DAYS = 14;

/**
 * Closed shows whose run ended recently enough that a review in the lookback can still be about them.
 * Front Row Center reviewed Wuthering Heights (Off-Broadway, ran 2026-11-19 to 11-22) on 11-24; the daily
 * poller matched feed items only against open/previews shows, read the item and dropped it, and the sweep
 * found it a day later. 4 of FRC's reviews since 2025-06 were posted after the show closed.
 */
function selectRecentlyClosedShows(allShows, cutoff, { market = null, graceDays = RECENTLY_CLOSED_GRACE_DAYS } = {}) {
  const t = cutoff instanceof Date ? cutoff.getTime() : Date.parse(cutoff);
  if (!Number.isFinite(t)) return [];
  const since = new Date(t - graceDays * DAY_MS).toISOString().slice(0, 10);
  return allShows.filter((s) => s.status === 'closed' && (s.closingDate || '') >= since
    && (!market || s.category === market || s.market === market));
}

/** Daily (non-window) feed pool: running shows plus recently closed ones (see selectRecentlyClosedShows). */
function dailyFeedPool(activeShows, allShows, cutoff, opts = {}) {
  const ids = new Set(activeShows.map((s) => s.id));
  return [...activeShows, ...selectRecentlyClosedShows(allShows, cutoff, opts).filter((s) => !ids.has(s.id))];
}

const foldTitle = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

const marketOf = (s) => (s && (s.market || s.category)) || '';

/**
 * Whether a match on a closed show may be filed (daily pool: recently closed; window pool: any status).
 * Refused when the item has no publish date (an undated archive article cannot be placed after the run),
 * when it predates the run by more than a week, or when a running show of the same title in the same
 * market exists (a transfer or revival: the review is about the running one). Open/previews shows pass.
 */
function closedShowMatchOk(show, { liveShows = [], publishDate = null } = {}) {
  if (!show || show.status !== 'closed') return true;
  const pub = toDateMs(publishDate);
  if (!Number.isFinite(pub)) return false;
  const start = Date.parse(show.previewsStartDate || show.openingDate || '');
  if (Number.isFinite(start) && pub < start - 7 * DAY_MS) return false;
  const title = foldTitle(show.title);
  const market = marketOf(show);
  if (title && liveShows.some((o) => o.id !== show.id && marketOf(o) === market && foldTitle(o.title) === title)) return false;
  return true;
}

/**
 * BRO-9286: an item that names a running show's title and never the closed show's longer title ("Lear review, Yard
 * Theatre" against Sheffield's closed "King Lear") is about the running show, in the same country. Lear reviews were
 * filed on the closed Crucible King Lear (no closing date on file, so its window never ended) and a session moved
 * them by hand (Dec 6). The item's own words decide: an item naming "Romeo and Juliet" keeps the closed Romeo and
 * Juliet even though "& Juliet" is running, as does "Six Degrees of Separation" against SIX. No item text, another
 * country, an announced rival, or a closed title not containing the running one: unchanged (closedShowMatchOk and
 * the named-house rule still decide).
 */
function yieldClosedToRunningRelated(matches, { text = '', log = null } = {}) {
  if (!Array.isArray(matches) || matches.length < 2) return matches;
  const said = ` ${foldTitle(text)} `;
  if (!said.trim()) return matches;
  const { showCountry } = require('./prior-run-market');
  const pad = (t) => ` ${foldTitle(t)} `;
  const yieldsTo = (closed, running) => {
    const c = pad(closed.title), r = pad(running.title);
    return c.trim() !== '' && r.trim() !== '' && c !== r && c.includes(r) && said.includes(r) && !said.includes(c);
  };
  // Running means open or in previews: an announced or undated entry is no evidence the item is about it.
  const live = matches.filter((s) => s && (s.status === 'open' || s.status === 'previews'));
  if (!live.length) return matches;
  return matches.filter((s) => {
    if (!s || s.status !== 'closed') return true;
    const c = showCountry(s);
    const rival = c && live.find((o) => showCountry(o) === c && yieldsTo(s, o));
    if (rival && typeof log === 'function') log(`  [closed-yield] ${s.id} yields to running ${rival.id}`);
    return !rival;
  });
}

/** Late-publisher outlets with a free window strategy, to poll whenever any late-window show exists. */
function lateOutletsToPoll(lateShows, outletStrategyConfig, wpApiConfig, skipOutlets = new Set()) {
  if (!lateShows.length) return [];
  return Object.keys(LATE_PUBLISHER_WINDOW_DAYS)
    .filter((id) => !skipOutlets.has(id) && windowStrategyFor(id, outletStrategyConfig, wpApiConfig));
}

/** Shows an outlet's items are matched against in window mode: FEED_LATE_DAYS past opening, or the outlet's own longer window. */
function poolForOutlet(outletId, windowShows, lateShows, now = Date.now()) {
  const days = LATE_PUBLISHER_WINDOW_DAYS[outletId];
  if (days) return selectWindowShows(lateShows, now, { maxDaysPast: Math.max(days, ...Object.values(WINDOW_DAYS_BY_CATEGORY)) });
  const have = new Set(windowShows.map((s) => s.id));
  return [...windowShows, ...selectWindowShows(lateShows, now, { maxDaysPast: FEED_LATE_DAYS }).filter((s) => !have.has(s.id))];
}

/** In its category's normal window, but past the days when a title match alone is enough (PAGE_CHECK_AFTER_DAYS). */
function pastPageCheckDay(s, now) {
  return s.category in PAGE_CHECK_AFTER_DAYS && selectWindowShows([s], now, { maxDaysPast: PAGE_CHECK_AFTER_DAYS[s.category] }).length === 0;
}

/** Ids in an outlet's pool that are there only through FEED_LATE_DAYS, or past PAGE_CHECK_AFTER_DAYS: page checks on their own budget (LATE_PAGE_CHECKS_PER_RUN). */
function lateOnlyShowIds(outletId, windowShows, pool, now = Date.now()) {
  if (LATE_PUBLISHER_WINDOW_DAYS[outletId]) return new Set();
  const have = new Set(windowShows.map((s) => s.id));
  return new Set(pool.filter((s) => !have.has(s.id) || pastPageCheckDay(s, now)).map((s) => s.id));
}

/** How an outlet is polled in window mode: its configured strategy, or null (skip: SERP-only). */
function windowStrategyFor(outletId, outletStrategyConfig, wpApiConfig) {
  if (wpApiConfig[outletId]) return 'wp-api';
  const sc = outletStrategyConfig[outletId];
  return sc && WINDOW_STRATEGIES.has(sc.strategy) ? sc.strategy : null;
}

/** BRO-8126: shows a config's items may be filed under. `markets` lists show categories; none listed = every show. */
function poolForMarkets(pool, markets) {
  if (!Array.isArray(markets)) return pool;
  // BRO-9246: `regional` holds UK and Australian houses too; a list with no London category takes US ones only.
  const london = markets.some((m) => m === 'west-end' || m === 'off-west-end');
  return pool.filter((s) => markets.includes(s.category) && (london || s.category !== 'regional' || getRegionalCountry(s.venue) === 'US'));
}

/**
 * Outlets to poll: free-strategy outlets with >= minShowCount distinct reviewed shows, in the
 * last lookbackDays, in the same market(s) as the window shows. Returns {outlets, skippedSerp}.
 */
function selectWindowOutlets({ windowShows, allShows, allReviews, outletStrategyConfig, wpApiConfig, skipOutlets, now = Date.now(), minShowCount = 2, lookbackDays = 120 }) {
  const markets = new Set(windowShows.map((s) => s.category));
  if (markets.size === 0) return { outlets: [], skippedSerp: [] };
  const servesWindow = (id) => poolForMarkets(windowShows, (wpApiConfig[id] || outletStrategyConfig[id] || {}).markets).length > 0;
  const cutoff = now - lookbackDays * DAY_MS;
  const recent = new Set();
  for (const s of allShows) {
    if (!markets.has(s.category)) continue;
    const t = Date.parse(s.openingDate || s.previewsStartDate || '');
    if (Number.isFinite(t) && t >= cutoff) recent.add(s.id);
  }
  const perOutlet = {};
  for (const r of allReviews) {
    if (!r.outletId || skipOutlets.has(r.outletId) || !recent.has(r.showId)) continue;
    (perOutlet[r.outletId] = perOutlet[r.outletId] || new Set()).add(r.showId);
  }
  const outlets = [];
  const skippedSerp = [];
  const configured = new Set([...Object.keys(outletStrategyConfig), ...Object.keys(wpApiConfig)]);
  for (const [id, set] of Object.entries(perOutlet).sort((a, b) => b[1].size - a[1].size)) {
    if (set.size < minShowCount || !servesWindow(id)) continue;
    if (windowStrategyFor(id, outletStrategyConfig, wpApiConfig)) outlets.push(id);
    else skippedSerp.push(id);
  }
  // Configured free-strategy outlets with a small count still count when they reviewed this market at all.
  for (const id of configured) {
    if (outlets.includes(id) || skipOutlets.has(id) || !perOutlet[id] || !servesWindow(id)) continue;
    if (windowStrategyFor(id, outletStrategyConfig, wpApiConfig)) outlets.push(id);
  }
  return { outlets, skippedSerp };
}

/**
 * Outlets one window-mode run polls when no --outlets list is pinned (BRO-7574: the hourly tick uses this too):
 * selectWindowOutlets for the normal window (windowDaysFor) plus the late publishers for their longer window. minShowCount 5 is
 * the CLI default, which window mode reads as 2.
 */
function windowRunOutlets({ windowShows, lateShows = [], allShows, allReviews, outletStrategyConfig, wpApiConfig, skipOutlets = new Set(), minShowCount = 5, now = Date.now() }) {
  const select = (shows) => selectWindowOutlets({
    windowShows: shows, allShows, allReviews, outletStrategyConfig, wpApiConfig, skipOutlets, now,
    minShowCount: Number.isFinite(minShowCount) && minShowCount !== 5 ? minShowCount : 2,
  });
  // BRO-9201: the days 0-3 outlets, then the late publishers, then outlets read only for a day 4-7 West End show, so the
  // added reads get the paid cap last.
  const sel = select(windowShows.filter((s) => !pastPageCheckDay(s, now)));
  const wide = select(windowShows);
  const late = lateOutletsToPoll(lateShows, outletStrategyConfig, wpApiConfig, skipOutlets);
  return { outlets: [...new Set([...sel.outlets, ...late, ...wide.outlets])], skippedSerp: wide.skippedSerp };
}

/** Paid-fetch budget shared by every paid call in a run. attempt() is true while budget remains. */
// BRO-8190: the window workflow is a full run every 3h plus a free hourly tick, and GitHub drops most of both ticks,
// so cron-redispatch replaces them hourly. A replacement is the tick it stands in for: the first run of a 3h UTC slot
// is full (paid fetches, collect dispatch), any later re-dispatch in that slot is free (--max-paid 0, collects only
// when it filed a stub). Without this every hourly replacement was a full paid run with up to 3 aggressive collects.
const FULL_RUN_SLOT_HOURS = 3;
/** 'free' or 'full' for a window run. otherRunsInSlot: earlier runs in the current 3h UTC slot that completed the
 *  workflow's "Full paid pass" step (free ticks and failed runs excluded) (null when the lookup failed: full, never miss the paid pass). Hand-dispatched runs keep their inputs (full). */
function windowRunMode({ schedule = '', redispatched = false, otherRunsInSlot = null } = {}) {
  if (/^\d+ \* \* \* \*$/.test(String(schedule || '').trim()) && !redispatched) return 'free';
  if (redispatched && Number.isFinite(otherRunsInSlot) && otherRunsInSlot > 0) return 'free';
  return 'full';
}
function fullRunSlotStart(now = Date.now()) {
  const h = FULL_RUN_SLOT_HOURS * 60 * 60 * 1000;
  return new Date(Math.floor(now / h) * h).toISOString();
}

function createPaidBudget(max = DEFAULT_MAX_PAID) {
  const b = { max, used: 0, refused: 0 };
  b.attempt = () => {
    if (b.used >= b.max) { b.refused++; return false; }
    b.used++;
    return true;
  };
  return b;
}

/** Projected monthly worst-case spend. activeRunsPerMonth = 3h runs that have in-window shows. */
function projectMonthlyCost({ paidPerRun, activeRunsPerMonth, usdPerCall = WORST_CASE_USD_PER_PAID_CALL }) {
  const calls = paidPerRun * activeRunsPerMonth;
  return { calls, usd: Math.round(calls * usdPerCall * 100) / 100 };
}

const MULTI_SHOW_NOT_FOUND = 'multi_show_section_not_found';

/**
 * A review-text record that still needs its text collected (mirrors collect-we-ob-reviews'
 * remaining count) AND that the collector would actually attempt. A show_filter run bypasses the
 * collector's own retry gate for opening-window shows, so the gate is applied here instead
 * (shouldRetryFetch: 6h cooldown + 3/5-try limit from the failed-fetches ledger), which bounds
 * the paid re-fetches of a dead URL. ctx = { show, ledgerEntry, shouldRetryFetch }.
 */
function needsCollection(r, ctx = {}) {
  if (!r || typeof r !== 'object') return false;
  if (r.assignedScore || r.duplicateOf || r.wrongShow || r.wrongProduction || r.wrongAttribution
      || r.contentTier === 'invalid' || r.isRoundupArticle || r.rejectionReason) return false;
  if (r.fetchDiscoveryAbandoned === true || r.fabricatedEntry === true) return false;
  if (r.incompleteReason === 'permanently_unavailable' || r.incompleteReason === MULTI_SHOW_NOT_FOUND) return false;
  const hasText = r.fullText || hasExcerpt(r);
  if (hasText || typeof r.url !== 'string' || !r.url.startsWith('http')) return false;
  if (ctx.ledgerEntry && typeof ctx.shouldRetryFetch === 'function') {
    return !!ctx.shouldRetryFetch(ctx.show || null, r, ctx.ledgerEntry).shouldRetry;
  }
  return true;
}

/**
 * Window show ids with collectable records, most pending first, at most `limit`.
 * recordsByShow: {showId: [record]}; ledger: {reviewId: failed-fetches entry}.
 */
function showsNeedingCollection(windowShows, recordsByShow, limit = 3, { ledger = {}, shouldRetryFetch } = {}) {
  return windowShows
    .map((s) => ({
      id: s.id,
      n: (recordsByShow[s.id] || []).filter((r) => needsCollection(r, { show: s, ledgerEntry: r && ledger[r.reviewId], shouldRetryFetch })).length,
    }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((x) => x.id);
}

/**
 * BRO-7402: show ids that already have a collect-review-texts run queued or running, read from the run
 * titles ("Collect Review Texts — a,b", collect-review-texts.yml run-name). runs: gh run list JSON
 * [{displayTitle, status}]. A run without a show list (scheduled, unfiltered) names no show.
 */
const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
function activeCollectShowIds(runs) {
  const out = new Set();
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r || !ACTIVE_RUN_STATUSES.has(r.status)) continue;
    const m = String(r.displayTitle || '').match(/^Collect Review Texts \u2014 (.+)$/);
    if (!m) continue;
    for (const id of m[1].split(',')) if (id.trim()) out.add(id.trim());
  }
  return out;
}

module.exports = {
  yieldClosedToRunningRelated,
  needsCollection, showsNeedingCollection, activeCollectShowIds,
  WINDOW_DAYS_PAST, WINDOW_DAYS_BY_CATEGORY, windowDaysFor, WINDOW_CATEGORIES, WINDOW_STRATEGIES, DEFAULT_MAX_PAID, WORST_CASE_USD_PER_PAID_CALL,
  selectWindowShows, selectLateWindowShows, windowRunMode, fullRunSlotStart, FULL_RUN_SLOT_HOURS, LATE_WINDOW_MAX_DAYS, windowAnchor, UNDATED_PRESS_NIGHT_DAYS, EARLY_PRESS_NIGHT_DAYS, lateOutletsToPoll, poolForOutlet, lateOnlyShowIds, FEED_LATE_DAYS, LATE_PAGE_CHECKS_PER_RUN, LATE_PUBLISHER_WINDOW_DAYS, selectRecentlyClosedShows, dailyFeedPool, closedShowMatchOk, RECENTLY_CLOSED_GRACE_DAYS, windowStrategyFor, poolForMarkets, selectWindowOutlets, windowRunOutlets, createPaidBudget, projectMonthlyCost,
};
