/**
 * opening-signal.js — review-driven "this show has opened" signal.
 *
 * Root cause this addresses (rodeo / the-last-man / small, 2026-06):
 * update-show-status.js only flips previews→open when `openingDate` is set
 * (Check 2) or when ShowScore reports "open" (requires a ShowScore URL).
 * A show with `openingDate: null` and no ShowScore URL stays in `previews`
 * forever — even after a full slate of scored reviews lands — and the site's
 * `showTBD` gate (src/app/show/[slug]/page.tsx) then suppresses its score.
 *
 * The reviews themselves are ground-truth that a show opened: critics review
 * on/after press night, not during previews. So once a show in previews/upcoming
 * has accumulated ENOUGH reviews TO DISPLAY A SCORE, it has demonstrably opened
 * and should be flipped — independent of openingDate or ShowScore.
 *
 * The "enough to display a score" test MUST match the site exactly, or we flip a
 * show to `open` (labelling it "Now Playing", fabricating an openingDate) while
 * the score is still gated as TBD — the original symptom, inverted. So this file
 * ports `reviewsRemainingForScore` from src/config/score-buckets.ts verbatim,
 * including the T3-only (+2) penalty. The constants are mirrored below; the
 * colocated test pins both the constants AND the T3-only logic. If you change the
 * thresholds in score-buckets.ts, change them here too.
 */

// Mirror of the MIN_REVIEWS_FOR_SCORE* / T3_ONLY_EXTRA_REVIEWS constants in
// src/config/score-buckets.ts.
const { foldDiacritics } = require('./title-match');

const MIN_REVIEWS_BY_CATEGORY = {
  broadway: 5,
  'off-broadway': 3,
  'off-off-broadway': 3,
  'west-end': 5,
  'off-west-end': 3,
  regional: 3,
};
const MIN_REVIEWS_DEFAULT = 5;
const MIN_REVIEWS_CURATED_HISTORICAL = 4;
const T3_ONLY_EXTRA_REVIEWS = 2;

// Statuses that should auto-flip to 'open' once the review signal fires.
//
// 'announced' is here for the date-less discovery class (BRO-3091,
// tartuffe-remixed-off-west-end-2026 + night-city-off-west-end-2026, found
// 2026-09-13). Discovery creates shows with no openingDate AND no
// previewsStartDate as status='announced', and both routes out of 'announced'
// needed a date the show did not have:
//   - decideAnnouncedPromotion (update-show-status Check 2e) returns
//     action:'none' unless openingDate or previewsStartDate is already set;
//   - this file's review-driven catch-up (Check 2d) skipped 'announced'.
// So a date-less announced show that then collected real, scored reviews was
// stuck in 'announced' permanently — and engine.ts hides reviews AND the score
// for status==='announced', so those reviews were invisible on the site. Both
// shows above had scored reviews in reviews.json and were unreachable.
// promote-ob-venue-candidates.js:336 already documented this exact deadlock.
//
// Safe to include because the signals gate on evidence, not on status: a clean
// reviews.json review with a REACHED press night is positive proof the show
// opened. Speculative future 'announced' entries have no such review, so they
// raise no signal and stay put. openSignalFromDiscovery additionally requires
// previewsStartDate, which this class lacks, so the weakest (uncollected,
// unscrubbed) signal still cannot fire for it.
const PRE_OPEN_STATUSES = new Set(['previews', 'upcoming', 'announced']);

function minReviewsForCategory(category) {
  return MIN_REVIEWS_BY_CATEGORY[category] ?? MIN_REVIEWS_DEFAULT;
}

// Poller candidate-selection window for the stuck-preview backstop (BRO-3138:
// garry-starr-classic-penguins-off-broadway-2026 sat with openingDate=null,
// status='previews' for 6 days after it actually opened, because
// opening-night-poller.yml's auto-discovery filter requires openingDate to be
// set — so discovery never ran, so openSignalFromDiscovery() below never had
// data to backfill openingDate from. Deadlock.
//
// A show enters the backstop once previewsStartDate is old enough that it has
// plausibly opened (MIN), and leaves it once previewsStartDate is old enough
// that a still-missing openingDate is very unlikely to ever resolve from
// review discovery alone (MAX) — past that, an undiscoverable show would
// otherwise re-enter every orchestrator run (5x/day) forever with no exit,
// burning SERP/scrape budget on a show discovery cannot help. MAX mirrors
// audit-opening-dates.js's own OPENING_WINDOW_DAYS=30 "operationally
// relevant" horizon for opening-date drift.
const STUCK_PREVIEWS_POLL_MIN_DAYS = 5;
const STUCK_PREVIEWS_POLL_MAX_DAYS = 30;

