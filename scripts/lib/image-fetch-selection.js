/**
 * Row selection for fetch-show-images-auto.js after the mode filters
 * (--show=, open/previews default) have run. Lives here so tests can
 * require() it: the fetcher runs main() at load.
 *
 * - --missing: drop closed rows unless includeClosed, then keep rows missing
 *   a poster or thumbnail on disk, plus (BRO-8657) a non-tour row that opens
 *   within HERO_LEAD_DAYS and has no hero on disk. Inter Alia reached its
 *   2026-12-01 opening with no banner: it had a poster and thumbnail since
 *   April, so every Mon/Thu --missing sweep skipped it, and only the T-1
 *   readiness check (a WARN) noticed.
 * - every mode: skip rows marked noReliableArt (BRO-5022) unless retryNoArt.
 *   That includes --show= batches, which is how the imageless self-heal
 *   dispatches; without this the self-heal refilled a blanked row with the
 *   next wrong hit within hours. A marker on a running or upcoming row with a TodayTix
 *   id lapses after a week (no-reliable-art.js), so launch art is not hidden for good.
 */

const { partitionNoReliableArt } = require('./no-reliable-art');
const { isTourShow } = require('./tour-family');

// The Mon/Thu sweep sees an upcoming show at least five times in this window.
const HERO_LEAD_DAYS = 21;
// The opening-night markets (lane, broadcast). Fringe rows (40+ a month) would
// slow the sweep and re-fetch posters nobody curated for a banner few see.
const HERO_CATEGORIES = new Set(['broadway', 'west-end']);

/** BRO-8657: an upcoming Broadway or West End row (not closed) opening within the lead window with no hero on disk. Pure. */
function needsPreOpeningHero(show, { imageOnDisk, now = Date.now(), leadDays = HERO_LEAD_DAYS } = {}) {
  if (!show || show.status === 'closed' || isTourShow(show) || !HERO_CATEGORIES.has(show.category)) return false;
  const opens = Date.parse(show.openingDate || '');
  if (!Number.isFinite(opens)) return false;
  const DAY = 86400000;
  // Opening day counts through opening night in New York or London: the date parses as UTC midnight, and a one-day
  // window would end at 7pm New York time, before the reviews and the opening-night email (BRO-8657 review).
  if (opens + 2 * DAY <= now || opens - now > leadDays * DAY) return false;
  return !imageOnDisk(show.images?.hero);
}

function selectShowsToFetch(shows, { onlyMissing = false, includeClosed = false, retryNoArt = false, imageOnDisk, log = () => {}, now = Date.now() } = {}) {
  let out = shows || [];
  const heroOnly = new Set();
  if (onlyMissing) {
    // Closed shows are excluded by default: there are 2000+ and most will
    // never have images online (3+ hours instead of ~25 min). --include-closed
    // is for explicit historical backfill runs.
    if (!includeClosed) {
      const before = out.length;
      out = out.filter(s => s.status !== 'closed');
      log(`Excluding ${before - out.length} closed shows (use --include-closed to override)`);
    }
    // imageOnDisk() is the shared predicate (scripts/lib/show-images.js): a path
    // in shows.json counts only when the file exists AND is not a known
    // placeholder (the-gin-game-2026 phantom-path class, 2026-07-31).
    const hasBoth = (s) => imageOnDisk(s.images?.poster) && imageOnDisk(s.images?.thumbnail);
    out = out.filter(s => {
      if (!hasBoth(s)) return true;
      if (!needsPreOpeningHero(s, { imageOnDisk, now })) return false;
      heroOnly.add(s.id); // picked for the hero alone: its poster and thumbnail stay as they are (restrictToHero)
      return true;
    });
    log(`Processing only shows with missing images: ${out.length}`);
  }
  let skippedNoArt = [];
  if (!retryNoArt) {
    const { kept, skipped } = partitionNoReliableArt(out, now);
    if (skipped.length) {
      log(`Skipping ${skipped.length} show(s) marked noReliableArt (use --retry-no-art to search them again): ${skipped.slice(0, 10).map(s => s.id).join(', ')}${skipped.length > 10 ? ', ...' : ''}`);
    }
    out = kept;
    skippedNoArt = skipped;
  }
  return { shows: out, skippedNoArt, heroOnly };
}

/**
 * BRO-8657 review: a row the --missing sweep picked only for its hero keeps the poster and thumbnail it already has
 * on disk; the fetch may fill the hero and nothing else (the full fetch otherwise replaces a curated poster with
 * whatever it finds). Mutates `images`; `discard(staged, format)` drops a staged candidate file. Pure otherwise.
 */
function restrictToHero(show, images, { discard = () => false } = {}) {
  for (const format of ['poster', 'thumbnail']) {
    const existing = show && show.images && show.images[format];
    if (!existing || images[format] === existing) continue;
    images[format] = existing;
    if (discard(images._staged, format) && images._fileSources) delete images._fileSources[format];
  }
  return images;
}

/**
 * May this row take art from the TodayTix catalogue API? The API lists only
 * productions on sale now, so for a row that closed long ago a title match is
 * by definition another production (BRO-5080 sample: Hairspray 2002 got the
 * 2021 London Coliseum art, Bonnie & Clyde 2011 the 2023 Garrick art, Lennon
 * 2005 a tribute concert). Running, upcoming and recently closed rows only.
 */
const TODAYTIX_RECENT_CLOSE_DAYS = 120;
function todaytixApiArtEligible(show, now = Date.now()) {
  if (!show) return false;
  if (show.status !== 'closed') return true;
  const closed = Date.parse(show.closingDate || '');
  if (Number.isNaN(closed)) return false;
  return now - closed <= TODAYTIX_RECENT_CLOSE_DAYS * 86400000;
}

module.exports = { selectShowsToFetch, restrictToHero, todaytixApiArtEligible, TODAYTIX_RECENT_CLOSE_DAYS, needsPreOpeningHero, HERO_LEAD_DAYS };
