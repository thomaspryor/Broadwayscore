/**
 * showscore-gap-detector.js (BRO-4359): an opened show whose Show Score URL is
 * cached in data/show-score-urls.json but has no Show Score audience source in
 * audience-buzz.json. School Girls opened 2026-09-28 in that state (dead cached
 * URL) and nothing alerted; BRO-4358 made the scraper self-heal, this is the
 * detector for the class.
 */

// 7 days: a clean scrape of a small show with no audience reviews yet also
// leaves showScore null (scrape-show-score-audience.js), so give it time.
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;
// A scrape that ran cleanly (showScoreLastAttempted stamped) and found no score
// is usually a live page with no ratings yet: wait longer before alerting.
const STAMPED_GRACE_MS = 21 * 24 * 60 * 60 * 1000;
const CATEGORIES = new Set(['broadway', 'off-broadway']);
// BRO-7023: a transfer with no NYC Show Score page yet is served London's page at the NYC slug.
// The scraper refuses it on purpose and re-checks every run, so the gap is expected and clears
// itself when the NYC page appears. Quiet only while the scraper keeps confirming that state.
// The marker is refreshed by every real scrape (weekly cron at minimum), so it stays quiet for 9 days.
// The pre-marker fallback (tombstone plus a recent attempt) is a short bridge for old records only.
const UK_WAIT_FRESH_MS = 9 * 24 * 60 * 60 * 1000;
const UK_TOMBSTONE_FRESH_MS = 3 * 24 * 60 * 60 * 1000;

// BRO-7474: the page is live and says "Be the first to review". Nothing to scrape until a
// user rates it; the scraper refreshes showScoreNoRatingsAt every run, so quiet while fresh.
const NO_RATINGS_FRESH_MS = 9 * 24 * 60 * 60 * 1000;
function waitingOnFirstRating(rec, now) {
  const t = Date.parse(rec && rec.showScoreNoRatingsAt);
  return Number.isFinite(t) && now - t <= NO_RATINGS_FRESH_MS;
}

function waitingOnNycPage(rec, now) {
  if (!rec) return false;
  const fresh = (iso, ms) => { const t = Date.parse(iso); return Number.isFinite(t) && now - t <= ms; };
  if (fresh(rec.showScoreUkPageAt, UK_WAIT_FRESH_MS)) return true;
  // Older records: the tombstone the scraper wrote when it cleared London's rating, plus a fresh attempt.
  const tomb = rec.sourcesRemoved && rec.sourcesRemoved.showScore;
  return typeof tomb === 'string' && /UK production page/.test(tomb) && fresh(rec.showScoreLastAttempted, UK_TOMBSTONE_FRESH_MS);
}

/**
 * @param {object[]} shows        shows.json `shows` array
 * @param {object} urls           show-score-urls.json `shows` map (id -> url)
 * @param {object} buzz           audience-buzz.json `shows` map (id -> { sources })
 * @param {number} [now]          epoch ms
 * @param {object} [pageRows]     show-score.json `shows` map (id -> { showScoreUrl, audienceScore })
 * @returns {{id:string,category:string,openingDate:string,url:string,scoreOnPage:number|null}[]}
 */
function findShowScoreGaps(shows, urls, buzz, now = Date.now(), pageRows = {}) {
  const hits = [];
  for (const s of shows || []) {
    if (s.status !== 'open' || !CATEGORIES.has(s.category) || !s.openingDate) continue;
    const opened = Date.parse(s.openingDate);
    if (!Number.isFinite(opened) || now - opened < GRACE_MS) continue;
    const url = urls?.[s.id];
    const scoreOnPage = scoreReadByOtherJob(pageRows?.[s.id], url);
    const stamped = buzz?.[s.id]?.showScoreLastAttempted;
    if (stamped && scoreOnPage == null && now - opened < STAMPED_GRACE_MS) continue;
    // The scraper rejects off-off-broadway pages for non-Off-Broadway shows (isValidShowScorePage); an
    // Off-Broadway show may legitimately sit there (BRO-9256), so it still counts as a gap.
    if (!url || (s.category !== 'off-broadway' && url.includes('/off-off-broadway-shows/'))) continue;
    if (buzz?.[s.id]?.sources?.showScore != null) continue;
    if (waitingOnNycPage(buzz?.[s.id], now)) continue;
    if (waitingOnFirstRating(buzz?.[s.id], now)) continue;
    hits.push({ id: s.id, category: s.category, openingDate: s.openingDate, url, scoreOnPage });
  }
  return hits.sort((a, b) => a.openingDate.localeCompare(b.openingDate));
}