/**
 * Is a previews-status show with no openingDate old enough to poll anyway?
 * @param {object} show - shows.json entry
 * @param {Date} now
 * @returns {boolean}
 */
function isStuckPreviewsPollCandidate(show, now) {
  if (!show || show.status !== 'previews' || show.openingDate) return false;
  if (!show.previewsStartDate) return false;
  const previewsStart = new Date(show.previewsStartDate);
  if (Number.isNaN(previewsStart.getTime())) return false;
  const daysSincePreviews = (now.getTime() - previewsStart.getTime()) / 86400000;
  return daysSincePreviews >= STUCK_PREVIEWS_POLL_MIN_DAYS && daysSincePreviews <= STUCK_PREVIEWS_POLL_MAX_DAYS;
}

/**
 * Verbatim port of reviewsRemainingForScore() in src/config/score-buckets.ts.
 * Returns how many more reviews are needed before a score displays (0 = qualifies).
 */
function reviewsRemainingForScore(reviewCount, category, tier1And2Count, isCuratedHistorical) {
  let min = minReviewsForCategory(category);
  // Intentionally NOT isBroadwayCategory(): this is a verbatim port of
  // src/config/score-buckets.ts, which can't import scripts/lib (browser
  // bundle) and inlines the same check — see the file-header comment.
  if (isCuratedHistorical && (!category || category === 'broadway') && (tier1And2Count ?? 0) >= 1) {
    min = MIN_REVIEWS_CURATED_HISTORICAL;
  }
  if (tier1And2Count !== undefined && tier1And2Count === 0) {
    min += T3_ONLY_EXTRA_REVIEWS;
  }
  return Math.max(0, min - reviewCount);
}

/**
 * Build { showId: { count, tier1And2, dates: [YYYY-MM-DD,...] } } from a clean
 * reviews.json review list. reviews.json is the post-rebuild displayed set: every
 * entry has a numeric assignedScore and no wrongProduction/wrongShow/roundup
 * flags, so a raw per-showId count equals the site's displayed review count.
 *
 * @param reviews array of reviews.json entries
 * @param getTier (review) => number|undefined — outlet tier (1/2/3/4). Used to
 *   count T1/T2 reviews, which the score-display threshold needs (T3-only shows
 *   require +2 reviews). Omit and tier1And2 is left undefined (no T3 penalty).
 */
function countByShow(reviews, getTier) {
  const map = {};
  for (const r of reviews) {
    const id = r.showId;
    if (!id) continue;
    if (!map[id]) map[id] = { count: 0, tier1And2: 0, dates: [], dayOutlets: [] };
    map[id].count += 1;
    if (getTier) {
      const t = getTier(r);
      if (t === 1 || t === 2) map[id].tier1And2 += 1;
    }
    const d = r.publishDate || r.date;
    if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) {
      map[id].dates.push(d.slice(0, 10));
      // BRO-8446: who published on that day, so a press wave (2+ outlets) can be told from one review.
      const outlet = isFlaggedNonCoverage(r) ? null : waveKey(r);
      if (outlet) map[id].dayOutlets.push({ date: d.slice(0, 10), outlet });
    }
  }
  return map;
}

/** Stable per-outlet key of a review (outletId, outlet name, or URL host); null when none. */
function outletKey(review) {
  if (!review || typeof review !== 'object') return null;
  let host = null;
  try { host = new URL(review.url).hostname.replace(/^www\./, ''); } catch { /* no host */ }
  return review.outletId || review.outlet || host || null;
}

/**
 * Outlet key for press-wave counting. The URL host wins so the same review keeps one key in
 * reviews.json (outletId "nyt") and the discovery layer (outlet "New York Times"); falls back to
 * outletId/outlet only when there is no URL.
 */
function waveKey(review) {
  if (!review || typeof review !== 'object') return null;
  try { return new URL(review.url).hostname.replace(/^www\./, '').toLowerCase(); } catch { /* no usable url */ }
  const k = review.outletId || review.outlet;
  return k ? String(k).toLowerCase() : null;
}

/** Flags that mean the record is not press coverage of this run (reviews.json is not guaranteed scrubbed). */
function isFlaggedNonCoverage(review) {
  return Boolean(review && (review.wrongProduction || review.wrongShow || review.wrongUrl || review.isNonReview
    || review.isNotReview || review.isRoundupArticle || review.rejectionReason || review.duplicateOf || review.fabricatedEntry));
}

