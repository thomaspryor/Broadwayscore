const { ibdbUrlRejectReason } = require('./ibdb-year-guard');

// Pure decision for backfill-cast.js's empty-result branch.
// Tested by tests/unit/cast-tombstone.test.mjs.
//
// When a lookupIBDBCast result has no Opening Night Cast, the backfill must
// decide whether to write an empty "tombstone" file (which permanently blocks
// re-scraping, since default runs skip shows that already have a cast file).
//
// A wrong-production IBDB page (productionMismatch) is not a genuine empty either:
// the right production may exist later, so never lock the show out (BRO-5809).
// Tombstone ONLY a genuine empty — a page that loaded and parsed fine but whose
// production has no cast on IBDB. NEVER tombstone a transient scrape failure
// (page didn't load / wasn't HTML / didn't parse / network error): that would
// turn one bad scrape into a permanently-empty show. Hamilton lost its entire
// cast this way on 2026-06-24 (a transient miss was tombstoned, then skipped on
// every subsequent run until a forced re-scrape).
// Nor may an empty answer replace a cast we already show: a source does not un-list an opening-night cast, so the lookup
// is what went wrong (Dec 30 2026: the weekly refresh emptied MJ's 21 names over a title spelling). A cast that
// belongs to another run leaves through shouldPurgeWrongProduction, never here.
function hasCast(castFile) {
  return !!castFile && [castFile.openingNightCast, castFile.currentCast].some((c) => Array.isArray(c) && c.length > 0);
}
/** Did the lookup bring a cast worth writing? A page listing only its current cast counts, but never over a stored opening-night cast. */
function lookupBringsCast(result, stored = null) {
  if (!result || !result.found || !hasCast(result)) return false;
  const obc = (f) => !!f && Array.isArray(f.openingNightCast) && f.openingNightCast.length > 0;
  return obc(result) || !obc(stored);
}
function shouldTombstone(result, existingCast = null) {
  if (hasCast(existingCast)) return false;
  return !(result && (result.fetchFailed || result.productionMismatch));
}

// A wrong-production result for a show that ALREADY stores that production (a cast file on disk
// or show.ibdbUrl set) means bad data is in. Leaving it ("will retry next run") re-asserts it
// forever: wanted-2022 kept a 1928 cast file and ibdbUrl through every weekly run. Pure decision
// for backfill-cast.js; MAX_WRONG_PRODUCTION_PURGES caps one run so a guard regression cannot
// delete the library.
const MAX_WRONG_PRODUCTION_PURGES = 5;
const PURGE_REASONS = new Set(['predates-show', 'no-production-id', 'opened-on-another-date']);
// Purges only on the production-id or full-opening-date rejection (never the softer year check, which can be wrong
// about a correct stored url) and only when the rejected url IS the one stored on the show or in
// its cast file, so a search that stumbles on an old run cannot delete a correct cast.
function shouldPurgeWrongProduction(result, show, hasCastFile, purgedSoFar = 0, castFileUrl = null) {
  if (!result || !result.productionMismatch || !show) return false;
  if (!PURGE_REASONS.has(result.rejectReason)) return false;
  if (!show.ibdbUrl && !hasCastFile) return false;
  const stored = [show.ibdbUrl, castFileUrl].filter(Boolean);
  if (!result.rejectedUrl || !stored.includes(result.rejectedUrl)) return false;
  return purgedSoFar < MAX_WRONG_PRODUCTION_PURGES;
}

// Mass-wipe circuit breaker for --force backfill runs. A scraper regression
// that makes every fetch look like a genuine empty (the exact Cloudflare
// class above) would otherwise go unnoticed one show at a time. Trips when the
// share of stored casts that came back empty this run crosses `threshold`; the
// caller stops and goes red (stored casts are never overwritten, see above) (task #712, wiped 29-30 shows twice: Jul 29
// and again Aug 5 when the fix hadn't landed yet).
function shouldAbortMassWipe(populatedBefore, wipedCount, threshold = 0.3) {
  if (!populatedBefore || populatedBefore <= 0) return false;
  return (wipedCount / populatedBefore) > threshold;
}