/**
 * BRO-8990: the audience percent extract-show-score-reviews.js read from this same page
 * (show-score.json), or null. When it has one and audience-buzz does not, "no ratings yet" is
 * false: our own page checks refused a good page (The Dead, 1904: 88% there, nothing on the
 * site for three weeks), so the long stamped grace must not hide it. The row may carry no URL
 * (a refusal uncaches it before that job writes); only a different URL disqualifies it.
 */
function scoreReadByOtherJob(row, url) {
  if (!row || !url || (row.showScoreUrl && row.showScoreUrl !== url)) return null;
  return typeof row.audienceScore === 'number' && row.audienceScore > 0 ? row.audienceScore : null;
}

// A scoreless show is re-checked about daily: the targeted runs fire several times a day.
const GAP_RETRY_MS = 20 * 60 * 60 * 1000;
const GAP_RETRY_LIMIT = 5;

/**
 * BRO-8990: open NYC shows with a cached URL and no Show Score score that no run has looked at
 * for GAP_RETRY_MS. Past its opening window a show was only scraped on Sundays while the gap
 * alarm runs daily, so a page mapped (The Holes, Tue Nov 24, 89 ratings waiting) or a marker
 * rule changed (Arias with a Twist, Oscar Wao, Dec 2026) mid-week raised an alarm before
 * anything had looked. Every targeted run now takes a few of these along, so the alarm is left
 * with shows the scraper looked at and could not handle. Wider than the alarm on purpose
 * (no opening grace, waiting-page markers included): it must run first and keep markers fresh.
 * @returns {string[]} show ids, least recently checked first
 */
function pickGapRetries(shows, urls, buzz, { now = Date.now(), exclude = [], limit = GAP_RETRY_LIMIT } = {}) {
  const skip = new Set(exclude);
  const due = [];
  for (const s of shows || []) {
    if (!s || s.status !== 'open' || !CATEGORIES.has(s.category) || skip.has(s.id)) continue;
    if (typeof urls?.[s.id] !== 'string' || !urls[s.id]) continue;
    const rec = buzz?.[s.id] || {};
    if (rec.sources?.showScore != null) continue;
    const checked = Math.max(0, ...[rec.showScoreLastAttempted, rec.showScoreNoRatingsAt, rec.showScoreUkPageAt]
      .map((t) => Date.parse(t)).filter(Number.isFinite));
    if (now - checked < GAP_RETRY_MS) continue;
    due.push({ id: s.id, checked });
  }
  return due.sort((a, b) => a.checked - b.checked || a.id.localeCompare(b.id)).slice(0, limit).map((d) => d.id);
}

// BRO-9165: Show Score went live in 2014, so a NYC production still running on
// 2015-01-01 or later should have a page, and a missing one is worth a warning.
// Older productions MAY have one too: members rate shows from memory (Beauty and
// the Beast, closed 2007, has 1,386 ratings). Those are findLegacyUnmappedShows'.
const SHOW_SCORE_ERA = '2015-01-01';
/** Did this show close before Show Score existed? Its page needs a venue check (preEraVenueConflict). */
function closedBeforeShowScore(show) {
  return !!show && show.status === 'closed' && !!(show.closingDate || show.openingDate) && String(show.closingDate || show.openingDate) < SHOW_SCORE_ERA;
}
const UNMAPPED_STATUSES = new Set(['open', 'closed']);

/**
 * BRO-9165 (reader feedback #1239, Ain't Too Proud): a NYC show from the Show
 * Score era with NO Show Score URL and no Show Score audience source. Its
 * audience score silently falls back to the small sources (18 reviews instead
 * of 1,046). findShowScoreGaps above only sees shows that already HAVE a URL,
 * and only open ones, so these were invisible: the weekly scrape never runs
 * discovery for a closed show, and slug guessing misses retitled pages.
 *
 * A closed production with a newer same-title production in the same Show
 * Score section is left out: Show Score keeps one page per title, so the older
 * one usually has no page of its own (hasNewerSameTitleProduction).
 *
 * @param {object[]} shows     shows.json `shows`
 * @param {object} urls        show-score-urls.json `shows`
 * @param {object} buzz        audience-buzz.json `shows`
 * @param {object} [attempts]  show-score-urls.json `_discoveryAttempts` (id -> ISO)
 * @param {number} [now]
 * @returns {{id:string,category:string,status:string,openingDate:string,lastAttempt:string|null}[]} newest first
 */