// BRO-8446: one review is not press night (a preview piece or a wrong-production review stamped
// Jungle Book / Fourteen Again / Jack and the Beanstalk days early). A review-derived openingDate
// needs a wave: this many distinct outlets on the same day.
const PRESS_WAVE_MIN_OUTLETS = 2;
// A wave this wide contradicts a stored review-derived date that no wave backs.
const CONTRADICT_MIN_OUTLETS = 3;
const CONTRADICT_MAX_DAYS = 14;
// Sources that mean "a review guessed this"; confirmed sources (ibdb, playbill, a human pin) are never touched.
const REVIEW_DERIVED_SOURCES = new Set(['review-derived-press-night', 'review-open-signal', 'discovery-open-signal', 'roundup-press-night']);

// UK papers carry the review the morning after. London shows with a Theatremonkey press night and a wave: the busiest day
// was the night itself on 2 of 71 and the day after on 63 (BRO-10192, 2026-12-29).
const LONDON = new Set(['west-end', 'off-west-end']);

/** The press night behind the busiest review day: the day before in London, the same day elsewhere. */
function pressNightFromReviewDay(show, day) {
  if (!day || !show || !LONDON.has(show.category)) return day;
  const before = new Date(Date.parse(day) - 86400000);
  const night = before.toISOString().slice(0, 10);
  // London press nights are not on Sundays, and never before the first performance.
  return before.getUTCDay() === 0 || (show.previewsStartDate && night < show.previewsStartDate) ? day : night;
}

/**
 * Press-wave night from [{date, outlet}]: the modal day among days that have at least `minOutlets`
 * distinct outlets (ties break to the earliest). null when no day has a wave.
 */
function pressWaveNight(items, minOutlets = PRESS_WAVE_MIN_OUTLETS) {
  const byDay = new Map();
  for (const it of items || []) {
    if (!it || typeof it.date !== 'string' || !it.outlet) continue;
    if (!byDay.has(it.date)) byDay.set(it.date, new Set());
    byDay.get(it.date).add(it.outlet);
  }
  let best = null;
  let bestN = 0;
  for (const day of [...byDay.keys()].sort()) {
    const n = byDay.get(day).size;
    if (n >= minOutlets && n > bestN) { best = day; bestN = n; }
  }
  return best;
}

/**
 * Estimate press night from a show's review publish dates.
 * Press night is the modal date (most critics review that day); ties break to
 * the earliest. Returns 'YYYY-MM-DD' or null when no usable dates exist.
 * Note: a single early outlet (Talkin' Broadway can publish ~24h pre-opening,
 * CLAUDE.md rule 14) won't win the mode against the press-night cluster. The
 * caller still guards against future dates before writing openingDate.
 */
function estimatePressNight(dates) {
  const valid = (dates || []).filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (valid.length === 0) return null;
  const freq = {};
  for (const d of valid) freq[d] = (freq[d] || 0) + 1;
  let best = null;
  let bestCount = -1;
  for (const d of Object.keys(freq).sort()) {
    // sorted ascending + strict > keeps the earliest date on count ties.
    if (freq[d] > bestCount) {
      bestCount = freq[d];
      best = d;
    }
  }
  return best;
}

/**
 * Review dates that can belong to THIS run: on/after previewsStartDate when it
 * is known. A row can carry an earlier production's reviews (a revival or a
 * new staging of the same title); their dates must not pick the press night.
 */
function runDates(show, dates) {
  const all = dates || [];
  if (!show || !show.previewsStartDate) return all;
  return all.filter((d) => typeof d === 'string' && d.slice(0, 10) >= show.previewsStartDate);
}

/** runDates for [{date, outlet}] items. */
function runDayOutlets(show, items) {
  const all = items || [];
  if (!show || !show.previewsStartDate) return all;
  return all.filter((it) => it && typeof it.date === 'string' && it.date >= show.previewsStartDate);
}

/**
 * True when the row's reviews cannot show THIS run has opened: previews have
 * not started yet, or every dated review predates previews (they belong to an
 * earlier production). Gates the score-threshold arm, which otherwise counts
 * reviews with no date check. BRO-4857: Cursed Child one-part (previews
 * 2026-10-09) flipped open with the 2016 press night as its openingDate.
 * Rows whose reviews are all dateless keep the old count-only behaviour.
 */
function reviewsPredateRun(show, entry, isDateReached) {
  if (!show || !show.previewsStartDate) return false;
  if (!isDateReached(show.previewsStartDate)) return true;
  const dated = (entry && entry.dates ? entry.dates : []).filter((d) => typeof d === 'string' && d.length >= 10);
  return dated.length > 0 && runDates(show, dated).length === 0;
}

/**
 * In previews with a known openingDate that hasn't arrived yet: exactly the
 * state update-show-status Check 2c reverts open -> previews, so a
 * review-driven "it opened" flip (Check 2d) would only oscillate. BRO-4953:
 * four dateless wrong-show reviews (reviewsPredateRun can't judge dateless
 * ones) flipped The Heart to "Now Playing" three weeks before its 2026-10-29
 * opening. A future openingDate with no started previews is left alone: 2c
 * would not revert that flip, and dated reviews may be correcting a stale date.
 */
