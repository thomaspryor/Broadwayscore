'use strict';

const { getSyndicationConfig, marketPrimacyOverride } = require('./syndication-pairs');

/**
 * S4-T1 — Per-outlet review cadence + heartbeat.
 *
 * "Is this outlet dead?" needs a market-activity-aware answer, not a raw
 * calendar-day silence check: Broadway goes through genuine lulls (weeks with
 * zero new openings) where EVERY outlet, including NYT, is silent — that's
 * not an outlet failure. So silence is measured against the market's own
 * pulse (the most recent scored T1 review in that market), not wall-clock
 * "now". An outlet whose last review sits close to the market pulse is
 * healthy even if the pulse itself is old; an outlet that trails the pulse by
 * more than 2x its own historical cadence (floored at 45 days, to avoid
 * flapping on naturally low-cadence outlets like out-of-town critics) is red.
 */

const SEASONAL_FLOOR_DAYS = 45;
const RED_MULTIPLIER = 2;

/**
 * BRO-7758 (second pass): calendar silence alone can't tell a SELECTIVE outlet
 * from a broken one. thresholdDays comes from the outlet's LIFETIME median
 * gap, so an outlet that used to review everything (THR: 399 Broadway reviews,
 * 4 in 2026) keeps a 45d threshold after it turns selective, and every normal
 * gap between its reviews goes red. That fed "BSC Daily: outlet-heartbeat red
 * flags" cards BRO-5435/6698/7447/7656/7667/9235, each closed by a manual
 * baseline ack that expires 90 days later.
 *
 * So each red row also gets a coverage test: of the market's openings in the
 * year up to its last review (a show's first scored T1 review = its opening),
 * what share did this outlet review (p)? Since its last review, how many openings has it
 * missed? Missing k in a row has chance (1-p)^k; below MISS_PROBABILITY the
 * silence is surprising. A high-coverage outlet (NY Post, p~0.9) is surprising
 * after 3 misses, so a real extractor break still alerts; THR (p~0.1) needs
 * ~66. The calendar rule still has to fire too, so this only removes alerts.
 */
const COVERAGE_WINDOW_DAYS = 365;
// 0.1%, not 1% (third pass, replayed on real reviews 2026-07-27..12-28): ~60
// pairs are judged every week, so 1% kept flagging outlets that then resumed by
// themselves (timeout, thewrap, sunday-times). At 0.1% those three go quiet and
// every real stop (dailybeast, observer, broadwaynews) still alerts the same week.
const MISS_PROBABILITY = 0.001;
const MIN_WINDOW_OPENINGS = 5;

/**
 * Openings an outlet with coverage rate p must miss in a row before that is
 * surprising (chance < MISS_PROBABILITY). null when p is unmeasurable.
 */
function missesNeededForCoverage(p) {
  if (!(p > 0)) return null;
  if (p >= 1) return 1;
  return Math.max(1, Math.ceil(Math.log(MISS_PROBABILITY) / Math.log(1 - p)));
}

/**
 * @param {object} opts
 * @param {Set<string>} opts.coveredShowIds shows this outlet reviewed in this market (incl. syndication credit)
 * @param {Map<string,string>} opts.openings showId -> opening date (first scored T1 review) for this market
 * @param {string} opts.lastReviewDate the outlet's last review in this market
 * @returns {{coverageRate:number|null, windowOpenings:number, missedOpenings:number, missesNeeded:number|null}}
 *
 * The coverage window is the year ending at the outlet's LAST review, never
 * the pulse: a window that included the silence would dilute p with the very
 * outage being judged, so a broken outlet's miss budget would grow as fast as
 * its misses and the alert would clear itself (ship-check, all 3 reviewers).
 * Anchored here, p is fixed while the outlet is silent and missedOpenings only
 * grows, so a row turns loud once and stays loud (no quiet/loud flapping).
 * p is Laplace-smoothed ((covered+1)/(window+2)): a small or zero sample leans
 * toward alerting, never toward an unbounded miss budget.
 */
function coverageStats({ coveredShowIds, openings, lastReviewDate }) {
  const lastMs = toMs(lastReviewDate);
  let windowOpenings = 0;
  let windowCovered = 0;
  let missedOpenings = 0;
  for (const [showId, date] of openings) {
    const ms = toMs(date);
    if (ms == null || lastMs == null) continue;
    const covered = coveredShowIds.has(showId);
    if (ms <= lastMs && ms > lastMs - COVERAGE_WINDOW_DAYS * 86400000) {
      windowOpenings++;
      if (covered) windowCovered++;
    }
    if (ms > lastMs && !covered) missedOpenings++;
  }
  const coverageRate = windowOpenings >= MIN_WINDOW_OPENINGS ? (windowCovered + 1) / (windowOpenings + 2) : null;
  return {
    coverageRate: coverageRate == null ? null : Math.round(coverageRate * 1000) / 1000,
    windowOpenings,
    missedOpenings,
    missesNeeded: coverageRate == null ? null : missesNeededForCoverage(coverageRate),
  };
}