function findUnmappedShows(shows, urls, buzz, attempts = {}, now = Date.now()) {
  return unmappedShows(shows, urls, buzz, attempts, now, (lastDay) => lastDay >= SHOW_SCORE_ERA)
    .sort((a, b) => b.openingDate.localeCompare(a.openingDate));
}

/**
 * BRO-10153 (reader feedback #1259, Beauty and the Beast): closed NYC shows from
 * BEFORE the Show Score era with no Show Score URL or score. This file used to
 * say such shows "never will" have a page, so discovery never ran for them and
 * the 1994 Beauty and the Beast showed 106 Mezzanine ratings instead of 1,386
 * more from Show Score. Most of these really have no page, so they are kept out
 * of the health warning (findUnmappedShows) and only feed pickLegacyBackfill.
 * Most-rated on Mezzanine first: the shows readers look up.
 * @returns {(ReturnType<typeof findUnmappedShows>[number] & {interest:number})[]}
 */
function findLegacyUnmappedShows(shows, urls, buzz, attempts = {}, now = Date.now()) {
  const interest = (id) => Number(buzz?.[id]?.sources?.mezzanine?.reviewCount) || 0;
  return unmappedShows(shows, urls, buzz, attempts, now, (lastDay, s) => s.status === 'closed' && lastDay < SHOW_SCORE_ERA)
    .map((h) => ({ ...h, interest: interest(h.id) }))
    .sort((a, b) => b.interest - a.interest || b.openingDate.localeCompare(a.openingDate));
}

function unmappedShows(shows, urls, buzz, attempts, now, inEra) {
  const { hasNewerSameTitleProduction } = require('./show-score-discover');
  const hits = [];
  for (const s of shows || []) {
    if (!s || !CATEGORIES.has(s.category) || !UNMAPPED_STATUSES.has(s.status) || !s.openingDate) continue;
    const opened = Date.parse(s.openingDate);
    if (!Number.isFinite(opened) || now - opened < GRACE_MS) continue;
    const lastDay = s.closingDate || (s.status === 'open' ? new Date(now).toISOString().slice(0, 10) : s.openingDate);
    if (!inEra(String(lastDay), s)) continue;
    if (urls && typeof urls[s.id] === 'string' && urls[s.id]) continue;
    const rec = buzz && buzz[s.id];
    if (rec && rec.sources && rec.sources.showScore != null) continue;
    if (waitingOnNycPage(rec, now) || waitingOnFirstRating(rec, now)) continue;
    if (s.status === 'closed' && hasNewerSameTitleProduction(s, shows)) continue;
    hits.push({ id: s.id, category: s.category, status: s.status, openingDate: s.openingDate, lastAttempt: (attempts && attempts[s.id]) || null });
  }
  return hits;
}

/**
 * BRO-9165 (ship-check): a CLOSED NYC show that HAS a URL but no Show Score
 * source, whatever year it closed (preEra marks the pre-2015 ones, BRO-10153). A backfill discovery whose same-run scrape failed lands
 * here; findShowScoreGaps is open-only, so nothing else would ever retry it.
 * lastAttempt is the scraper's own showScoreLastAttempted stamp.
 */
function findScorelessClosedShows(shows, urls, buzz, now = Date.now()) {
  const owners = urlOwnerCounts(urls);
  const hits = [];
  for (const s of shows || []) {
    if (!s || s.status !== 'closed' || !CATEGORIES.has(s.category) || !s.openingDate) continue;
    const url = urls && urls[s.id];
    if (typeof url !== 'string' || !url || (s.category !== 'off-broadway' && url.includes('/off-off-broadway-shows/'))) continue;
    const rec = buzz && buzz[s.id];
    if (rec && rec.sources && rec.sources.showScore != null) continue;
    if (waitingOnNycPage(rec, now) || waitingOnFirstRating(rec, now)) continue;
    // BRO-10023 (reader feedback #1261, Beetlejuice 2019): having a newer same-title production is no
    // reason to skip a show that has a page of its own; only a page shared with another show is.
    if (owners.get(pageKey(url)) > 1) continue;
    // preEra: the caller must confirm the page's venue; every such mapping on file at BRO-10153 was wrong.
    const preEra = closedBeforeShowScore(s);
    hits.push({ id: s.id, category: s.category, status: s.status, openingDate: s.openingDate, preEra, lastAttempt: (rec && rec.showScoreLastAttempted) || null, lastPick: (rec && rec.showScoreRecheckAt) || null });
  }
  return hits;
}