function openingDateStillAhead(show, isDateReached) {
  return !!(show && show.openingDate && !isDateReached(show.openingDate)
    && show.previewsStartDate && isDateReached(show.previewsStartDate));
}

/**
 * Is this show stuck in a pre-open status despite having a displayable review
 * slate? Returns true when status is previews/upcoming AND the show has enough
 * reviews to display a score by the SAME rule the site uses (reviewsRemaining===0).
 *
 * @param counts { count, tier1And2 } from countByShow(). A bare number is also
 *   accepted for back-compat (treated as count with tier1And2 unknown).
 */
function isStuckInPreviews(show, counts) {
  if (!show || !PRE_OPEN_STATUSES.has(show.status)) return false;
  const count = typeof counts === 'number' ? counts : (counts ? counts.count : 0);
  const tier1And2 = typeof counts === 'number' ? undefined : (counts ? counts.tier1And2 : undefined);
  // A show in previews/upcoming/announced is never a curated-historical import, so pass false.
  return reviewsRemainingForScore(count, show.category, tier1And2, false) === 0;
}

/**
 * Open-signal: a pre-open show that has demonstrably opened because at least one
 * clean critic review landed on/after previews start. Critics review at/after
 * press night, never during previews, so a single dated review in reviews.json
 * (already the wrongProduction/wrongShow/roundup-free displayed set) is positive
 * proof the show opened — a stronger, COUNT-INDEPENDENT signal than the
 * score-display threshold (isStuckInPreviews). This is what unsticks
 * thinly-reviewed-but-open shows: a 2-review Off-Broadway show is genuinely open
 * but will never reach the 3-review score gate, so the count-based flip can never
 * fire for it and it sits in `previews` forever (Label•less, 2026-06).
 *
 * Decoupling note: "open" (a status fact a dated review proves) is distinct from
 * "scoreable" (>= the category score threshold). Flipping here makes the show
 * read "Now Playing"; the site's score gate still withholds the number until the
 * threshold is met — the honest "open, reviews pending" state.
 *
 * Guards:
 *  - Only fires for pre-open statuses.
 *  - Press night (modal review date) must be reached (<= today) — a future date
 *    yields no signal, so Check 2c can't then revert open→previews (oscillation).
 *  - When previewsStartDate is known, the press night must be >= it: a review
 *    predating previews is not press coverage of THIS run (defends against a
 *    stale dated review leaking onto the record), so it raises no signal.
 *
 * @returns {{date: string, source: string}|null} backfill date when signalled.
 */
function openSignalFromReviews(show, entry, isDateReached) {
  if (!show || !PRE_OPEN_STATUSES.has(show.status)) return null;
  const pressNight = estimatePressNight(runDates(show, entry ? entry.dates : []));
  if (!pressNight || !isDateReached(pressNight)) return null;
  return { date: pressNight, source: 'review-open-signal' };
}

/**
 * Choose the openingDate to backfill when flipping a stuck show to open, derived
 * ONLY from the review cluster (press night = modal review date). Returns
 * { date, source } when a past/today press night is derivable, else null.
 *
 * Deliberately does NOT fabricate a date from previewsStartDate when reviews are
 * dateless: previewsStartDate is the previews start, not opening night, and
 * openingDate is surfaced verbatim as "Opened {date}" (src/.../ShowHeroRedesign)
 * and drives opening-night lookback automation. A knowably-early date there is
 * worse than null — the project rule is never fake data (CLAUDE.md). `open` with
 * a null openingDate is an already-tolerated state (validate-data does not flag
 * it; the page simply omits the "Opened" line). The status flip alone unsticks
 * the score, which is the actual fix; the caller logs the rare null case so a
 * real openingDate can be filled later.
 *
 * Only ever returns a past/today date — a future date would let Check 2c revert
 * open→previews (oscillation). `isDateReached` is injected (date <= today) so the
 * lib stays deterministic and testable without touching the clock.
 */
function chooseOpeningDateBackfill(show, dates, isDateReached, dayOutlets) {
  if (!show || show.openingDate) return null;
  // BRO-8446: when outlet data is supplied (every real caller), only a press wave stamps a date.
  // Plain date strings keep the old modal rule for callers that cannot know outlets.
  const pressNight = Array.isArray(dayOutlets)
    ? pressWaveNight(runDayOutlets(show, dayOutlets))
    : estimatePressNight(runDates(show, dates));
  if (pressNight && isDateReached(pressNight)) {
    return { date: pressNightFromReviewDay(show, pressNight), source: 'review-derived-press-night' };
  }
  return null;
}

