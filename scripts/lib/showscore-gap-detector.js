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
// 2015-01-01 or later can have a page. Older ones never will.
const SHOW_SCORE_ERA = '2015-01-01';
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
  const { hasNewerSameTitleProduction } = require('./show-score-discover');
  const hits = [];
  for (const s of shows || []) {
    if (!s || !CATEGORIES.has(s.category) || !UNMAPPED_STATUSES.has(s.status) || !s.openingDate) continue;
    const opened = Date.parse(s.openingDate);
    if (!Number.isFinite(opened) || now - opened < GRACE_MS) continue;
    const lastDay = s.closingDate || (s.status === 'open' ? new Date(now).toISOString().slice(0, 10) : s.openingDate);
    if (String(lastDay) < SHOW_SCORE_ERA) continue;
    if (urls && typeof urls[s.id] === 'string' && urls[s.id]) continue;
    const rec = buzz && buzz[s.id];
    if (rec && rec.sources && rec.sources.showScore != null) continue;
    if (waitingOnNycPage(rec, now) || waitingOnFirstRating(rec, now)) continue;
    if (s.status === 'closed' && hasNewerSameTitleProduction(s, shows)) continue;
    hits.push({ id: s.id, category: s.category, status: s.status, openingDate: s.openingDate, lastAttempt: (attempts && attempts[s.id]) || null });
  }
  return hits.sort((a, b) => b.openingDate.localeCompare(a.openingDate));
}

/**
 * BRO-9165 (ship-check): a Show Score era CLOSED NYC show that HAS a URL but no
 * Show Score source. A backfill discovery whose same-run scrape failed lands
 * here; findShowScoreGaps is open-only, so nothing else would ever retry it.
 * lastAttempt is the scraper's own showScoreLastAttempted stamp.
 */
function findScorelessClosedShows(shows, urls, buzz, now = Date.now()) {
  const { hasNewerSameTitleProduction } = require('./show-score-discover');
  const hits = [];
  for (const s of shows || []) {
    if (!s || s.status !== 'closed' || !CATEGORIES.has(s.category) || !s.openingDate) continue;
    if (String(s.closingDate || s.openingDate) < SHOW_SCORE_ERA) continue;
    const url = urls && urls[s.id];
    if (typeof url !== 'string' || !url || (s.category !== 'off-broadway' && url.includes('/off-off-broadway-shows/'))) continue;
    const rec = buzz && buzz[s.id];
    if (rec && rec.sources && rec.sources.showScore != null) continue;
    if (waitingOnNycPage(rec, now) || waitingOnFirstRating(rec, now)) continue;
    if (hasNewerSameTitleProduction(s, shows)) continue;
    hits.push({ id: s.id, category: s.category, status: s.status, openingDate: s.openingDate, lastAttempt: (rec && rec.showScoreLastAttempted) || null });
  }
  return hits;
}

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

module.exports = { pickGapRetries, findStalledUnmapped, CLOSED_WORKED_MS, MAX_WORKED_BROADWAY, findShowScoreGaps, findUnmappedShows, findScorelessClosedShows, pickClosedDiscoveryBackfill, discoveryTargetsWithBackfill, shouldStampScorelessAttempt, SHOW_SCORE_ERA, CLOSED_RETRY_MS };