const pageKey = (url) => String(url).toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');

function urlOwnerCounts(urls) {
  const owners = new Map();
  for (const u of Object.values(urls || {})) if (typeof u === 'string' && u) owners.set(pageKey(u), (owners.get(pageKey(u)) || 0) + 1);
  return owners;
}

// Audience members keep rating for weeks after the last performance; after that a rating barely moves.
const CLOSED_SETTLE_MS = 60 * 24 * 60 * 60 * 1000;
const CLOSED_RATING_RETRY_MS = 30 * 24 * 60 * 60 * 1000;
// About 10 seconds a page: 25 keeps the weekly job (33 to 47 minutes) inside its 60-minute limit.
const CLOSED_RATING_LIMIT = 25;
// A closed show with no closing date on file: assume a run of up to a year.
const UNKNOWN_RUN_MS = 365 * 24 * 60 * 60 * 1000;

/** Was this closed show's rating last read before its ratings settled? False while they are still coming in. */
function unsettledRating(show, stored, now) {
  const closing = Date.parse(show.closingDate);
  const closed = Number.isFinite(closing) ? closing : Date.parse(show.openingDate) + UNKNOWN_RUN_MS;
  const settled = Number.isFinite(closed) ? closed + CLOSED_SETTLE_MS : 0;
  if (now < settled) return false;
  const read = Date.parse(stored.lastUpdated);
  return !(Number.isFinite(read) && read >= settled);
}

// The correction stamp is a day, and a run that started on the old link map may still save up to an hour later.
const CORRECTION_GRACE_MS = 26 * 60 * 60 * 1000;

/** Was this rating read on or before the day its page was corrected (so possibly from the old page)? */
function readBeforeCorrection(stored, day) {
  const corrected = Date.parse(day);
  return Number.isFinite(corrected) && !(Date.parse(stored.lastUpdated) >= corrected + CORRECTION_GRACE_MS);
}

/**
 * BRO-10023: closed NYC shows that show a rating nobody can re-read, because no page is on file (never
 * mapped, or a re-read rejected the page and removed it). findUnmappedShows skips them for having a
 * rating. They join the monthly page search, so the next re-read replaces the old number.
 * @returns {{id:string,category:string,status:string,openingDate:string,lastAttempt:string|null}[]}
 */
function findRatedWithoutPage(shows, urls, buzz, attempts = {}, now = Date.now()) {
  return (shows || []).filter((s) => s && s.status === 'closed' && CATEGORIES.has(s.category) && s.openingDate && !(urls && urls[s.id]))
    .filter((s) => { const r = buzz && buzz[s.id] && buzz[s.id].sources && buzz[s.id].sources.showScore; return !!r && unsettledRating(s, r, now); })
    .map((s) => ({ id: s.id, category: s.category, status: s.status, openingDate: s.openingDate, lastAttempt: (attempts && attempts[s.id]) || null }));
}

/**
 * BRO-10023 (reader feedback #1262 Suffs, #1263 Marjorie Prime): closed shows whose stored Show Score
 * rating was never read again after the run ended. The weekly run covers open shows and the closed
 * backfill covers shows with NO rating, so a rating taken early (Marjorie Prime: 172 of 568) or from a
 * same-title sibling's page (Suffs: its off-Broadway run's 194 of 1,483) stayed for good.
 * A rating with no lastUpdated predates that stamp and counts as never re-read. All markets.
 * correctedAt (urlData._productionMismatchAt): the day a show's old page was found to be another
 * production's. A rating read up to then came from that page, however settled (BRO-10185: Putnam 2025
 * kept the 2005 run's 149 ratings after its page was corrected; its own page has 2,263).
 * @returns {{id:string,category:string,openingDate:string,reviewCount:number,lastRead:string|null,lastAttempt:string|null}[]}
 */