/**
 * Flags that mean a discovered review file is not press coverage of THIS run.
 * The discovery layer is dirtier than reviews.json — it still holds
 * wrong-production and non-review entries the rebuild would drop — so the
 * discovery-tier signal below has to do the filtering reviews.json got for free.
 */
function isCleanDiscoveredReview(review) {
  if (!review || typeof review !== 'object') return false;
  // Mirrors the exclusion set in scripts/lib/date-plausibility.js:35 — the
  // established "this record's date is not trustworthy" list. isRoundupArticle
  // matters most here: a BWW/Playbill roundup is filed WITH a url and a
  // publishDate, and it is the single most likely thing to be sitting in the
  // folder of a show whose reviews just dropped.
  if (review.wrongProduction || review.wrongShow || review.wrongUrl) return false;
  if (review.isNonReview || review.isNotReview || review.isRoundupArticle) return false;
  if (review.rejectionReason || review.duplicateOf || review.fabricatedEntry) return false;
  return Boolean(review.url);
}

/**
 * Review publish dates from the DISCOVERY layer (data/review-texts/{showId}/),
 * as opposed to countByShow()'s reviews.json (the collected + scored layer).
 *
 * Why both layers exist as signals
 * --------------------------------
 * openSignalFromReviews reads reviews.json, which only contains reviews we
 * successfully fetched AND scored. That makes it useless for the exact failure
 * it was built to catch, because the two are circular: a null openingDate sinks
 * a show to the bottom of the collection queue, nothing gets collected, nothing
 * reaches reviews.json, the open-signal sees zero reviews, openingDate stays
 * null. The Winter's Tale sat in that loop through its own opening night on
 * 2026-08-12 with a dated New York Times review already on disk.
 *
 * Discovery breaks the loop: knowing a critic PUBLISHED is proof the show
 * opened, and we know that the moment we find the URL — one full stage before we
 * fetch the body. Aggregators make this near-certain: Playbill's Verdict and a
 * BWW Review Roundup only exist for a show once its reviews are out.
 *
 * @param files array of parsed review-text JSON objects for one show
 * @param show the show record (previewsStartDate gates out stale prior-run dates)
 * @returns {string[]} YYYY-MM-DD dates, cleaned
 */
function datesFromDiscoveredReviews(files, show) {
  const out = [];
  for (const review of files || []) {
    if (!isCleanDiscoveredReview(review)) continue;
    const d = review.publishDate || review.date;
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(d)) continue;
    const day = d.slice(0, 10);
    // A date before previews began cannot be press coverage of this run — it is
    // a prior production's review that landed in the folder (the 2023 Globe
    // reviews sitting in the-winters-tale-off-broadway-2026 are exactly this).
    if (show && show.previewsStartDate && day < show.previewsStartDate) continue;
    out.push(day);
  }
  return out;
}

/** [{date, outlet}] for clean discovered reviews on/after previews start (BRO-8446: press-wave input). */
function dayOutletsFromDiscoveredReviews(files, show) {
  const out = [];
  for (const review of files || []) {
    if (!isCleanDiscoveredReview(review)) continue;
    const d = review.publishDate || review.date;
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(d)) continue;
    const day = d.slice(0, 10);
    if (show && show.previewsStartDate && day < show.previewsStartDate) continue;
    const outlet = waveKey(review);
    if (outlet) out.push({ date: day, outlet });
  }
  return out;
}

/**
 * Open-signal derived from discovered (not yet collected) reviews.
 *
 * Same guards and same return shape as openSignalFromReviews — pre-open status
 * only, press night must be reached, press night must not predate previews — so
 * callers can treat the two interchangeably. It is strictly a fallback: when
 * reviews.json already carries the show, that stronger signal wins.
 *
 * @returns {{date: string, source: string}|null}
 */
function openSignalFromDiscovery(show, discoveredFiles, isDateReached) {
  if (!show || !PRE_OPEN_STATUSES.has(show.status)) return null;
  // previewsStartDate is REQUIRED here, unlike openSignalFromReviews.
  // That sibling reads reviews.json, which the rebuild has already scrubbed of
  // prior-production entries. The discovery layer has not been scrubbed: it is
  // where the 2023 Shakespeare's Globe reviews live inside the 2026 Winter's
  // Tale folder. previewsStartDate is the only thing separating this run's
  // press coverage from a previous production's, so without it we cannot tell
  // them apart and must not guess — a wrong date here is published verbatim as
  // "Opened {date}" and drives opening-night automation.
  if (!show.previewsStartDate) return null;
  const pressNight = estimatePressNight(datesFromDiscoveredReviews(discoveredFiles, show));
  if (!pressNight || !isDateReached(pressNight)) return null;
  if (pressNight < show.previewsStartDate) return null;
  // BRO-7450: a preview-night write-up is not press night. While the record's
  // ISO openingDate is more than a day after the estimate, do not flip.
  if (/^\d{4}-\d{2}-\d{2}$/.test(show.openingDate || '')) {
    const t = Date.parse(show.openingDate + 'T00:00:00Z');
    if (Number.isFinite(t) && pressNight < new Date(t - 86400000).toISOString().slice(0, 10)) return null;
  }
  return { date: pressNight, source: 'discovery-open-signal' };
}