function toMs(d) {
  const ms = Date.parse(d);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Median gap (days) between consecutive dates. Needs >=2 dates to return a
 * number; fewer means "not enough history to judge cadence."
 * @param {string[]} sortedIsoDates ascending
 * @returns {number|null}
 */
function medianGapDays(sortedIsoDates) {
  const gaps = [];
  for (let i = 1; i < sortedIsoDates.length; i++) {
    const a = toMs(sortedIsoDates[i - 1]);
    const b = toMs(sortedIsoDates[i]);
    if (a == null || b == null) continue;
    const d = (b - a) / 86400000;
    if (d >= 0) gaps.push(d);
  }
  if (!gaps.length) return null;
  gaps.sort((x, y) => x - y);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
}

/**
 * The market's activity pulse: the most recent scored-review date among
 * tier-1 outlets in that market. Used as the "now" an individual outlet's
 * silence is measured against, so a market-wide lull doesn't false-flag
 * every outlet simultaneously.
 * @param {string[]} tier1IsoDatesInMarket unsorted scored-review dates from
 *   ALL tier-1 outlets in one market
 * @returns {string|null} the latest ISO date, or null if no tier-1 history
 */
function marketPulseDate(tier1IsoDatesInMarket) {
  let latest = null;
  for (const d of tier1IsoDatesInMarket) {
    const ms = toMs(d);
    if (ms == null) continue;
    if (latest == null || ms > toMs(latest)) latest = d;
  }
  return latest;
}

/**
 * Classify one (outlet, market) cadence row.
 * @param {object} opts
 * @param {string[]} opts.outletDates scored-review ISO dates for this outlet+market (any order)
 * @param {string|null} opts.marketPulseIso market pulse date (see marketPulseDate); null falls back to nowMs
 * @param {number} opts.nowMs
 * @returns {{status:'red'|'green'|'unknown', reason?:string, medianGapDays?:number,
 *            thresholdDays?:number, silentDays?:number, lastReviewDate?:string}}
 */
function classifyOutletCadence({ outletDates, marketPulseIso, nowMs }) {
  if (!outletDates || !outletDates.length) return { status: 'unknown', reason: 'no-history' };
  const sorted = [...outletDates].filter((d) => toMs(d) != null).sort();
  if (!sorted.length) return { status: 'unknown', reason: 'no-history' };
  const lastReviewDate = sorted[sorted.length - 1];
  const median = medianGapDays(sorted);
  const referenceMs = marketPulseIso ? toMs(marketPulseIso) : nowMs;
  const silentDays = ((referenceMs != null ? referenceMs : nowMs) - toMs(lastReviewDate)) / 86400000;
  if (median == null) {
    return { status: 'unknown', reason: 'insufficient-history', lastReviewDate, silentDays };
  }
  const thresholdDays = Math.max(RED_MULTIPLIER * median, SEASONAL_FLOOR_DAYS);
  return {
    status: silentDays > thresholdDays ? 'red' : 'green',
    medianGapDays: Math.round(median * 10) / 10,
    thresholdDays: Math.round(thresholdDays * 10) / 10,
    silentDays: Math.round(silentDays * 10) / 10,
    lastReviewDate,
  };
}

/**
 * Full report: every (outlet, market) row with >=1 scored review ever
 * (including known syndicated primary reviews credited to secondaries with
 * at least two of their own dated, scored reviews in that market), for
 * outlets at or below `maxTier` (default T1+T2 — the plan's "outlet
 * heartbeat" explicitly covers Newsday, a T2 outlet, per card #280).
 *
 * @param {Array<object>} reviews reviews.json reviews array/values (raw records)
 * @param {object} outlets registry.outlets map
 * @param {object} [opts]
 * @param {(showId:string)=>string} [opts.marketOf] showId -> market key; defaults to a
 *   passthrough expecting reviews already carry a `.market` field
 * @param {number} [opts.maxTier=2]
 * @param {number} [opts.nowMs=Date.now()]
 * @returns {Array<{outletId, market, status, ...}>}
 */
function buildCadenceReport(reviews, outlets, opts = {}) {
  const { marketOf, maxTier = 2, nowMs = Date.now() } = opts;
  const withMarket = reviews
    .filter((r) => r.assignedScore != null && r.publishDate && r.outletId)
    .map((r) => ({ ...r, market: marketOf ? marketOf(r.showId) : r.market }))
    .filter((r) => r.market);

  // Market pulse per market, from tier-1 outlets only.
  const pulseByMarket = {};
  const t1DatesByMarket = {};
  for (const r of withMarket) {
    const o = outlets[r.outletId];
    if (!o || o.tier !== 1) continue;
    (t1DatesByMarket[r.market] = t1DatesByMarket[r.market] || []).push(r.publishDate);
  }
  for (const [market, dates] of Object.entries(t1DatesByMarket)) {
    pulseByMarket[market] = marketPulseDate(dates);
  }

  // Group dates by (outletId, market) for outlets within the tier ceiling.
  const groups = new Map(); // key `${outletId}::${market}` -> dates[]
  const showsByGroup = new Map(); // same key -> Set of showIds (BRO-7758 coverage test)
  function addDate(r, outletId) {
    const o = outlets[outletId];
    if (!o || !o.tier || o.tier > maxTier) return;
    const key = `${outletId}::${r.market}`;
    if (!groups.has(key)) { groups.set(key, []); showsByGroup.set(key, new Set()); }
    groups.get(key).push(r.publishDate);
    if (r.showId) showsByGroup.get(key).add(r.showId);
  }

  // BRO-7758: each market's openings = a show's first scored T1 review date.
  const openingsByMarket = {};
  for (const r of withMarket) {
    const o = outlets[r.outletId];
    if (!o || o.tier !== 1 || !r.showId || toMs(r.publishDate) == null) continue;
    const m = (openingsByMarket[r.market] = openingsByMarket[r.market] || new Map());
    const prev = m.get(r.showId);
    if (!prev || toMs(r.publishDate) < toMs(prev)) m.set(r.showId, r.publishDate);
  }
  for (const r of withMarket) addDate(r, r.outletId);
  const establishedCadences = new Set(
    [...groups].filter(([, dates]) => dates.filter(d => toMs(d) != null).length >= 2)
      .map(([key]) => key),
  );

  // Rebuild suppresses secondary copies to avoid scoring an article twice.
  // For heartbeat only, the explicit critic/outlet pairs still supply activity
  // to each secondary. Keep the primary market pulse and original reviews intact.
  // Require the secondary's own market history first: a few syndicated critics
  // stopping does not establish that the secondary outlet itself has gone silent.
  // If the scored secondary survived rebuild, prefer its own publication date
  // and do not add another cadence event for the same show and critic.
  const articleKey = (r, outletId) => JSON.stringify([
    outletId, r.market, r.showId || r.publishDate, String(r.criticName || '').toLowerCase().trim(),
  ]);
  const credited = new Set(withMarket.map(r => articleKey(r, r.outletId)));
  for (const r of withMarket) {
    // BRO-7957: on a market-primacy show the surviving original is the override's primary (Daily News), not the default
    // one; either surviving copy credits the other outlet's heartbeat.
    const override = marketPrimacyOverride(r.criticName, { category: r.market, openingDate: r.publishDate });
    const base = getSyndicationConfig(r.criticName);
    const config = override && r.outletId === override.primary ? override : base;
    if (!config || r.outletId !== config.primary) continue;
    for (const outletId of config.secondary) {
      if (!establishedCadences.has(`${outletId}::${r.market}`)) continue;
      const key = articleKey(r, outletId);
      if (credited.has(key)) continue;
      addDate(r, outletId);
      credited.add(key);
    }
  }

  const rows = [];
  for (const [key, dates] of groups) {
    const [outletId, market] = key.split('::');
    const cls = classifyOutletCadence({
      outletDates: dates,
      marketPulseIso: pulseByMarket[market] || null,
      nowMs,
    });
    const row = { outletId, market, tier: outlets[outletId].tier, reviewCount: dates.length, ...cls };
    if (cls.status === 'red' && openingsByMarket[market]) {
      Object.assign(row, coverageStats({
        coveredShowIds: showsByGroup.get(key),
        openings: openingsByMarket[market],
        lastReviewDate: cls.lastReviewDate,
      }));
    }
    rows.push(row);
  }
  return rows;
}

module.exports = {
  medianGapDays,
  marketPulseDate,
  classifyOutletCadence,
  buildCadenceReport,
  coverageStats,
  missesNeededForCoverage,
  SEASONAL_FLOOR_DAYS,
  MISS_PROBABILITY,
  RED_MULTIPLIER,
};