function findUnsettledClosedRatings(shows, urls, buzz, now = Date.now(), correctedAt = {}) {
  const owners = urlOwnerCounts(urls);
  const hits = [];
  for (const s of shows || []) {
    if (!s || s.status !== 'closed') continue;
    const url = urls && urls[s.id];
    if (typeof url !== 'string' || !url || owners.get(pageKey(url)) > 1) continue;
    const rec = buzz && buzz[s.id];
    const stored = rec && rec.sources && rec.sources.showScore;
    if (!stored) continue;
    if (!unsettledRating(s, stored, now) && !readBeforeCorrection(stored, correctedAt && correctedAt[s.id])) continue;
    // A try or pick made before the correction was for the old page, so it earns no wait and no place at the back.
    const sinceCorrection = (at) => (at && !readBeforeCorrection({ lastUpdated: at }, correctedAt && correctedAt[s.id]) ? at : null);
    hits.push({ id: s.id, category: s.category, openingDate: s.openingDate || '', reviewCount: Number(stored.reviewCount) || 0, lastRead: stored.lastUpdated || null, lastAttempt: sinceCorrection(rec.showScoreLastAttempted), lastPick: sinceCorrection(rec.showScoreRecheckAt) });
  }
  return hits;
}

/**
 * This run's share of findUnsettledClosedRatings plus findScorelessClosedShows: untried first, then
 * Broadway, then newest. A clean try that found nothing (lastAttempt) waits a month. A try whose fetch
 * failed (only lastPick) stays eligible but goes to the back, so dead pages cannot hold every slot.
 */