// BRO-7487: a review cluster this wide, all landing before a stored FUTURE
// openingDate, means the stored date is wrong (a venue's nominal "opening"
// printed after the press performances), not that the reviews are early.
const CLUSTER_MIN_OUTLETS = 3;
const CLUSTER_MIN_EARLY_SHARE = 0.6;
const CLUSTER_EARLY_DAYS = 2;

/**
 * Corrects a stored openingDate that is still AHEAD while 3+ distinct outlets
 * already reviewed the run (the Check 2d suppression in update-show-status.js,
 * `openingDateStillAhead`, used to just log and leave the show "In previews"
 * with its score hidden: the-ripple-the-wave-that-carried-me-home-off-broadway-2026,
 * stored 2026-11-18, seven outlets dated 2026-11-10; confirmed sources such as
 * 'playbill' are never re-dated by the other correctors).
 *
 * Guards: pre-open status; ISO stored date in the future; previews already
 * started and every counted review on/after previewsStartDate (a prior run's
 * coverage cannot count); distinct outlets, a majority of them dated more than
 * CLUSTER_EARLY_DAYS before the stored date; press night (modal date) reached.
 *
 * @param files parsed discovery-layer review JSON for the show
 * @returns {{date, source, reviewDay, outlets, earlyOutlets}|null} reviewDay = the wave's busiest day
 */
function openingDateCorrectionFromCluster(show, files, isDateReached) {
  if (show && show.humanCorrectedOpeningDate) return null; // a date a person set stands (press embargoes, held reviews)
  // previews/upcoming only: 'announced' rows go through blockAnnouncedCatchUp.
  if (!show || (show.status !== 'previews' && show.status !== 'upcoming')) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(show.openingDate || '')) return null;
  if (isDateReached(show.openingDate)) return null;
  if (!show.previewsStartDate || !isDateReached(show.previewsStartDate)) return null;
  const earliestByOutlet = new Map();
  for (const review of files || []) {
    if (!isCleanDiscoveredReview(review)) continue;
    const raw = review.publishDate || review.date;
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(raw)) continue;
    const day = raw.slice(0, 10);
    if (day < show.previewsStartDate) continue;
    const key = outletKey(review);
    if (!key) continue;
    const prev = earliestByOutlet.get(key);
    if (!prev || day < prev) earliestByOutlet.set(key, day);
  }
  const days = [...earliestByOutlet.values()];
  if (days.length < CLUSTER_MIN_OUTLETS) return null;
  const cutoff = new Date(Date.parse(show.openingDate + 'T00:00:00Z') - CLUSTER_EARLY_DAYS * 86400000).toISOString().slice(0, 10);
  const early = days.filter((d) => d < cutoff);
  if (early.length < CLUSTER_MIN_OUTLETS || early.length / days.length < CLUSTER_MIN_EARLY_SHARE) return null;
  const pressNight = estimatePressNight(early);
  if (!pressNight || !isDateReached(pressNight)) return null;
  // Previews-week blog posts scattered over several days must not move a date:
  // the press wave itself has to be 3+ outlets on the same day.
  if (early.filter((d) => d === pressNight).length < CLUSTER_MIN_OUTLETS) return null;
  return { date: pressNightFromReviewDay(show, pressNight), source: 'review-derived-press-night', reviewDay: pressNight, outlets: days.length, earlyOutlets: early.length };
}

/**
 * BRO-9337 (Spring Awakening, BRO-9320): a BroadwayWorld "Review Roundup" article for THIS production
 * is itself proof the show opened: BWW publishes it the morning after press night. When shows.json
 * still holds a later openingDate (or previews status), the poller window, pre-opening guards and
 * dateless-revival holds all key off stale data and hold real reviews. Pure.
 *
 * Evidence: show.bwwRoundupUrl whose slug is a Review Roundup naming this show's title words, ending in a
 * YYYYMMDD publish date that has been reached. Press night = the day before that date.
 * Never overrides a human pin or a confirmed (non review-derived) source.
 *
 * @returns {{date: string, roundupDate: string, source: 'roundup-press-night'}|null}
 */