// IBDB <title> reads "The Imaginary Invalid – Broadway Play – 1967 Revival | IBDB".
// A stored ibdbUrl skips title validation, so a URL pointing at an earlier
// production of the same title silently imports THAT cast (BRO-4171: the 2026
// Roundabout revival got the 1967 cast — Denholm Elliott et al.).
function parseIbdbProductionYear(docTitle) {
  const m = /\b((?:18|19|20)\d{2})\s+(?:Revival|Original|Production)\b/i.exec(docTitle || '');
  return m ? parseInt(m[1], 10) : null;
}

// The page body's own "Opening Date Nov 08, 1928" (same label ibdb-dates.js trusts). Original-run
// <title>s carry no year, so this is the only year signal for a same-title original (wanted-2022).
function parseIbdbOpeningYear(bodyText) {
  const m = /Opening Date\s*[A-Z][a-z]{2,8}\s+\d{1,2},\s*((?:18|19|20)\d{2})/.exec(bodyText || '');
  return m ? parseInt(m[1], 10) : null;
}

/** The page's own "Opening Date Nov 08, 1928" as YYYY-MM-DD, or null. */
function parseIbdbOpeningDate(bodyText) {
  const m = /Opening Date\s*([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),\s*((?:18|19|20)\d{2})/.exec(bodyText || '');
  const mon = m ? 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3 + 1 : 0;
  return Number.isInteger(mon) && mon > 0 ? `${m[3]}-${String(mon).padStart(2, '0')}-${m[2].padStart(2, '0')}` : null;
}

// True only when both years are known and the IBDB production is more than a
// year away from the show's opening year (tryout/previews straddle New Year).
function isProductionYearMismatch(productionYear, openingYear) {
  if (!productionYear || !openingYear) return false;
  return Math.abs(productionYear - openingYear) > 1;
}

// Announced shows have no openingDate, so the year check above never fired and
// a stored/searched IBDB URL for an earlier run supplied that cast (BRO-5809:
// private-lives-2025 carried the 1948 Tallulah Bankhead cast). Fall back to the
// previews year, then to the year the show id carries ("-2025").
function expectedOpeningYear(show) {
  if (!show) return null;
  for (const d of [show.openingDate, show.previewsStartDate]) {
    const m = /^((?:18|19|20)\d{2})/.exec(d || '');
    if (m) return parseInt(m[1], 10);
  }
  // id year is only trusted while the show has not opened (ids of long runners drift from their dates)
  if (show.status && show.status !== 'announced' && show.status !== 'upcoming') return null;
  const idm = /-((?:19|20)\d{2})$/.exec(show.id || '');
  return idm ? parseInt(idm[1], 10) : null;
}

// Why a data/cast file may NOT be copied onto its show, or null when it may.
// 'year-mismatch': IBDB production year is more than a year off the show's year.
// 'unverified-ibdb': an IBDB-sourced file for a show that has not opened and
// whose file records no production year, so nothing proves which run it is.
function castFileMismatchReason(castData, show) {
  if (!castData || !show) return null;
  const expected = expectedOpeningYear(show);
  if (isProductionYearMismatch(castData.productionYear, expected)) return 'year-mismatch';
  const unopened = !show.openingDate && (show.status === 'announced' || show.status === 'upcoming' || !show.status);
  if (unopened && castData.ibdbUrl && !castData.productionYear) return 'unverified-ibdb';
  // An original-run IBDB <title> carries no year, so productionYear can be null and the year check
  // above passes. The url's production id still proves an older run (wanted-2022 / 1928 play).
  if (castData.ibdbUrl && ibdbUrlRejectReason(show, castData.ibdbUrl) === 'predates-show') return 'old-production-id';
  return null;
}

// An empty tombstone on an open/previews show whose openingDate has passed is a coverage gap
// the daily health check counts (BRO-7479: Wanted opened 2026-11-08, tombstoned 11-11 before IBDB
// listed the cast, then skipped by every default run until the weekly --force pass). The default
// (non-force) pass retries such tombstones once they are RETRY_MS old, so a late IBDB listing is
// picked up within a day instead of a week. Pre-opening previews keep the weekly cadence.
// TOMBSTONE_RETRY_WINDOW_DAYS only sets how long the health row stays quiet meanwhile.
// Shows whose performers are anonymous/rotating (no individually credited cast on IBDB or
// elsewhere), so an empty cast is permanent and correct, not a coverage gap (BRO-7665: Blue Man
// Group's IBDB page has no cast section; the weekly --force pass can never fill it).
const CAST_NOT_APPLICABLE_SHOW_IDS = new Set([
  'blue-man-group-a-new-holiday-surprise-2026',
]);
const TOMBSTONE_RETRY_WINDOW_DAYS = 7;
const TOMBSTONE_RETRY_MS = 20 * 60 * 60 * 1000;
/** Empty tombstone written before the show had an IBDB page, which it has now (#1192). */
function ibdbPageAppearedSinceTombstone(castFile, show) {
  if (!castFile || !show) return false;
  if (Array.isArray(castFile.openingNightCast) && castFile.openingNightCast.length > 0) return false;
  return !castFile.ibdbUrl && !!show.ibdbUrl;
}

// One bad bulk run (2026-02-19) stamped 37 closed Broadway shows "no cast" though IBDB lists one, and
// nothing looked again: retries covered running shows only (BRO-10182). A closed show with an IBDB page
// is asked again twice a year.
const CLOSED_RETRY_MS = 180 * 864e5;
function closedTombstoneIsStale(castFile, show, now = Date.now()) {
  if (!castFile || !show || show.status !== 'closed' || !show.ibdbUrl) return false;
  if (CAST_NOT_APPLICABLE_SHOW_IDS.has(show.id)) return false;
  if (Array.isArray(castFile.openingNightCast) && castFile.openingNightCast.length > 0) return false;
  const at = Date.parse(castFile.scrapedAt);
  return !Number.isFinite(at) || now - at >= CLOSED_RETRY_MS;
}

/** The show's IBDB link was corrected after this cast was read, so the cast is another run's (BRO-10182). */
function castReadFromAnotherPage(castFile, show) {
  return !!(castFile && show && castFile.ibdbUrl && show.ibdbUrl && castFile.ibdbUrl !== show.ibdbUrl);
}

/** One answer for "ask IBDB again although a cast file exists", for shows no longer or not yet running. */
function castFileNeedsReread(castFile, show, now = Date.now()) {
  return castReadFromAnotherPage(castFile, show) || ibdbPageAppearedSinceTombstone(castFile, show) || closedTombstoneIsStale(castFile, show, now);
}

/** In previews with an opening date still ahead: IBDB lists the cast at opening. No date set = not exempt, so a stale status cannot hide a gap. */
function isPreOpening(show, today) {
  return show.status === 'previews' && !!show.openingDate && show.openingDate > today;
}
/** Opened at most TOMBSTONE_RETRY_WINDOW_DAYS ago: IBDB may still be about to list the cast. */
function inOpeningWindow(show, today) {
  return !!show.openingDate && show.openingDate <= today &&
    today <= new Date(Date.parse(show.openingDate) + TOMBSTONE_RETRY_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
}

function shouldRetryTombstone(castFile, show, now = Date.now()) {
  if (!castFile || !show) return false;
  if (castReadFromAnotherPage(castFile, show)) return true;
  if (CAST_NOT_APPLICABLE_SHOW_IDS.has(show.id)) return false;
  if (Array.isArray(castFile.openingNightCast) && castFile.openingNightCast.length > 0) return false;
  // A source appeared after the empty scrape: the tombstone was written with no IBDB page
  // (ibdbUrl null) and the show has one now. Retry once regardless of status/opening date
  // (IBDB sometimes posts the opening-night cast months early). One-shot: the rescrape
  // stamps ibdbUrl into the file, so a still-empty page is not retried again.
  if (castFileNeedsReread(castFile, show, now)) return true;
  if (show.status !== 'open' && show.status !== 'previews') return false;
  const today = new Date(now).toISOString().slice(0, 10);
  if (isPreOpening(show, today)) return false;
  // Whatever the health row reports, the daily pass must try (BRO-7504). Until Dec 31 2026 it gave up 7 days after
  // opening, so an emptied long-runner (MJ, opened 2022) was reported every morning and repaired by nobody until the
  // weekly run. Cost per listed show per day: one page (plus one search when it has no IBDB link), until its cast
  // is found or, for a show with no credited cast, it goes on CAST_NOT_APPLICABLE_SHOW_IDS. A page that lists a current cast is not a gap, so it waits for the weekly run.
  if (!inOpeningWindow(show, today) && hasCast(castFile)) return false;
  const at = Date.parse(castFile.scrapedAt);
  return !Number.isFinite(at) || now - at >= TOMBSTONE_RETRY_MS;
}

// Single definition of "cast coverage state" for an open/previews Broadway show, shared by the
// health check ("Sync: cast coverage") and tested against backfill-cast.js's default-pass
// selection (BRO-7504: three cards, BRO-5819/7473/7479, each the health row counting a state the
// repair job had not yet reached or never would). States:
//   ok          cast populated
//   not-applicable  anonymous performers by design (CAST_NOT_APPLICABLE_SHOW_IDS) - never a gap
//   pre-opening no cast expected yet (IBDB lags) - never a gap
//   missing     no file; the daily missing-file pass repairs it
//   retrying    empty tombstone inside the retry window; the daily pass is still repairing it,
//               so it is NOT reported (automation in flight, same rule as BRO-7472)
//   exhausted   empty tombstone past the retry window, or not retried for 48h: reported, and still
//               retried by every daily pass, so the row never lists a show no repair is trying
function classifyCastCoverage(show, castFile, now = Date.now()) {
  if (show && CAST_NOT_APPLICABLE_SHOW_IDS.has(show.id)) return 'not-applicable';
  const today = new Date(now).toISOString().slice(0, 10);
  if (isPreOpening(show, today)) return 'pre-opening';
  if (castFile === null || castFile === undefined) return 'missing';
  if (hasCast(castFile)) return 'ok'; // the page lists either section
  if (!(inOpeningWindow(show, today) && (show.status === 'open' || show.status === 'previews'))) return 'exhausted';
  // Grace only while the daily job is demonstrably retrying: a tombstone older than 48h that is
  // still empty means the job is failing/disabled or IBDB still has nothing, so report it.
  // The 48h clock starts at the LATER of the scrape and the opening date: a tombstone written
  // during previews (weeks old by opening night) is not retried until the show opens, so measuring
  // from the scrape alone reported it as exhausted on opening day, before the daily retry had run
  // even once (BRO-7665: Blue Man Group, tombstoned 2026-09-24, row fired on its 11-17 opening).
  const at = Date.parse(castFile.scrapedAt);
  if (!Number.isFinite(at)) return 'retrying';
  const since = Math.max(at, Date.parse(show.openingDate));
  return now - since > 48 * 3600e3 ? 'exhausted' : 'retrying';
}

module.exports = {
  hasCast, lookupBringsCast,
  parseIbdbOpeningDate, castFileNeedsReread,
  ibdbPageAppearedSinceTombstone, classifyCastCoverage, CAST_NOT_APPLICABLE_SHOW_IDS, shouldRetryTombstone, TOMBSTONE_RETRY_MS, TOMBSTONE_RETRY_WINDOW_DAYS,
  shouldTombstone, shouldAbortMassWipe, shouldPurgeWrongProduction, MAX_WRONG_PRODUCTION_PURGES, parseIbdbProductionYear, parseIbdbOpeningYear, isProductionYearMismatch,
  expectedOpeningYear, castFileMismatchReason,
};