function pickClosedRatingRechecks(hits, now = Date.now(), limit = CLOSED_RATING_LIMIT) {
  return (hits || [])
    .filter((h) => { const t = Date.parse(h.lastAttempt); return !Number.isFinite(t) || now - t > CLOSED_RATING_RETRY_MS; })
    .sort((a, b) => lastTried(a) - lastTried(b)
      || (isBroadwayCategory(a) ? 0 : 1) - (isBroadwayCategory(b) ? 0 : 1)
      || b.openingDate.localeCompare(a.openingDate) || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((h) => h.id);
}

const lastTried = (h) => Math.max(Date.parse(h.lastAttempt) || 0, Date.parse(h.lastPick) || 0);

const { isBroadwayCategory } = require('./venue-classification');

// A closed show with no page stays closed: retry its discovery monthly, not weekly.
const CLOSED_RETRY_MS = 30 * 24 * 60 * 60 * 1000;
// BRO-9273: a closed show the monthly backfill has tried recently is being worked, not stalled.
// 45 days = one monthly retry plus a missed-week cushion.
const CLOSED_WORKED_MS = Math.round(CLOSED_RETRY_MS * 1.5);
// Backstop for a scraper regression that stamps attempts but finds nothing: if the worked pile
// grows past this many Broadway shows (8 at filing), the row warns again.
const MAX_WORKED_BROADWAY = 20;

/**
 * BRO-9273: the unmapped hits that deserve a daily-health warning. A closed show whose
 * discovery ran within CLOSED_WORKED_MS and found no page (Doctor Zhivago 2015, Side Show
 * 2014: no Show Score page exists) is the pipeline doing its job; warning on it every day
 * until the end of time made the row permanent. Open shows, never-tried shows and shows
 * whose monthly retry has stalled still warn.
 */
function findStalledUnmapped(hits, now = Date.now()) {
  const all = hits || [];
  const stalled = all.filter((h) => {
    if (h.status !== 'closed') return true;
    const t = Date.parse(h.lastAttempt);
    // A future stamp (clock skew) is not evidence of work.
    return !Number.isFinite(t) || t > now + 864e5 || now - t > CLOSED_WORKED_MS;
  });
  return all.length - stalled.length > MAX_WORKED_BROADWAY ? all : stalled;
}

/**
 * BRO-9165: which unmapped CLOSED shows the weekly Show Score run should also
 * try to discover. Never-tried first, then Broadway, then newest; shows
 * tried within CLOSED_RETRY_MS are skipped and the least recently tried go
 * first, so the list drains a few a week without spending on the same misses.
 * @param {ReturnType<typeof findUnmappedShows>} unmapped
 * @returns {string[]} show ids, at most `limit`
 */
function pickClosedDiscoveryBackfill(unmapped, now = Date.now(), limit = 8) {
  return (unmapped || [])
    .filter((h) => h.status === 'closed')
    .filter((h) => { const t = Date.parse(h.lastAttempt); return !Number.isFinite(t) || now - t > CLOSED_RETRY_MS; })
    // Never-tried first, then least recently tried, so persistent misses cannot
    // keep the slots from the rest of the list (ship-check finding); Broadway, then
    // newest, break ties.
    .sort((a, b) => (Date.parse(a.lastAttempt) || 0) - (Date.parse(b.lastAttempt) || 0)
      || (isBroadwayCategory(a) ? 0 : 1) - (isBroadwayCategory(b) ? 0 : 1)
      || b.openingDate.localeCompare(a.openingDate))
    .slice(0, limit)
    .map((h) => h.id);
}

// BRO-10153: pre-era shows per weekly run, on top of the CLOSED_RETRY queue.
const LEGACY_BACKFILL_LIMIT = 25;
// A pre-era show with no page is unlikely to gain one: look again twice a year.
const LEGACY_RETRY_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * BRO-10153: which pre-era shows this weekly run should look up. Never-tried
 * first (in findLegacyUnmappedShows' most-rated-first order), then the least
 * recently tried past LEGACY_RETRY_MS. The caller tries only Show Score's own
 * search for these (one free fetch or two each), never billed slug guesses.
 * @param {ReturnType<typeof findLegacyUnmappedShows>} legacy
 * @returns {string[]} show ids, at most `limit`
 */
function pickLegacyBackfill(legacy, now = Date.now(), limit = LEGACY_BACKFILL_LIMIT) {
  return (legacy || [])
    .filter((h) => { const t = Date.parse(h.lastAttempt); return !Number.isFinite(t) || now - t > LEGACY_RETRY_MS; })
    .sort((a, b) => (Date.parse(a.lastAttempt) || 0) - (Date.parse(b.lastAttempt) || 0)) // stable: keeps input order for ties
    .slice(0, limit)
    .map((h) => h.id);
}

/**
 * BRO-10023: how far behind the closed-show re-reads are, for the daily health check. Warns only when
 * more shows are untried than two weekly batches would clear, i.e. when the queue is not draining.
 */
function closedRatingBacklog(shows, urls, buzz, now = Date.now(), correctedAt = {}) {
  const missing = findScorelessClosedShows(shows, urls, buzz, now);
  const stale = findUnsettledClosedRatings(shows, urls, buzz, now, correctedAt);
  const overdue = [...missing, ...stale]
    .filter((h) => now - lastTried(h) > CLOSED_WORKED_MS)
    .map((h) => h.id);
  return { missing: missing.map((h) => h.id), stale: stale.map((h) => h.id), overdue, warn: overdue.length > 2 * CLOSED_RATING_LIMIT };
}

/**
 * BRO-9165: this run's discovery targets. Ordinary uncached shows share `max`
 * slots; the closed-show backfill (already capped by pickClosedDiscoveryBackfill)
 * rides on top, so open shows coming off cooldown can never crowd it out.
 * @param {object[]} cooled  uncached shows past their discovery cooldown
 * @param {Set<string>} backfillIds
 */
function discoveryTargetsWithBackfill(cooled, backfillIds, max) {
  const isBackfill = (s) => backfillIds.has(s.id);
  return cooled.filter((s) => !isBackfill(s)).slice(0, max).concat(cooled.filter(isBackfill));
}

// The weekly run has no freshness flag, but its closed backfill needs an
// attempt stamp so a clean scoreless result rotates out of the monthly queue.
function shouldStampScorelessAttempt({ skipFreshHours, dryRun, shardOutput, fetchFailed, score, closedBackfill }) {
  return (skipFreshHours > 0 || closedBackfill) && !dryRun && !shardOutput && !fetchFailed && !score;
}

module.exports = { closedRatingBacklog, findUnsettledClosedRatings, readBeforeCorrection, findRatedWithoutPage, pickClosedRatingRechecks, CLOSED_RATING_LIMIT, CLOSED_SETTLE_MS, CLOSED_RATING_RETRY_MS, closedBeforeShowScore, pickGapRetries, findStalledUnmapped, CLOSED_WORKED_MS, MAX_WORKED_BROADWAY, findShowScoreGaps, findUnmappedShows, findLegacyUnmappedShows, pickLegacyBackfill, LEGACY_BACKFILL_LIMIT, LEGACY_RETRY_MS, findScorelessClosedShows, pickClosedDiscoveryBackfill, discoveryTargetsWithBackfill, shouldStampScorelessAttempt, SHOW_SCORE_ERA, CLOSED_RETRY_MS };