function openingDateCorrectionFromRoundup(show, isDateReached) {
  if (!show || (show.status !== 'previews' && show.status !== 'upcoming')) return null;
  if (show.humanCorrectedOpeningDate) return null;
  if (typeof show.bwwRoundupUrl !== 'string') return null;
  const m = show.bwwRoundupUrl.replace(/[?#].*$/, '').match(/\/article\/([^/]*review-roundup[^/]*?)-(\d{4})(\d{2})(\d{2})(?:\.html)?\/?$/i);
  if (!m) return null;
  const slugWords = new Set(m[1].toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const words = foldDiacritics(String(show.title || '')).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2);
  if (!words.length || !words.every((w) => slugWords.has(w))) return null; // whole words: AMERICA != AMERICAN
  const roundupDate = `${m[2]}-${m[3]}-${m[4]}`;
  const parsed = Date.parse(roundupDate + 'T00:00:00Z');
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== roundupDate) return null; // 20260230 rolls over
  if (!isDateReached(roundupDate)) return null;
  // Previews must have started (a roundup of an earlier production cannot move this run's date).
  if (!show.previewsStartDate || !isDateReached(show.previewsStartDate)) return null;
  const date = new Date(parsed - 86400000).toISOString().slice(0, 10);
  if (date < show.previewsStartDate) return null;
  const stored = show.openingDate;
  if (stored && /^\d{4}-\d{2}-\d{2}$/.test(stored)) {
    if (stored <= date) return null; // stored date is already at/before press night: nothing is stale
    if (show.openingDateSource && !REVIEW_DERIVED_SOURCES.has(show.openingDateSource)
      && !['broadwayworld-opening-night', 'manual', 'broadway.org', 'todaytix'].includes(show.openingDateSource)) return null;
  }
  return { date, roundupDate, source: 'roundup-press-night' };
}

/** Poller candidate: a pre-open show with a stale/ahead date whose production roundup is already out. */
function isEarlyOpeningPollCandidate(show, now) {
  const reached = (d) => !Number.isNaN(Date.parse(d)) && Date.parse(d) <= now.getTime();
  const fix = openingDateCorrectionFromRoundup(show, reached);
  if (!fix) return false;
  return (now.getTime() - Date.parse(fix.date)) / 86400000 <= 14;
}

/**
 * BRO-8446: fix an openingDate on a show that is already open (or closed) from its press wave.
 * Status-neutral by design: it never flips status, so it cannot count as an opening flip.
 *  - null date + a 2+ outlet wave on one day -> fill it (the single-review flip left it null).
 *  - review-derived date + a 3+ outlet wave on a different day within CONTRADICT_MAX_DAYS, while the stored
 *    day itself has at most one outlet -> move it to the wave day.
 * Confirmed sources and human pins are never touched. Wave days must be reached and on/after previews.
 *
 * @param items [{date, outlet}] from clean reviews of THIS show
 * @returns {{date, kind: 'fill'|'correct', reviewDay, outlets}|null}
 */
function openingDateFixForOpenShow(show, items, isDateReached) {
  if (!show || (show.status !== 'open' && show.status !== 'closed')) return null;
  if (show.humanCorrectedOpeningDate) return null;
  // Without previews start a prior production's reviews cannot be told apart from this run's.
  if (!show.previewsStartDate) return null;
  const inBounds = (d) => !(show.closingDate && /^\d{4}-\d{2}-\d{2}$/.test(show.closingDate) && d > show.closingDate);
  // No hold on recent dates (BRO-9727). A 3-day hold used to keep a Thursday-to-Sunday opening undated
  // until after the Sunday roundup. A fresh date can only make an opening-night DRAFT (the script never
  // sends), and West End ones ride the roundup instead (BRO-9683).
  const run = runDayOutlets(show, items);
  const stored = show.openingDate;
  if (!stored) {
    const date = pressWaveNight(run, PRESS_WAVE_MIN_OUTLETS);
    if (!date || !isDateReached(date) || !inBounds(date)) return null;
    return { date: pressNightFromReviewDay(show, date), kind: 'fill', reviewDay: date, outlets: new Set(run.filter((i) => i.date === date).map((i) => i.outlet)).size };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(stored) || !REVIEW_DERIVED_SOURCES.has(show.openingDateSource)) return null;
  const waveDay = pressWaveNight(run, CONTRADICT_MIN_OUTLETS);
  const date = pressNightFromReviewDay(show, waveDay);
  if (!date || date === stored || !isDateReached(waveDay) || !inBounds(date)) return null;
  const gap = Math.abs(Date.parse(date + 'T00:00:00Z') - Date.parse(stored + 'T00:00:00Z')) / 86400000;
  if (!(gap <= CONTRADICT_MAX_DAYS)) return null;
  // In London the reviews backing the stored night are dated the morning after it: weekend papers must not outvote them.
  const storedOutlets = new Set(run.filter((i) => i.date === stored || pressNightFromReviewDay(show, i.date) === stored).map((i) => i.outlet)).size;
  if (storedOutlets > 1) return null;
  return { date, kind: 'correct', reviewDay: waveDay, outlets: new Set(run.filter((i) => i.date === waveDay).map((i) => i.outlet)).size };
}

/**
 * Find every stuck show. `countMap` is the output of countByShow().
 *
 * A show is stuck when EITHER signal fires:
 *  - 'score-threshold': it already has enough scored reviews to display a score
 *    (isStuckInPreviews) — the original count-based backstop.
 *  - 'open-signal': it has >=1 clean review dated on/after previews start
 *    (openSignalFromReviews) — catches genuinely-open shows below the score gate.
 *
 * `isDateReached` is optional for back-compat: when omitted, only the
 * score-threshold signal is evaluated (open-signal needs the date guard).
 *
 * Returns [{ id, title, category, status, reviewCount, tier1And2, openingDate,
 * pressNight, signal }].
 */
function findStuckPreviews(shows, countMap, isDateReached) {
  const out = [];
  for (const show of shows) {
    const entry = countMap[show.id];
    const scoreThreshold = isStuckInPreviews(show, entry);
    const openSignal = isDateReached
      ? openSignalFromReviews(show, entry, isDateReached)
      : null;
    if (!scoreThreshold && !openSignal) continue;
    out.push({
      id: show.id,
      title: show.title,
      category: show.category,
      status: show.status,
      reviewCount: entry ? entry.count : 0,
      tier1And2: entry ? entry.tier1And2 : 0,
      openingDate: show.openingDate ?? null,
      pressNight: entry ? estimatePressNight(entry.dates) : null,
      signal: scoreThreshold ? 'score-threshold' : 'open-signal',
    });
  }
  return out;
}


/**
 * Should a previews-status show be SKIPPED by an aggregator scraper?
 *
 * "status=previews" only means "not opened" when the show has a FUTURE
 * opening date. With a null or already-passed openingDate the status is
 * simply stale, and skipping it is a deadlock: the scraper drops the roundup
 * that would have supplied the open signal (our-sinatra 2026-09-27 — the BWW
 * /reviews/ landing scan matched it high-confidence and then skipped it).
 *
 * Single rule shared by every aggregator scraper's previews gate so the
 * next one doesn't hand-roll "status === 'previews' → skip" again.
 *
 * @param {object} show
 * @param {string} todayStr - YYYY-MM-DD
 * @param {string|null} [publishedDate] - YYYY-MM-DD(+time) of the roundup/
 *   review, when known. A publish date before previews began means it's
 *   another production's coverage, so we skip.
 * @returns {boolean} true → skip (not opened), false → process
 */
function shouldSkipPreviewsShow(show, todayStr, publishedDate = null) {
  if (!show || show.status !== 'previews') return false;
  if (show.openingDate && show.openingDate > todayStr) return true; // genuinely pre-opening
  if (!show.previewsStartDate || show.previewsStartDate > todayStr) return true; // no run yet
  if (publishedDate && String(publishedDate).slice(0, 10) < show.previewsStartDate) return true;
  return false;
}

module.exports = {
  runDates,
  reviewsPredateRun,
  openingDateStillAhead,
  shouldSkipPreviewsShow,
  MIN_REVIEWS_BY_CATEGORY,
  MIN_REVIEWS_DEFAULT,
  MIN_REVIEWS_CURATED_HISTORICAL,
  T3_ONLY_EXTRA_REVIEWS,
  PRE_OPEN_STATUSES,
  STUCK_PREVIEWS_POLL_MIN_DAYS,
  STUCK_PREVIEWS_POLL_MAX_DAYS,
  isStuckPreviewsPollCandidate,
  minReviewsForCategory,
  reviewsRemainingForScore,
  countByShow,
  estimatePressNight,
  isStuckInPreviews,
  openSignalFromReviews,
  isCleanDiscoveredReview,
  datesFromDiscoveredReviews,
  openSignalFromDiscovery,
  openingDateCorrectionFromCluster,
  openingDateCorrectionFromRoundup,
  isEarlyOpeningPollCandidate,
  CLUSTER_MIN_OUTLETS,
  chooseOpeningDateBackfill,
  outletKey,
  waveKey,
  isFlaggedNonCoverage,
  pressWaveNight,
  pressNightFromReviewDay,
  runDayOutlets,
  dayOutletsFromDiscoveredReviews,
  openingDateFixForOpenShow,
  PRESS_WAVE_MIN_OUTLETS,
  CONTRADICT_MIN_OUTLETS,
  REVIEW_DERIVED_SOURCES,
  findStuckPreviews,
};
