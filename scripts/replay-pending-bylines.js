#!/usr/bin/env node
/**
 * replay-pending-bylines.js
 *
 * Files in data/review-texts/_pending/{showId}/{outlet}--{hash}.json end up there
 * when discovery returns a URL but no defaultCritic is in outlet-registry and the
 * byline wasn't detectable at write time. _pending is a HARD SINK —
 * collect-review-texts.js does NOT scan it (verified 2026-04-29).
 *
 * This replay script:
 *   1. Walks _pending/{showId}/ for each opera show (or all shows with --all)
 *   2. Fetches the URL via fetchPage
 *   3. Extracts byline via the shared readPageByline (BRO-7798)
 *   4. If byline found: rename file to {outlet}--{critic-slug}.json, move to
 *      data/review-texts/{showId}/, remove from _pending
 *   5. If not found: leave in _pending, log
 *   6. (BRO-2735) A stub with a URL but no body is rebuilt from the fetch
 *      (empty-body-retry recoveryPatch → buildRefetchedPendingRecord), not
 *      repaired in place. A stub that still has NO body and NO byline after
 *      all that is "pending-unrecoverable": it emits a stage-latency event
 *      (once per stub, stamped pendingUnrecoverableAt) and routes an owner
 *      alert (disposition 'human') for shows in their first post-opening week
 *      or named explicitly with --show/--shows — instead of a quiet "keep".
 *
 * Usage:
 *   node scripts/replay-pending-bylines.js --show=eugene-onegin-off-broadway-2026
 *   node scripts/replay-pending-bylines.js --shows=show1,show2
 *   node scripts/replay-pending-bylines.js --all-opera
 *   node scripts/replay-pending-bylines.js --all-open --time-budget-min=16
 *   node scripts/replay-pending-bylines.js --all-open --closed-within-days=90   (open + recently closed)
 *   node scripts/replay-pending-bylines.js --all-pending --time-budget-min=16  (every show with a _pending dir)
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { fetchPage, cleanup } = require('./lib/scraper');
const { withSpendShow } = require('./lib/provider-telemetry'); // BRO-8325: per-show spend attribution
// BRO-7798: the shared byline reader (outlet rules first), never extractAuthorFromHtml directly.
const { readPageBylineWithMetaFallback } = require('./lib/page-byline-for-show');
const { normalizeCritic } = require('./lib/review-normalization');
const { isBlockedReviewUrl } = require('./lib/domain-filters');
const { verifyAggregatorUrl, OPAQUE_INCONCLUSIVE } = require('./lib/show-match-verifier');
const { extractPublishDate } = require('./lib/article-extractor');
const { isArticleOutsideProductionWindow } = require('./lib/date-guard');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');
const { findExistingFileForUrl: findExistingFileForUrlShared, canonicalReviewUrl } = require('./lib/review-url-clusters');
const { isRecentlyLive } = require('./lib/show-liveness');
const { markEmptyBodyForRetry, recoveryPatch } = require('./lib/empty-body-retry');
const { emitStage } = require('./lib/stage-latency');
const { stampIngestOrigin } = require('./lib/review-provenance');
const {
  isUnrecoverablePendingStub, isZeroTextPendingStub, isInPostOpeningWindow, buildRefetchedPendingRecord,
} = require('./lib/pending-review-health');
const { retryEmptyBodyReviews } = require('./retry-empty-body-reviews');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `replay-pending-bylines.js — Files in data/review-texts/_pending/{showId}/{outlet}--{hash}.json end up there.

Usage:
  node scripts/replay-pending-bylines.js [options]
  node scripts/replay-pending-bylines.js --help, -h    print this usage and exit

Scope (one of):
  --show=ID | --shows=ID1,ID2 | --all-opera
  --all-open                 every open/previews show with a _pending dir
  --all-pending              every show with a _pending dir (closed included)

Options:
  --closed-within-days=N     with --all-open: also drain shows that CLOSED within
                             the last N days (a show closing the week its reviews
                             land otherwise never drains — audit S7-T7)
  --time-budget-min=N        stop cleanly after N minutes (remaining shows deferred)
  --dry-run                  report what would be promoted, write nothing
  --triage-only              (BRO-8023) settle every stub a URL/date rule can judge,
                             fetch nothing; report the fetch candidates left
  --era=2025-26|2015-24|pre-2015  restrict the scope to shows of that era
  --shard=i/n                split the scope across n parallel processes (local batch)
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
// Non-theatre news sections. Same-title film articles (the Beetlejuice *film*) carry
// the show title in their <title>, so show-match passes them — but they are wrong
// PRODUCTION, not theatre reviews. NARROW to clearly-non-theatre sections only:
// outlets routinely file REAL theatre reviews under tv/music/lifestyle/books sections
// (Daily Mail /tv/, USA Today /entertainment/music/, WashPost /lifestyle/), so those
// would be false positives. Only sections a stage review never legitimately appears in.
// (ship-check 2026-06-05: the broad list + delete would have destroyed real reviews.)
const NON_THEATRE_SECTIONS = new Set([
  'film', 'films', 'movies', 'sport', 'sports', 'money', 'fashion', 'food-drink',
]);

/**
 * Reason a stranded _pending review must NOT be promoted to the main show dir,
 * or null if it's safe to promote. Pure (no I/O) so it's unit-testable.
 *   1. Aggregator / listing / ticket / feature-interview URL (isBlockedReviewUrl).
 *   2. Non-theatre news section (film/tv/lifestyle) — wrong production, same title.
 *   3. verifyAggregatorUrl show-match fails — different show.
 *   4. Article publish date is outside THIS production's window (before previews −
 *      grace, or after close + grace) and not within any declared priorRun — the
 *      SAME title covering an EARLIER/LATER production. Same-title revivals share
 *      the title token, so checks 1–3 pass them; only the date separates them.
 *      (Treneman/Oresteia leak 2026-07-19: a 2017 Edinburgh "Oresteia: This Restless
 *      House" Times review promoted into the-oresteia-west-end-2026 and scored 40.)
 * @param {string} url  @param {string} html  @param {{id,title,venue,openingDate,previewsStartDate,closingDate,category,market,priorRuns}} show
 * @param {string} [publishDate] pre-extracted article date; when omitted it is
 *   extracted from `html` (kept optional so 3-arg unit-test calls still work).
 * @returns {string|null}
 */
// BRO-8090: a reject reason that means "cannot tell" (opaque url, page does not name the show), never a settle.
const INCONCLUSIVE_PREFIX = 'inconclusive:';
const isInconclusiveReject = (r) => typeof r === 'string' && r.startsWith(INCONCLUSIVE_PREFIX);
function pendingPromoteRejectReason(url, html, show, publishDate) {
  if (isBlockedReviewUrl(url)) return 'aggregator/listing/feature URL, not an outlet review';
  let seg = [];
  try { seg = new URL(url).pathname.toLowerCase().split('/').filter(Boolean); } catch { /* malformed */ }
  const badSection = seg.find(s => NON_THEATRE_SECTIONS.has(s));
  if (badSection) return `non-theatre section (${badSection}) — wrong production`;
  const v = verifyAggregatorUrl({ url, html, show, openingDate: show && show.openingDate });
  if (!v.isValid) return v.rejectReason === OPAQUE_INCONCLUSIVE ? `${INCONCLUSIVE_PREFIX} ${v.rejectReason}` : `not this show (${v.rejectReason})`;
  // Temporal wrong-production gate. verifyAggregatorUrl matches on the title
  // token, so a same-title earlier/later production sails through it — the
  // article's publish date is the only signal that separates them. Reuse the
  // canonical date-window decision (UK-outlet grace + priorRuns exemption) that
  // fetch-guardian-reviews.js already uses for the identical revival scenario.
  const pd = publishDate !== undefined ? publishDate : extractPublishDate(html, url);
  if (pd && isArticleOutsideProductionWindow(show, pd)) {
    return `article published ${String(pd).slice(0, 10)} is outside this production's window — earlier/later production of the same title`;
  }
  return null;
}

const args = process.argv.slice(2);
const showArg = args.find(a => a.startsWith('--show='))?.split('=')[1];
const showsArg = args.find(a => a.startsWith('--shows='))?.split('=')[1];
const allOpera = args.includes('--all-opera');
// --all-open: drain _pending for every open/previews show (not just opera). This is the
// general-purpose drain — multi-critic outlet hits (Times/Standard/Guardian) strand in _pending
// with pendingReason:no-byline and were previously only recovered for opera shows, so 500+ real
// reviews across 70+ WE/Broadway shows sat stranded. See data/audit/we-discovery-diagnosis.md.
// --all-pending: drain EVERY show that has a _pending dir (full backlog, including closed).
const allOpen = args.includes('--all-open');
const allPending = args.includes('--all-pending');
const dryRun = args.includes('--dry-run');
const triageOnly = args.includes('--triage-only');
const eraArg = args.find(a => a.startsWith('--era='))?.split('=')[1] || null;
const pendingTriage = require('./lib/pending-triage');
// BRO-8065: one verdict per stub in scope, printed as a histogram at the end (a dry run must say what it would do
// with every stub, including the ones an earlier run already settled).
const VERDICTS = new Map();
const verdictBucket = (reason) => String(reason || '').replace(/\s*\((?:BRO-\d+[^)]*|stub date, no fetch)\)/g, '')
  .replace(/"[^"]*"/g, '"…"').replace(/\b[a-z0-9]+(?:-[a-z0-9]+)*-\d{4}\b/g, '<show>').replace(/[a-z0-9-]+--[a-z0-9-]+\.json/g, '<file>')
  .replace(/\d{4}-\d{2}(?:-\d{2})?/g, '<date>').replace(/\d+/g, 'N').slice(0, 80);
// BRO-8065: other shows.json entries with this show's title (for the sibling-venue triage rule), memoized per show list.
function sameTitleShowsOf(show, deps = {}) {
  return pendingTriage.sameTitleShowsFrom(show, deps.allShows || (deps.root ? [] : loadAllShows()));
}
function verdictCount(key) { VERDICTS.set(key, (VERDICTS.get(key) || 0) + 1); }
// A skip decided from the url text alone; re-opened when the url turns out to have been a bot-wall page (BRO-8065).
const URL_ONLY_SKIP_RE = /url-token-mismatch|no-significant-title-tokens|url has no identity|non-review host/;
const timeBudget = createRunBudget(parseTimeBudgetMin(args));

/**
 * `--closed-within-days=N` → N (0 when absent, malformed, or non-positive).
 * Only meaningful with --all-open; --all-pending already covers every show.
 */
function parseClosedWithinDays(argv) {
  const raw = (argv || []).find(a => typeof a === 'string' && a.startsWith('--closed-within-days='));
  if (!raw) return 0;
  const n = parseInt(raw.split('=')[1], 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}
const closedWithinDays = parseClosedWithinDays(args);

// The historical --all-open allowlist: open + previews only. 'upcoming' is
// deliberately absent — nothing can be stranded in _pending for a show that
// has not started performances. `--closed-within-days=N` widens it to rows
// that closed at most N days ago, through the shared liveness predicate
// (scripts/lib/show-liveness.js, audit S7-T7). With N=0 (the default) the
// options below reproduce the old `['open','previews'].includes(status)`
// filter by construction (tests/unit/show-liveness.test.mjs).
const PENDING_DRAIN_LIVE_STATUSES = Object.freeze(['open', 'previews']);

function pendingDrainLivenessOptions(closedWithin = 0, today = new Date()) {
  return {
    liveStatuses: PENDING_DRAIN_LIVE_STATUSES,
    allowClosed: closedWithin > 0,
    withinDays: closedWithin,
    today,
  };
}

/** Pure: should --all-open drain this show's _pending dir? */
function isPendingDrainEligible(show, closedWithin = 0, today = new Date()) {
  return isRecentlyLive(show, pendingDrainLivenessOptions(closedWithin, today));
}

// Shared resolver: a plain (non-git) data/review-texts goes stale (BRO-4500: replay
// reported "no _pending" mid-opening while the live clone had files).
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
const REVIEW_TEXTS_ROOT = resolveReviewTextsDir();
const PENDING_ROOT = path.join(REVIEW_TEXTS_ROOT, '_pending');
const { pendingFileTimestamp, orderPendingWork, rotateTiered, pathKey } = require('./lib/pending-drain-order');
const drainState = require('./lib/pending-drain-state');
const { classifyTargetCollision, promotionBlockRule, urlsSameArticle, sameArticleByIdOrDate } = require('./lib/pending-drain-collision');

// Newest strands first (BRO-4408), so a budget-limited run reaches a fresh
// opening-night review before re-fetching old no-byline strands.
// BRO-7930: --all-open / --all-pending sweeps ROTATE from a persisted cursor instead; newest-first stays
// for the opening-night poller and --show/--shows runs (their scope is small and freshness is the point).
function planPendingWork(ids, opts = {}) {
  const shows = ids.map(showId => {
    const dir = path.join(PENDING_ROOT, showId);
    let names = [];
    try { names = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { /* no _pending dir */ }
    const files = names.map(file => {
      let ts = 0;
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(path.join(dir, file)).mtimeMs; } catch { /* gone */ }
      try { ts = pendingFileTimestamp(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), mtimeMs); } catch { ts = pendingFileTimestamp(null, mtimeMs); }
      return { file, ts };
    });
    return { showId, files };
  });
  return opts.raw ? shows : orderPendingWork(shows, opts);
}

function listOperaShowIds() {
  const showsPath = path.join(__dirname, '../data/shows.json');
  const data = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  return (data.shows || data).filter(s => s.type === 'opera').map(s => s.id);
}

// Show IDs that currently have a non-empty _pending dir.
function listShowIdsWithPending() {
  if (!fs.existsSync(PENDING_ROOT)) return [];
  return fs.readdirSync(PENDING_ROOT, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => d.name)
    .filter(id => {
      try { return fs.readdirSync(path.join(PENDING_ROOT, id)).some(f => f.endsWith('.json')); }
      catch { return false; }
    });
}

function listOpenShowIdsWithPending() {
  const showsPath = path.join(__dirname, '../data/shows.json');
  const data = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const showById = new Map((data.shows || data).map(s => [s.id, s]));
  // A _pending dir with no shows.json row is not eligible (isRecentlyLive
  // returns false for a missing show) — same as the old status lookup.
  return listShowIdsWithPending().filter(id => isPendingDrainEligible(showById.get(id), closedWithinDays));
}

// --shard=i/n (BRO-8023): split one scope across n parallel local batch processes by a stable id hash.
const shardArg = (args.find(a => a.startsWith('--shard='))?.split('=')[1] || '').match(/^(\d+)\/(\d+)$/);
function inShard(id, i, n) {
  let h = 0;
  for (const c of String(id)) h = ((h << 5) - h + c.charCodeAt(0)) | 0;
  // 1-based (1/4 .. 4/4) and 0-based (0/4 .. 3/4) both cover every id: n/n is the remainder-0 bucket
  // (BRO-8065: --shard=4/4 used to match nothing, so a quarter of the 2015-24 batch was never fetched).
  return Math.abs(h) % n === i % n;
}
if (shardArg && !(Number(shardArg[2]) >= 1 && Number(shardArg[1]) <= Number(shardArg[2]))) {
  console.error(`--shard=${shardArg[0]}: want i/n with 1 <= i <= n`); process.exit(2);
}
function showIds() {
  let ids = scopeShowIds();
  if (eraArg) ids = ids.filter(id => pendingTriage.showEra(id) === eraArg);
  if (shardArg) ids = ids.filter(id => inShard(id, Number(shardArg[1]), Number(shardArg[2])));
  return ids;
}

function scopeShowIds() {
  if (showArg) return [showArg];
  if (showsArg) return showsArg.split(',').map(s => s.trim()).filter(Boolean);
  if (allOpera) return listOperaShowIds();
  if (allOpen) return listOpenShowIdsWithPending();
  if (allPending) return listShowIdsWithPending();
  console.error('Usage: --show=ID | --shows=ID1,ID2 | --all-opera | --all-open [--closed-within-days=N] | --all-pending');
  process.exit(1);
}

function loadShow(showId) {
  const showsPath = path.join(__dirname, '../data/shows.json');
  const data = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  return (data.shows || data).find(s => s.id === showId);
}

// BRO-7945 Part B: one paid fetch per URL per run, shared by every show's copy of the article
// (1,006 basenames sit under 2+ shows; the same ew article was fetched 4x at 4 credits each).
const { makeFetchCache, resolveOutOfWindowStub, rehomeStubFile, siblingHoldsSameUrl } = require('./lib/pending-sibling-productions');
const runFetchCache = makeFetchCache((u) => fetchPage(u));
let _allShowsMemo = null;
function loadAllShows() {
  if (!_allShowsMemo) {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
    _allShowsMemo = data.shows || data;
  }
  return _allShowsMemo;
}

const { NON_MET_OPERA_URL_MARKERS, hasNonMetOperaUrlMarker, operaHouseForVenue } = require('./lib/content-filters');

// The byline extractor is non-deterministic on outlets whose article pages carry
// a rotating "more from our critics" recirc widget (Times UK, WhatsOnStage) —
// the same URL can extract a DIFFERENT critic name on each fetch. Multiple
// _pending stub files for the SAME url (one per discovery event: RSS, SERP,
// aggregator crosslink) then each promote under a distinct {outlet}--{critic}.json
// filename, since the pre-existing check below only guarded against re-promoting
// the exact same filename — never against a second PRIMARY for a URL already
// promoted under a different name. That was the byline-explosion root cause
// (BRO-1391): 5-29 files per URL, all invalid/circular-duplicateOf, real review
// never scores. Guard by URL, not filename, so a second promotion attempt files
// itself as a duplicate of the first instead of a sibling primary.
//
// findExistingFileForUrl + its terminal-canonical resolution live in
// scripts/lib/review-url-clusters.js so collect-review-texts.js's write path
// (BRO-3550) shares the exact same logic instead of a second, divergent copy.
function findExistingFileForUrl(showId, outletId, url, root = REVIEW_TEXTS_ROOT) {
  return findExistingFileForUrlShared(root, showId, outletId, url);
}

const PENDING_UNRECOVERABLE_STAGE = 'pending-unrecoverable';

// BRO-8023: scored urls by show, for the no-fetch triage (a stub whose url another show already scores).
let _heldIndexMemo = null;
function loadHeldIndex() {
  if (!_heldIndexMemo) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/reviews.json'), 'utf8'));
      _heldIndexMemo = pendingTriage.buildHeldUrlIndex(r.reviews || r);
    } catch (e) { console.log(`  held-url index unavailable (${e.message}) — cross-show and host checks skipped`); _heldIndexMemo = null; return null; }
  }
  return _heldIndexMemo;
}

// Lazy: the router pulls in Resend/Linear plumbing; tests inject a fake.
async function defaultRouteAlert(opts) {
  return require('./lib/owner-alert-router').routeAlert(opts);
}

function defaultResolveCondition(key, opts) {
  return require('./lib/owner-alert-router').resolveCondition(key, opts);
}

/**
 * Pure: should this show's unrecoverable stubs page/digest the owner? Only in
 * the first post-opening week (when a missing T1/T2 review costs the most and
 * the stub is new) or when an operator/poller named the show explicitly. The
 * weekly --all-pending backlog sweep over hundreds of closed shows must not
 * open one alert condition per show.
 */
function shouldAlertUnrecoverable(show, { explicitScope = false, nowMs = Date.now() } = {}) {
  // Before opening, outlet review pages do not exist yet: an empty stub is
  // expected (the opening-night poller names pre-opening shows via --shows).
  const opening = show && show.openingDate ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(show.openingDate) ? `${show.openingDate}T00:00:00Z` : show.openingDate) : NaN;
  if (Number.isFinite(opening) && nowMs < opening) return false;
  return !!explicitScope || isInPostOpeningWindow(show, nowMs);
}

/** Pure: the routeAlert payload for one show's unrecoverable stubs. */
function unrecoverableAlertPayload(showId, entries) {
  const lines = entries.slice(0, 15).map(e => `- ${e.file} (${e.outletId || '?'}): ${e.reason} ${e.url || ''}`.trim());
  if (entries.length > 15) lines.push(`- …and ${entries.length - 15} more`);
  return {
    conditionKey: `${PENDING_UNRECOVERABLE_STAGE}:${showId}`,
    title: `${entries.length} review(s) for ${showId} stuck in _pending with no text and no byline`,
    description: `replay-pending-bylines.js could not recover these _pending stubs (no body, no byline, re-fetch gave nothing usable). Rebuild never reads _pending, so they are missing from the site.\n${lines.join('\n')}`,
    hint: `Open each URL, add the critic + text by hand (or fix the fetch), then rerun: node scripts/replay-pending-bylines.js --show=${showId}`,
    disposition: 'human',
    severity: 'warning',
    cooldownHours: 24,
  };
}

/**
 * A _pending stub is redundant once a primary file already carries its url
 * and the stub itself holds nothing a primary could lack: no byline, no text
 * (BRO-4271). Pure; `landedFile` is findExistingFileForUrl's result.
 */
function isRedundantPendingStub(data, landedFile) {
  if (!landedFile || !data) return false;
  const hasByline = data.criticName && String(data.criticName).toLowerCase() !== 'unknown';
  const hasText = typeof data.fullText === 'string' && data.fullText.trim().length > 0;
  // Anything a primary might lack keeps the stub: a score or an excerpt.
  const hasScore = data.originalScore != null && data.originalScore !== '';
  const hasExcerpt = Object.keys(data).some((k) => /Excerpt$/.test(k)
    && typeof data[k] === 'string' && data[k].trim().length > 0);
  return !hasByline && !hasText && !hasScore && !hasExcerpt;
}

/**
 * BRO-8194: the ONLY way the drain may remove a _pending stub it does not promote: the show already holds a file
 * carrying the same canonical url, so the article stays traceable. Returns false (and deletes nothing) otherwise;
 * the caller then settles the stub with a typed reason. The url-year and non-Met-opera rejects and the same-article
 * collision drop used to unlinkSync directly: 435 stubs (2026-11-20..23) left no file on any show and no tag.
 */
function showFilesUrl(showDir, url) {
  const a = canonicalReviewUrl(url);
  if (!a || !fs.existsSync(showDir)) return null;
  // Any file of the show, not only a duplicateOf chain's terminal (whose url may differ from the matched copy).
  for (const f of fs.readdirSync(showDir)) {
    if (!f.endsWith('.json')) continue;
    try { if (canonicalReviewUrl(JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8')).url) === a) return f; } catch { /* unreadable: skip */ }
  }
  return null;
}
function removePendingStubAsFiled(filepath, showDir, url, dry) {
  if (!showFilesUrl(showDir, url)) return false;
  if (!dry) fs.unlinkSync(filepath);
  return true;
}

/** BRO-8023: a filed primary whose body the rebuild would score (a real tier, no exclusion/body flag). Pure. */
function primaryBodyIsSound(primary) {
  if (!primary || typeof primary.fullText !== 'string' || !primary.fullText.trim()) return false;
  if (primary.wrongShow || primary.wrongProduction || primary.isRoundupArticle || primary.duplicateOf || primary.fullTextWrongAuthor) return false;
  return ['complete', 'truncated'].includes(primary.contentTier);
}
/**
 * BRO-8091: the same outlet article reached through two url forms (hollywoodreporter.com/review/amy-orphans-theater-review-1089837
 * vs /lifestyle/lifestyle-news/amy-orphans-theater-review-1089837/): same host, same final slug ending in the same 6+ digit
 * article id. 12 HR stubs sat open as target-exists because the canonical key differs. Pure.
 */
function sameTrailingArticleId(u1, u2) {
  const key = (u) => {
    try {
      const x = new URL(String(u || ''));
      const slug = x.pathname.split('/').filter(Boolean).pop() || '';
      const m = slug.match(/^(.*[a-z].*)-(\d{6,})$/i);
      return m ? `${x.hostname.replace(/^www\./, '')}|${m[1].toLowerCase()}-${m[2]}` : null;
    } catch { return null; }
  };
  const a = key(u1), b = key(u2);
  return !!a && a === b;
}
/**
 * BRO-8195: one article whose two stored urls differ by a typo, a censored word or an old host: 5 of the last 24
 * open stubs (culturesauce "ther-desert" vs "other-desert", Time Out "mccartney" vs "mccarthy", The Times "org*sms",
 * theater.nytimes.com vs www.nytimes.com, TheaterMania /news/x_76306/ vs /off-broadway/reviews/x_76306.html).
 * Same site (subdomain dropped) and either the same distinctive last segment (an id or 4+ words) or paths within
 * 2 edits of each other on a 30+ char path. Pure.
 */
function nearSameArticleUrl(u1, u2) {
  const parse = (u) => {
    try {
      const x = new URL(String(u || ''));
      const labels = x.hostname.toLowerCase().split('.');
      const site = labels.slice(labels.length >= 3 && /^(co|com|org|ac)$/.test(labels[labels.length - 2]) ? -3 : -2).join('.');
      // Id-routed urls (LSA story.asp?ID=) are different articles per id: id-like query params stay in the key.
      // Every query param but tracking ones is identity (NYT treview.html?res=, wp ?p=, LSA ?ID=).
      const ids = [...x.searchParams].filter(([k]) => !/^(utm_|fbclid$|gclid$|mc_|ref$|src$|source$|cmp$|smid$|smtyp$|_r$|pagewanted$|partner$|sniply)/i.test(k)).map(([k, v]) => `${k.toLowerCase()}=${v}`).sort().join('&');
      const p = decodeURIComponent(x.pathname).toLowerCase().replace(/\.html?$/, '').replace(/\/+$/, '') + (ids ? `?${ids}` : '');
      return { site, path: p, last: p.split('/').filter(Boolean).pop() || '' };
    } catch { return null; }
  };
  const a = parse(u1), b = parse(u2);
  if (!a || !b || a.site !== b.site) return false;
  if (a.path === b.path) return true;
  if (a.path.split('?')[1] !== b.path.split('?')[1]) return false; // different query identity = different article
  // Ids decide: two article ids (a 4+ digit run, or an id query param) that differ are two articles.
  const idsOf = (x) => (x.path.match(/\d{4,}/g) || []).join(',');
  if (idsOf(a) !== idsOf(b)) return false;
  const distinctive = (seg) => /\d{5,}/.test(seg) || seg.split(/[-_]+/).filter(Boolean).length >= 4;
  if (a.last && a.last === b.last && distinctive(a.last)) return true;
  if (Math.min(a.path.length, b.path.length) < 30 || Math.abs(a.path.length - b.path.length) > 2) return false;
  // Bounded edit distance (<= 2), banded so it stays linear in the path length.
  const n = a.path.length, m = b.path.length, K = 2;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1).fill(K + 1);
    cur[0] = i;
    let best = cur[0];
    for (let j = Math.max(1, i - K); j <= Math.min(m, i + K); j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.path[i - 1] === b.path[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > K) return false;
    prev = cur;
  }
  return prev[m] <= K;
}
const SCORE_FIELDS = ['originalScore', 'aggregatorStars', 'assignedScore', 'llmScore', 'humanReviewScore', 'dtliThumb', 'bwwThumb', 'bwwScore', 'originalRating']; // thumbs/ratings feed the rebuild's score fallback + rave flag (BRO-8091 review)
const present = (v) => v != null && v !== '';
/**
 * BRO-8023: why a text-bearing stub whose article a sound primary already files can be SETTLED (tagged, kept on
 * disk, never re-fetched), or null. 40 such 2025-26 stubs sat in _pending forever (the-heart thewrap--536994cc vs
 * thewrap--robert-hofler). Never deletes: two extractions of one article can differ, so the stub stays for a merge.
 * Same article = the canonical key (id query params kept); a score field the primary lacks keeps the stub open. Pure.
 */
function sameArticleSettleReason(data, primary, primaryFile) {
  if (!data || !primaryBodyIsSound(primary)) return null;
  // A named critic other than the primary's may be a second critic on one url (the duplicateOf path files that).
  const { foldDiacritics } = require('./lib/title-match');
  const who = (x) => foldDiacritics(String(x || '')).toLowerCase().replace(/[^a-z]+/g, '');
  if (who(data.criticName) && who(data.criticName) !== 'unknown' && who(data.criticName) !== who(primary.criticName)) return null;
  const { normalizeArticleUrl } = require('./lib/combined-review-utils');
  const a = normalizeArticleUrl(data.url), b = normalizeArticleUrl(primary.url);
  if (!a || (a !== b && !sameTrailingArticleId(data.url, primary.url) && !nearSameArticleUrl(data.url, primary.url))) return null;
  if (SCORE_FIELDS.some((k) => present(data[k]) && !present(primary[k]))) return null;
  // BRO-8091: an aggregator excerpt (dtliExcerpt/showScoreExcerpt/bwwExcerpt) is only a scoring FALLBACK for a
  // body-less review. This primary already has a sound body (primaryBodyIsSound above), so an excerpt it lacks
  // carries nothing: requiring it left 12 of 30 fetched 2025-26 candidates open as "target-exists" forever.
  const len = (t) => (typeof t === 'string' ? t.trim().length : 0);
  return `same article already filed as ${primaryFile} (stub body ${len(data.fullText)} chars vs primary ${len(primary.fullText)}; not merged) (BRO-8023)`;
}

// BRO-7078: failed fetches before a no-identity rss stub is tagged.
const RSS_IDENTITY_FETCH_STRIKES = 3;

/**
 * True when the url's last word-slug has 3+ words and no review/theatre cue,
 * e.g. paul-mccartney-upcoming-beatles-biopics. Numeric ids and short slugs
 * carry no evidence either way (BRO-7078).
 */
/**
 * BRO-8023: record that the drain fetched this stub and could not promote it (pendingFetchAttemptedAt and its
 * result keep the first attempt). The floors report counts such a stub as an attempted gap, not a never-worked one.
 */
function stampFetchAttempt(filepath, data, dry, nowIso, why) {
  if (dry || !data) return;
  const first = !data.pendingFetchAttemptedAt;
  if (!first && !data.url) return; // nothing was fetched: do not rewrite the file every sweep
  data.pendingLastFetchAt = nowIso; // BRO-9893: every attempt, so an all-pending sweep can leave a link just tried alone
  if (first) { data.pendingFetchAttemptedAt = nowIso; data.pendingFetchAttemptResult = why; }
  if (first && data.pendingFetchFailures == null) data.pendingFetchFailures = 0; // BRO-8091: marks a stamp written after the counter existed (a stamp without a counter is a legacy failure #1)
  try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  could not stamp fetch attempt: ${e.message}`); }
}

/**
 * BRO-8091: count a failed fetch on the stub; the 2nd settles it with a typed reason (fetchFailedTerminalReason) instead of
 * leaving it a paid candidate every run. A stamp from before the counter existed is failure #1.
 */
function nextFetchFailureCount(data) {
  const legacy = data.pendingFetchFailures == null && ['fetch-failed', 'unrecoverable', 'no-content'].includes(data.pendingFetchAttemptResult) ? 1 : 0;
  return (Number(data.pendingFetchFailures) || legacy) + 1;
}
function recordFetchFailure(filepath, data, dry) {
  if (dry || !data) return;
  data.pendingFetchFailures = nextFetchFailureCount(data);
  const terminal = pendingTriage.fetchFailedTerminalReason(data);
  if (terminal) { data.promoteSkippedReason = terminal; data.promoteSkippedAt = new Date().toISOString(); }
  try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  could not record fetch failure: ${e.message}`); }
}

function isDescriptiveNonReviewSlug(url) {
  let parts;
  try { parts = new URL(String(url || '')).pathname.split('/').filter(Boolean); } catch { return false; }
  const slug = parts.reverse().find(p => /[a-z]/i.test(p) && p.includes('-')) || '';
  if (slug.split('-').filter(w => /[a-z]/i.test(w)).length < 3) return false;
  return !/review|theat|stage|musical|opera|play|critic|ballet|danc|broadway|west-?end/i.test(slug);
}

/**
 * @param {string} showId
 * @param {object} [deps] injectable for tests (BRO-2735): root, show, fetch
 *   (fetchPage-compatible), alert (routeAlert-compatible), emit (emitStage-
 *   compatible), dryRun, budget, explicitScope, now (() => Date), log,
 *   files (BRO-4408: newest-first file order from planPendingWork).
 */
async function processShow(showId, deps = {}) {
  const root = deps.root || REVIEW_TEXTS_ROOT;
  const fetchPageImpl = deps.fetch || runFetchCache;
  const alert = deps.alert || defaultRouteAlert;
  const emit = deps.emit || emitStage;
  const dry = deps.dryRun !== undefined ? deps.dryRun : dryRun;
  const budget = deps.budget || timeBudget;
  const explicitScope = deps.explicitScope !== undefined ? deps.explicitScope : !!(showArg || showsArg);
  const now = deps.now || (() => new Date());
  const triageOnlyRun = deps.triageOnly !== undefined ? deps.triageOnly : triageOnly;
  // Tests that inject a root also inject (or skip) the index; never read the live reviews.json for them.
  const heldIndex = deps.heldIndex !== undefined ? deps.heldIndex : (deps.root ? null : loadHeldIndex());
  const pendingDir = path.join(root, '_pending', showId);
  if (!fs.existsSync(pendingDir)) {
    console.log(`[${showId}] no _pending dir`);
    return { promoted: 0, kept: 0, rejected: 0, unrecoverable: 0, refetched: 0, tagged: 0, inspected: 0, tried: 0, candidates: 0, lastFile: null };
  }
  const show = deps.show !== undefined ? deps.show : loadShow(showId);
  const openingYear = show?.openingDate ? new Date(show.openingDate).getFullYear() : null;
  const files = deps.files || fs.readdirSync(pendingDir).filter(f => f.endsWith('.json'));
  console.log(`[${showId}] ${files.length} pending files to inspect (opening ${show?.openingDate || '?'})`);

  let promoted = 0, kept = 0, rejected = 0, droppedRedundant = 0, refetched = 0, urlBackfilled = 0, scoreMerged = 0;
  // BRO-7930: stubs newly settled (tagged junk, skipped-with-reason) this run, the files looked at, and the
  // last file reached (the rotation cursor). A run that inspects files and settles none is a "zero run".
  let tagged = 0, inspected = 0, lastFile = null;
  let tried = 0; // BRO-9893: links fetched for the first time, the only fetches whose failure says the drain is broken
  let skippedRecent = 0; // BRO-9893: text-less, nameless stubs left alone because their link was fetched in the last few days
  const skipRecent = deps.skipRecent !== undefined ? deps.skipRecent : allPending;
  let candidates = 0; // BRO-8023: stubs only a fetch can judge (left untouched by --triage-only)
  const redundantCopies = {}; // BRO-7945: settled out-of-window copies by kind (sibling | outside-all)
  // Zero-text + no-byline stubs replay could not recover (BRO-2735). Reported
  // after the loop — never a silent "keep".
  const unrecoverable = [];
  const noteUnrecoverable = (file, filepath, data, reason) => {
    // BRO-7078 (The Ask, BRO-6061): an rss stub filed before the identity rule
    // tightened (BRO-5627) kept alerting after the rule held for new input.
    // Once it is unrecoverable anyway, replay the CURRENT rule on its stored
    // headline; a stub with no headline has no evidence and stays reported.
    // A thrown fetch (timeout, block) may be transient and the tag is
    // permanent, so a failed fetch tags only on its third separate run.
    // Evidence is a stored headline, or (no headline, as on the real BRO-6061
    // stub) a descriptive url slug with no review cue that never names the show.
    const identityFails = data.source === 'rss-discovery' && show?.title
      && (data.title || data.articleTitle || isDescriptiveNonReviewSlug(data.url))
      && !require('./lib/rss-discovery').rssStubIdentityOk(data, show.title);
    let identityFinal = identityFails;
    if (identityFails && /^fetch (failed|returned no content)/.test(reason)) { // transient: 3 strikes (BRO-7078 review P2)
      const n = (Number(data.rssIdentityFetchFailures) || 0) + 1;
      identityFinal = n >= RSS_IDENTITY_FETCH_STRIKES;
      if (!identityFinal && !dry) {
        data.rssIdentityFetchFailures = n;
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not count strike: ${e.message}`); }
      }
    }
    if (identityFinal) {
      console.log(`  [${file}] rss identity reject at replay (headline/slug no longer match "${show.title}") — tagged, not a stuck review`);
      if (!dry) {
        data.rssIdentityRejected = true;
        data.rssIdentityRejectedReason = 'unrecoverable and no title/slug match to show at replay (BRO-7078)';
        data.rssIdentityRejectedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      return;
    }
    console.log(`  [${file}] UNRECOVERABLE: no text, no byline (${reason}) — kept in _pending, reported below`);
    unrecoverable.push({ file, filepath, data, reason, outletId: data.outletId || null, url: data.url || null });
    if (/^fetch returned no content/.test(reason)) recordFetchFailure(filepath, data, dry); // fetch-failed is counted in the catch; 'no url' / 'no byline' are not fetch failures
    stampFetchAttempt(filepath, data, dry, now().toISOString(), 'unrecoverable'); // BRO-8023: attempted, owner alerted
  };
  // A triage-only pass never fetches, so it cannot know a show has no unrecoverable stubs: never resolve on it.
  // Same for a pass that skipped a recently fetched stub (BRO-9893).
  const finish = (extra = {}) => ({ promoted, kept, rejected, droppedRedundant, urlBackfilled, scoreMerged, refetched, tagged, inspected, tried, lastFile, redundantCopies, candidates, ...reportUnrecoverable(!extra.budgetExceeded && !triageOnlyRun && !skippedRecent), ...extra });
  const reportUnrecoverable = (scanComplete = false) => {
    if (unrecoverable.length === 0) {
      // BRO-6338: a full scan with nothing unrecoverable closes the show's alert
      // condition, so the folded digest card's check-alert-condition-absent can pass.
      if (scanComplete && !dry) {
        try { (deps.resolve || defaultResolveCondition)(`${PENDING_UNRECOVERABLE_STAGE}:${showId}`, { reason: 'no unrecoverable _pending stubs on a complete scan' }); } catch (e) { console.log(`  resolve failed: ${e.message}`); }
      }
      return { unrecoverable: 0 };
    }
    const alertable = shouldAlertUnrecoverable(show, { explicitScope, nowMs: now().getTime() });
    console.log(`  ⚠ [${showId}] ${unrecoverable.length} pending-unrecoverable stub(s)${alertable ? '' : ' (outside post-opening week — logged, not alerted)'}`);
    if (!alertable) {
      // BRO-7078: outside the alert window nothing re-checks this show's condition,
      // so one opened in the post-opening week stayed open forever (18 of 41 open
      // pending-unrecoverable conditions were past their window). A complete scan
      // that would not alert closes it; the stubs stay listed in the log.
      if (scanComplete && !dry) {
        try { (deps.resolve || defaultResolveCondition)(`${PENDING_UNRECOVERABLE_STAGE}:${showId}`, { reason: 'outside the post-opening alert window on a complete scan' }); } catch (e) { console.log(`  resolve failed: ${e.message}`); }
      }
      return { unrecoverable: unrecoverable.length, alerted: false };
    }
    for (const u of unrecoverable) {
      if (u.data.pendingUnrecoverableAt) continue; // one stage event per stub, not per run
      if (dry) { console.log(`  DRY → would emit ${PENDING_UNRECOVERABLE_STAGE} for ${u.file}`); continue; }
      emit({
        showId, stage: PENDING_UNRECOVERABLE_STAGE,
        reviewKey: `${u.outletId || 'unknown'}:unknown:${u.url || u.file}`,
        metadata: { file: u.file, reason: u.reason, outletId: u.outletId, url: u.url, source: 'replay-pending-bylines' },
      });
      u.data.pendingUnrecoverableAt = now().toISOString();
      try { fs.writeFileSync(u.filepath, JSON.stringify(u.data, null, 2)); } catch (e) { console.log(`  [${u.file}] could not stamp: ${e.message}`); }
    }
    const payload = unrecoverableAlertPayload(showId, unrecoverable);
    if (dry) {
      console.log(`  DRY → would routeAlert(${payload.conditionKey}, disposition ${payload.disposition})`);
      return { unrecoverable: unrecoverable.length, alerted: false };
    }
    // Fire-and-record; an alert failure must not abort the drain of other shows.
    const sent = Promise.resolve().then(() => alert(payload)).catch(e => console.log(`  alert failed: ${e.message}`));
    return { unrecoverable: unrecoverable.length, alerted: true, alertPromise: sent };
  };
  for (const file of files) {
    if (budget.exceeded()) {
      console.log(`  ⏱ Time budget (${budget.minutes} min) reached — remaining files (and shows) deferred to next run.`);
      return finish({ budgetExceeded: true });
    }
    const filepath = path.join(pendingDir, file);
    lastFile = file;
    let data;
    try { data = JSON.parse(fs.readFileSync(filepath, 'utf8')); } catch (e) {
      // BRO-7930: one unreadable stub must not wedge the sweep before its cursor is saved.
      console.log(`  [${file}] unreadable (${e.message}) — skipped`);
      verdictCount('unreadable');
      kept++;
      continue;
    }
    // BRO-8194: settle (tag with a typed reason, keep on disk). The drain never deletes an unpromoted stub.
    // Returns false when the tag did not persist (the guard refused or threw): the caller must not count progress.
    const settleStub = (reason) => {
      if (dry) return true;
      data.promoteSkippedReason = reason;
      data.promoteSkippedAt = now().toISOString();
      try {
        const res = require('./lib/review-write-guard').safeWriteReview(filepath, data);
        if (res && res.wrote === false) { console.log(`  [${file}] could not tag: ${res.skipped || 'write refused'}`); return false; }
        return true;
      } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); return false; }
    };
    // BRO-8065: a stub whose url is a bot-wall interstitial gets the guarded article url back. A skip that was
    // decided from the wall's url alone (it named no show) is re-opened, so the real review is fetched.
    // Another writer (the write guard) may have unwrapped the url first: the url-only skip is re-opened either way.
    const unwrapped = require('./lib/non-review-url-patterns').unwrapChallengeUrl(data.url);
    const wallSkip = (unwrapped || data.challengeUrlUnwrappedFrom) && !data.reopenedFromSkip
      && URL_ONLY_SKIP_RE.test(String(data.promoteSkippedReason || ''));
    if (unwrapped || wallSkip) {
      if (unwrapped) {
        console.log(`  [${file}] url was a bot-wall page — restored ${unwrapped}${dry ? ' (DRY)' : ''}`);
        data.challengeUrlUnwrappedFrom = data.url;
        data.url = unwrapped;
      }
      if (wallSkip) {
        data.reopenedFromSkip = data.promoteSkippedReason;
        data.promoteSkippedReason = null; data.promoteSkippedAt = null; // null, not delete: the write guard merges absent keys back
      }
      if (!dry) {
        try {
          require('./lib/review-write-guard').safeWriteReview(filepath, data);
          // Re-read: the guard clears url-derived fields and may refuse the url (a human pin); work from disk.
          data = JSON.parse(fs.readFileSync(filepath, 'utf8'));
        } catch (e) { console.log(`  [${file}] could not restore url: ${e.message}`); }
      }
      verdictCount(unwrapped && !require('./lib/non-review-url-patterns').isChallengeUrl(data.url) ? 'restored:bot-wall url' : 'restored:bot-wall skip re-opened');
    }
    // Already evaluated and skipped on a prior run — don't re-fetch the URL. Not counted as inspected:
    // settled junk stays in _pending forever and would make a healthy quiet drain look stalled.
    if (data.promoteSkippedReason) {
      verdictCount(`settled earlier: ${verdictBucket(data.promoteSkippedReason)}`);
      kept++;
      continue;
    }
    inspected++;
    // Tagged by sweep-rss-pending-junk.js (task #1073): the pre-fix RSS
    // openingWindow branch attributed unrelated theater-section articles
    // (obituaries, awards coverage) to whatever show opened that week. These
    // fail the identity check permanently — never fetch, never count as
    // drain candidates.
    if (data.rssIdentityRejected) {
      verdictCount('settled earlier: rss identity reject');
      kept++;
      continue;
    }
    // BRO-7078: a stub filed at an off-topic section URL (film/TV review
    // section, sport, obituary) before discovery refused them is never a
    // review: skip it without a fetch and never report it unrecoverable.
    const offTopic = require('./lib/non-review-url-patterns').offTopicSectionReason(data.url);
    if (offTopic) {
      console.log(`  [${file}] ${offTopic} URL — not a review, skipped without fetch`);
      verdictCount(`junk: ${offTopic} URL`);
      if (!dry) {
        data.promoteSkippedReason = `${offTopic} URL, not a review (BRO-7078)`;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }
    // BRO-6321: an rss-discovery stub whose headline AND url slug do not name the
    // show (celebrity-baby news filed under the musical "Baby") is junk, not a
    // stuck review. Tag it like the sweep does so it never reaches the alert.
    // Other titles are re-judged only once the stub proves unrecoverable
    // (noteUnrecoverable, BRO-7078), so a tag never stops a fetch that could work.
    if (data.source === 'rss-discovery' && show?.title && require('./lib/generic-title-guard').genericSingleWordTitle(show.title)) {
      const identityOk = require('./lib/rss-discovery').rssStubIdentityOk(data, show.title);
      if (!identityOk) {
        console.log(`  [${file}] rss identity reject (no title/slug match to "${show.title}") — tagged, not a stuck review`);
        verdictCount('junk: rss identity reject');
        if (!dry) {
          data.rssIdentityRejected = true;
          data.rssIdentityRejectedReason = 'no title/slug match to show at replay (BRO-6321)';
          data.rssIdentityRejectedAt = now().toISOString();
          try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
        }
        tagged++;
        kept++;
        continue;
      }
    }
    // BRO-7930: a stub whose url names no identity for a numeric / 1-2 letter / generic bare title ("13", "G", "Da",
    // "The Story") is a discovery fluke (Daily Mail restaurant pages under 44-off-broadway-2025), never a stuck review.
    if (show?.title && require('./lib/generic-title-guard').genericSingleWordTitle(show.title, { shortNumeric: true })
        && !require('./lib/generic-title-guard').passesGenericTitleIdentity(data.url || '', show.title, { shortNumeric: true })
        && !(data.source === 'submit-review-form' || data.source === 'manual-user-request')) {
      console.log(`  [${file}] url carries no identity for the bare title "${show.title}" — tagged, not a stuck review (BRO-7930)`);
      verdictCount('junk: url has no identity for the bare title');
      if (!dry) {
        data.promoteSkippedReason = `url has no identity for the bare title "${show.title}" (BRO-7930)`;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }
    const url = data.url;
    if (!url) {
      // BRO-8195: judged on its own outlet--critic name and date (Theatre Record stubs carry no url, ever).
      const exists = (sid, name) => fs.existsSync(path.join(root, sid, name));
      const nu = pendingTriage.noUrlStubVerdict(data, { show, allShows: deps.allShows || (deps.root ? [] : loadAllShows()), file,
        showHasFile: (name) => exists(showId, name),
        siblingHasFile: (sid, name) => exists(sid, name) || exists(path.join('_pending', sid), name) });
      if (nu && nu.verdict === 'rehome') {
        const out = rehomeStubFile({ root, file, fromShowId: showId, toShowId: nu.sibling, data, publishDate: nu.publishDate, nowIso: now().toISOString(), dry });
        if (out === 'rehomed') {
          console.log(`  [${file}] triage: ${nu.reason} — rehomed to ${nu.sibling} (BRO-8195)`);
          verdictCount('rehomed: url-less stub to its sibling');
          redundantCopies.rehomed = (redundantCopies.rehomed || 0) + 1;
          tagged++; kept++;
          continue;
        }
      }
      if (nu && nu.verdict === 'junk') {
        console.log(`  [${file}] triage: ${nu.reason} — tagged (BRO-8195)`);
        verdictCount('junk: url-less duplicate');
        if (!dry) {
          data.promoteSkippedReason = `${nu.reason} (BRO-8195 triage)`;
          data.promoteSkippedAt = now().toISOString();
          try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
        }
        tagged++; kept++;
        continue;
      }
      console.log(`  [${file}] no URL — skip`);
      verdictCount('no url');
      if (isUnrecoverablePendingStub(data, null)) noteUnrecoverable(file, filepath, data, 'no URL to re-fetch');
      kept++;
      continue;
    }

    // Already landed (BRO-4271): a byline-less textless stub whose url a
    // primary file for this show already carries is a leftover, not a pending
    // review. School Girls 2026 kept two such nysr--<hash> stubs after the BWW
    // roundup created nysr--steven-suskin / nysr--frank-scheck from the same
    // urls; they had to be deleted by hand. A stub with text is kept.
    const landed = findExistingFileForUrl(showId, data.outletId, url, root);
    let landedData = null;
    if (landed) { try { landedData = JSON.parse(fs.readFileSync(path.join(root, showId, landed), 'utf8')); } catch { landedData = null; } }
    if (isRedundantPendingStub(data, landed) && removePendingStubAsFiled(filepath, path.join(root, showId), url, dry)) {
      console.log(`  [${file}] url already filed as ${landed} — dropping textless pending stub`);
      verdictCount('duplicate: url already filed for this show');
      droppedRedundant++;
      continue;
    }

    const settle = landed ? sameArticleSettleReason(data, landedData, landed) : null;
    if (settle) {
      console.log(`  [${file}] ${settle} — tagged, not fetched`);
      verdictCount(`settled: ${verdictBucket(settle)}`);
      if (!dry) {
        data.promoteSkippedReason = settle;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }

    // BRO-8023: the no-fetch triage. A url another show already scores, a non-review section/listing, or a
    // stub date outside the production window is settled here (tagged, KEPT), never fetched.
    const allShowsForSiblings = deps.allShows || (deps.root ? [] : loadAllShows());
    const tri = pendingTriage.triagePendingStub(data, { showId, show, heldIndex, allShows: allShowsForSiblings, sameTitleShows: sameTitleShowsOf(show, deps),
      siblingHasCopy: (sid) => siblingHoldsSameUrl({ root, toShowId: sid, file, url }), showTitleOf: (id) => ((deps.allShows || (deps.root ? [] : loadAllShows())).find(sh => sh.id === id) || {}).title });
    if (tri.verdict === 'rehome') {
      console.log(`  [${file}] triage: ${tri.reason} — rehomed to ${tri.sibling} (BRO-8090)`);
      const out = rehomeStubFile({ root, file, fromShowId: showId, toShowId: tri.sibling, data, publishDate: tri.publishDate, nowIso: now().toISOString(), dry });
      if (out === 'sibling-copy-settled') {
        // The owner's copy of this url is settled there: never move a second copy over it. This misfiled copy
        // is settled in place too (BRO-8195): left untagged it counted as open forever and was re-triaged
        // every run (private-lives-1975 holding the 2011 revival's NYT review).
        console.log(`  [${file}] ${tri.sibling} holds a settled copy of this url — settled in place (BRO-8090/BRO-8195)`);
        verdictCount('settled: sibling holds a settled copy');
      }
      if ((out === 'sibling-has-copy' || out === 'sibling-copy-settled') && !dry) {
        data.promoteSkippedReason = out === 'sibling-copy-settled'
          ? `belongs to same-title production ${tri.sibling}, whose _pending copy is already settled (BRO-8195)`
          : `belongs to same-title production ${tri.sibling}, whose _pending copy already carries it (BRO-8090)`;
        // Same settle kind as the post-fetch path for this case (promoteSettled 'sibling-settled').
        data.promoteSettled = out === 'sibling-copy-settled' ? 'sibling-settled' : 'sibling'; data.promoteSettledSibling = tri.sibling; data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      const copyKey = out === 'sibling-copy-settled' ? 'sibling-settled' : 'rehomed';
      redundantCopies[copyKey] = (redundantCopies[copyKey] || 0) + 1;
      tagged++;
      kept++;
      continue;
    }
    if (tri.verdict === 'junk') {
      console.log(`  [${file}] triage: ${tri.reason} — tagged, not fetched (BRO-8023)`);
      verdictCount(`junk: ${verdictBucket(tri.reason)}`);
      if (!dry) {
        data.promoteSkippedReason = `${tri.reason} (BRO-8023 triage)`;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }

    // Pre-promotion filters: don't bother fetching wrong-production URLs.
    if (NON_MET_OPERA_URL_MARKERS && hasNonMetOperaUrlMarker(url, operaHouseForVenue((show || {}).venue)).rejected) {
      // BRO-8194: settled with a typed reason and KEPT, never deleted (a reject must leave a trace).
      console.log(`  [${file}] REJECT: non-Met opera house URL — tagged, kept`);
      verdictCount('rejected: non-Met opera house url');
      if (settleStub('non-Met opera house url (BRO-8194 reject)')) rejected++;
      kept++;
      continue;
    }
    if (openingYear) {
      const badYear = require('./lib/url-year-guard').urlYearConflict(url, openingYear, show?.title);
      // A declared earlier run or tour leg in that year is this production's own coverage (BRO-8065 review).
      const runYears = [...((show && show.priorRuns) || []), ...((show && show.tourLegs) || [])].flatMap((r) => {
        const ys = Object.values(r || {}).map((v) => Number((String(v).match(/^((?:19|20)\d{2})-/) || [])[1])).filter(Boolean);
        return ys.length ? Array.from({ length: Math.max(...ys) - Math.min(...ys) + 1 }, (_, i) => Math.min(...ys) + i) : [];
      });
      if (badYear && !runYears.includes(Number(badYear))) {
        console.log(`  [${file}] REJECT: URL year ${badYear} > ±1y from ${openingYear} — tagged, kept`);
        verdictCount('rejected: url year more than a year from opening');
        if (settleStub(`url year ${badYear} is more than a year from opening ${openingYear} (BRO-8194 reject)`)) rejected++;
        kept++;
        continue;
      }
    }

    if (triageOnlyRun) { candidates++; kept++; verdictCount(tri.verdict === 'duplicate' ? 'duplicate: url already scored for this show (needs fetch to settle)' : 'candidate: needs a fetch'); continue; }
    if (skipRecent && drainState.fetchedRecently(data, now().getTime())) {
      verdictCount(`waiting: link fetched in the last ${drainState.REFETCH_AFTER_DAYS} days`);
      if (isUnrecoverablePendingStub(data, null)) skippedRecent++; // may still be what the show's alert is about
      kept++;
      continue;
    }
    if (!data.pendingFetchAttemptedAt) tried++;
    verdictCount('fetched'); // BRO-8023: a fetch candidate, left for the fetching drain

    let byline = null;
    let bylineFromStubText = false;
    let html = null;
    let publishDate = null;
    let fetchResult = null;
    try {
      const result = await fetchPageImpl(url);
      fetchResult = result;
      html = result?.content;
      if (!html) {
        console.log(`  [${file}] fetch returned no content — keep`);
        stampFetchAttempt(filepath, data, dry, now().toISOString(), 'no-content');
        if (isUnrecoverablePendingStub(data, null)) noteUnrecoverable(file, filepath, data, 'fetch returned no content');
        kept++;
        continue;
      }
      publishDate = extractPublishDate(html, url);
      // Validate BEFORE promoting. _pending for open shows holds junk beyond real
      // stranded reviews (Beetlejuice exposed this 2026-06-04): aggregator URLs
      // misattributed to an outlet (a westendtheatre roundup filed under 'telegraph'
      // fabricates a fake Telegraph review with the roundup author's byline), same-title
      // wrong-production articles (the Beetlejuice *film* / a Tim Burton interview filed
      // under 'times-uk'), and wrong-show hits. Promoting these contaminates the show.
      const rejectReason = pendingPromoteRejectReason(url, html, show, publishDate);
      if (isInconclusiveReject(rejectReason)) {
        // BRO-8090: an opaque url whose page does not name the show is "cannot tell", not "not this show". Left
        // unsettled (never tagged) so a later fetch or a human still sees it as a candidate.
        console.log(`  [${file}] ${rejectReason} — not settled, kept as a candidate`);
        stampFetchAttempt(filepath, data, dry, now().toISOString(), 'opaque-url-inconclusive');
        kept++;
        continue;
      }
      if (rejectReason) {
        // KEEP, never delete. The URL-level checks have false positives (outlets file
        // real theatre reviews under odd sections). Deleting was irreversible data loss (ship-check 2026-06-05).
        // BRO-7945/BRO-8090: an out-of-window copy whose date sits inside exactly one same-title sibling's window
        // BELONGS to that sibling: rehome it there (or settle as a duplicate if the sibling already holds the url).
        // Outside every same-title window = settled junk. Nothing is deleted.
        let settle = null;
        if (/is outside this production's window|date-out-of-window/.test(rejectReason)) {
          const allSh = deps.allShows || loadAllShows();
          const r = resolveOutOfWindowStub({ show, allShows: allSh, publishDate, stub: data,
            hasCopy: (sid) => siblingHoldsSameUrl({ root, toShowId: sid, file, url }),
            holdsUrl: (sid) => !!(heldIndex && (heldIndex.get(pendingTriage.normalizeReviewUrl(url)) || new Set()).has(sid)) });
          if (r.kind === 'rehome') {
            const out = rehomeStubFile({ root, file, fromShowId: showId, toShowId: r.sibling, data, publishDate: String(publishDate).slice(0, 10), nowIso: now().toISOString(), dry });
            console.log(`  [${file}] ${rejectReason}; belongs to ${r.sibling} — ${out} (BRO-8090)`);
            if (out === 'rehomed') { redundantCopies.rehomed = (redundantCopies.rehomed || 0) + 1; tagged++; kept++; continue; }
            settle = out === 'sibling-copy-settled'
              // Fetched and rejected here, so it must settle (no re-fetch every run); say the owner's copy is settled.
              ? { kind: 'sibling-settled', reason: `${rejectReason}; belongs to same-title production ${r.sibling}, whose _pending copy of this url is itself settled (BRO-8090)` }
              : { kind: 'sibling', reason: `${rejectReason}; belongs to same-title production ${r.sibling}, whose _pending copy carries it (BRO-7945)`, sibling: r.sibling };
          } else if (r.kind === 'duplicate') {
            settle = { kind: 'sibling', reason: `${rejectReason}; belongs to same-title production ${r.sibling}, which already holds this url (BRO-8090)`, sibling: r.sibling };
          } else {
            settle = { kind: r.kind, reason: rejectReason };
          }
          redundantCopies[settle.kind] = (redundantCopies[settle.kind] || 0) + 1;
        }
        console.log(`  [${file}] SKIP (kept in _pending): ${settle ? settle.reason : rejectReason}`);
        data.promoteSkippedReason = settle ? settle.reason : rejectReason;
        if (settle) { data.promoteSettled = settle.kind; if (settle.sibling) data.promoteSettledSibling = settle.sibling; }
        data.promoteSkippedAt = new Date().toISOString();
        if (!dry) fs.writeFileSync(filepath, JSON.stringify(data, null, 2));
        tagged++;
        kept++;
        continue;
      }
      // BRO-7798: shared reader first, meta fallback unless an outlet rule said "nobody" (the meta
      // tags hold the posting editor there).
      byline = readPageBylineWithMetaFallback({ html, url: data.url, outletId: data.outletId });
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 80);
      console.log(`  [${file}] fetch failed: ${msg} — keep`);
        stampFetchAttempt(filepath, data, dry, now().toISOString(), 'fetch-failed');
      recordFetchFailure(filepath, data, dry);
      if (isUnrecoverablePendingStub(data, null)) noteUnrecoverable(file, filepath, data, `fetch failed: ${msg}`);
      kept++;
      continue;
    }

    // Re-fetch path (BRO-2735): a stub with a URL but no body is REBUILT from
    // this fetch — a fresh record carrying only the stub's identity/provenance
    // fields plus the recovered body — never patched field-by-field. The
    // recoveryPatch gates (show-match, production window, tier) are the same
    // ones the landed-stub empty-body retry uses.
    if (isZeroTextPendingStub(data)) {
      const hasNamedByline = byline && byline !== 'Unknown';
      const patch = recoveryPatch(hasNamedByline ? { ...data, criticName: byline } : data, fetchResult, show);
      if (patch) {
        data = buildRefetchedPendingRecord(data, patch, now().toISOString());
        refetched++;
        console.log(`  [${file}] re-fetched body rebuilt (${patch.wordCount || '?'} words, ${patch.contentTier})`);
      }
    }

    // BRO-8195: the page gave no byline but the stub's own text prints one ("Review by Evan Prenter" under an
    // All That Dazzles headline whose page author is the shared "Sam - Admin" account). The same reader the
    // corpus backfill uses; without it these stubs sat open as "no byline detected" every run.
    if ((!byline || byline === 'Unknown') && data.fullText) {
      let showFiles = [];
      try { showFiles = fs.readdirSync(path.join(root, showId)); } catch { /* no show dir yet */ }
      const printed = pendingTriage.textBylineFallback(data, show, showFiles);
      if (printed) { console.log(`  [${file}] byline from the stub's own text: ${printed} (BRO-8195)`); byline = printed; bylineFromStubText = true; }
    }

    // BRO-8023: the byline is the show's own playwright/composer: a venue or listing page, never a review.
    if (byline && pendingTriage.bylineIsShowCreator(byline, show)) {
      console.log(`  [${file}] byline "${byline}" is on the show's creative team — not a review, tagged`);
      if (!dry) {
        data.promoteSkippedReason = `page byline "${byline}" is the show's own creative team, not a critic (BRO-8023)`;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }

    if (!byline || byline === 'Unknown') {
      if (isUnrecoverablePendingStub(data, null)) {
        noteUnrecoverable(file, filepath, data, 'no byline in page and no recoverable body');
      } else if (pendingTriage.noBylineTerminalReason(data, show)) {
        data.promoteSkippedReason = pendingTriage.noBylineTerminalReason(data, show);
        data.promoteSkippedAt = now().toISOString();
        console.log(`  [${file}] no byline on fetched page — settled (BRO-8091)`);
        if (!dry) { try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); } }
        tagged++;
      } else {
        console.log(`  [${file}] no byline detected — keep in pending`);
        stampFetchAttempt(filepath, data, dry, now().toISOString(), 'no-byline');
        // A rebuilt body is still progress: persist it so the next run (or a
        // human) starts from the text, not an empty stub.
        if (data.pendingRefetchedAt && !dry) fs.writeFileSync(filepath, JSON.stringify(data, null, 2));
      }
      kept++;
      continue;
    }

    // Promote: rename to {outlet}--{critic-slug}.json + move to review-texts/{showId}/
    const criticSlug = normalizeCritic(byline);
    const newFilename = `${data.outletId}--${criticSlug}.json`;
    const newPath = path.join(root, showId, newFilename);

    // Don't overwrite an existing real file
    if (fs.existsSync(newPath)) {
      // BRO-7930: settle it instead of keeping it forever (43 of ~82 unresolved open-show stubs).
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(newPath, 'utf8')); } catch { /* unreadable primary: fall through to keep */ }
      const verdict = existing ? classifyTargetCollision(data, existing) : null;
      // BRO-8202: same article under another url form (WOS id) or a primary with no url: backfill the url, never mislabel.
      let idDateSame = false;
      if (existing && verdict === 'same-article' && !urlsSameArticle(data.url, existing.url) && sameArticleByIdOrDate(data, existing)) {
        idDateSame = true;
        if (!existing.url && data.url) {
          if (!dry) {
            existing.url = data.url;
            try { require('./lib/review-write-guard').safeWriteReview(newPath, existing); urlBackfilled++; } catch (e) { console.log(`  [${file}] could not backfill url: ${e.message}`); }
          } else urlBackfilled++;
          console.log(`  [${file}] ${dry ? 'would backfill' : 'backfilled'} url onto ${newFilename}`);
        }
      }
      // BRO-8218: a same-article url-variant stub's star rating belongs on the primary (stars are score bands);
      // copy it only when the primary has none, then the stub settles normally below.
      if (idDateSame && present(data.originalScore) && !present(existing.originalScore) && !require('./lib/score-extractors').publishesNoCriticRating(existing.outletId, existing)) {
        if (!dry) {
          existing.originalScore = data.originalScore;
          try { require('./lib/review-write-guard').safeWriteReview(newPath, existing); scoreMerged++; } catch (e) { console.log(`  [${file}] could not merge originalScore: ${e.message}`); delete existing.originalScore; }
        } else scoreMerged++;
        console.log(`  [${file}] ${dry ? 'would merge' : 'merged'} originalScore "${data.originalScore}" onto ${newFilename} (BRO-8218)`);
      }
      if (idDateSame && !SCORE_FIELDS.some((k) => present(data[k]) && !present(existing[k])) && !isRedundantPendingStub(data, newFilename)) {
        if (settleStub(`same article as ${newFilename} (url variant) (BRO-8202)`)) tagged++;
        kept++;
        continue;
      }
      // Only drop a stub that carries nothing the primary lacks (no score / excerpt / longer body).
      if (verdict === 'same-article' && isRedundantPendingStub(data, newFilename)) {
        if (removePendingStubAsFiled(filepath, path.join(root, showId), url, dry)) {
          console.log(`  [${file}] ${dry ? 'DRY → would drop' : 'dropping'}: ${newFilename} already carries this url`);
          droppedRedundant++;
          continue;
        }
        // BRO-8194: same article under another link form: settle with the file it collides with, never delete.
        console.log(`  [${file}] ${newFilename} already carries this article (other url form) — tagged, kept`);
        if (settleStub(`collision-with-existing-critic-file: ${newFilename} (same article, BRO-8194)`)) tagged++;
        kept++;
        continue;
      }
      if (verdict === 'different-article') {
        console.log(`  [${file}] ${newFilename} is the same critic's OTHER article — tagged, cannot take that filename`);
        if (!dry) {
          data.promoteSkippedReason = `byline resolves to ${newFilename}, which already holds a different article (BRO-7930)`;
          data.promoteSkippedAt = now().toISOString();
          try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
        }
        tagged++;
        kept++;
        continue;
      }
      const settleAfter = verdict === 'same-article' ? sameArticleSettleReason(data, existing, newFilename) : null;
      if (settleAfter) {
        console.log(`  [${file}] ${settleAfter} — tagged`);
        if (!dry) {
          data.promoteSkippedReason = settleAfter;
          data.promoteSkippedAt = now().toISOString();
          try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
        }
        tagged++;
        kept++;
        continue;
      }
      console.log(`  [${file}] would-be target ${newFilename} already exists — keep pending`);
      // BRO-8023: record why it stays open (a score/excerpt/body the primary lacks needs a merge), so the floors
      // report counts it as attempted rather than an untouched gap.
      stampFetchAttempt(filepath, data, dry, now().toISOString(), `target-exists:${newFilename}`);
      if (data.pendingRefetchedAt && !dry) fs.writeFileSync(filepath, JSON.stringify(data, null, 2)); // keep the rebuilt body
      kept++;
      continue;
    }

    // Same URL already promoted under a DIFFERENT critic name (rotating-byline
    // outlets like Times UK / WhatsOnStage) — file this as a duplicate instead
    // of a second primary. Prevents byline-explosion clusters at the source.
    const existingSameUrl = findExistingFileForUrl(showId, data.outletId, url, root);
    if (existingSameUrl && existingSameUrl !== newFilename) {
      data.criticName = byline;
      data.bylineSource = 'replay-pending-bylines';
      data.bylineExtractedAt = new Date().toISOString();
      data.duplicateOf = existingSameUrl;
      data.duplicateTextOf = existingSameUrl;
      data.duplicateReason = 'same-url-different-byline-extraction';
      if (publishDate && !data.publishDate) data.publishDate = publishDate;
      if (dry) {
        console.log(`  [${file}] DRY → would file as duplicateOf ${existingSameUrl} (byline: ${byline}, same URL already promoted)`);
        promoted++;
        continue;
      }
      if (!fs.existsSync(path.dirname(newPath))) fs.mkdirSync(path.dirname(newPath), { recursive: true });
      stampIngestOrigin(data);
      fs.writeFileSync(newPath, JSON.stringify(data, null, 2));
      fs.unlinkSync(filepath);
      console.log(`  [${file}] PROMOTED as duplicateOf ${existingSameUrl} → ${newFilename} (byline: ${byline}, same URL already promoted)`);
      promoted++;
      continue;
    }

    // BRO-7930: do not promote a file the rebuild would exclude on arrival (blocked/listing/non-review url, wrong production).
    const blockRule = promotionBlockRule({ ...data, criticName: byline, publishDate: data.publishDate || publishDate }, show, newPath);
    if (blockRule) {
      console.log(`  [${file}] ${dry ? 'DRY → would not promote' : 'not promoted'}: rebuild would exclude it (${blockRule}) — tagged`);
      if (!dry) {
        data.promoteSkippedReason = `rebuild would exclude the promoted file (${blockRule}) (BRO-7930)`;
        data.promoteSkippedAt = now().toISOString();
        try { require('./lib/review-write-guard').safeWriteReview(filepath, data); } catch (e) { console.log(`  [${file}] could not tag: ${e.message}`); }
      }
      tagged++;
      kept++;
      continue;
    }
    data.criticName = byline;
    data.bylineSource = bylineFromStubText ? 'replay-pending-bylines:stub-text' : 'replay-pending-bylines';
    data.bylineExtractedAt = new Date().toISOString();
    markEmptyBodyForRetry(data);
    // Persist the extracted date. The pre-fix promoted files carried
    // publishDate:null, so the downstream date guards (flag-wrong-production-by-date)
    // could not re-catch a wrong-production leak post-promotion either. Writing it
    // here closes both the promotion gate AND that second-layer gap.
    if (publishDate && !data.publishDate) data.publishDate = publishDate;

    if (dry) {
      console.log(`  [${file}] DRY → would promote to ${newFilename} (byline: ${byline})`);
      promoted++;
      continue;
    }

    if (!fs.existsSync(path.dirname(newPath))) fs.mkdirSync(path.dirname(newPath), { recursive: true });
    stampIngestOrigin(data); // BRO-8491: this raw write skips the create-time stamp in review-write-guard
    fs.writeFileSync(newPath, JSON.stringify(data, null, 2));
    fs.unlinkSync(filepath);
    console.log(`  [${file}] PROMOTED → ${newFilename} (byline: ${byline})`);
    promoted++;
  }

  return finish();
}

/** Count every .json file under _pending/<show>/ (the number the "growing" alert watches). */
function countPendingFiles(root = PENDING_ROOT) {
  let n = 0;
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      try { n += fs.readdirSync(path.join(root, d.name)).filter(f => f.endsWith('.json')).length; } catch { /* unreadable */ }
    }
  } catch { /* no _pending */ }
  return n;
}

/** BRO-7930: alert when sweeps resolve nothing for N runs, or when _pending keeps growing; resolve when healthy. */
async function raiseDrainHealthAlerts(history, deps = {}) {
  const alert = deps.alert || defaultRouteAlert;
  const resolve = deps.resolve || defaultResolveCondition;
  const h = drainState.evaluateDrainHealth(history);
  const last = history[history.length - 1] || {};
  const conds = [
    ['pending-drain-zero-promote', h.zeroPromote, {
      title: `_pending drain resolved nothing for ${h.zeroRuns} sweeps in a row`,
      description: `replay-pending-bylines.js fetched new links but promoted, dropped, rejected or tagged none for ${h.zeroRuns} consecutive --all-open/--all-pending runs (_pending holds ${last.pending}). The drain is stuck or starved.`,
      hint: 'Read the last enrich-reviews "Drain pending" step log; run node scripts/replay-pending-bylines.js --all-open --dry-run.',
    }],
    ['pending-drain-growth', h.growth, {
      title: `_pending grew by ${h.delta} files over ${drainState.GROWTH_RUNS} sweeps`,
      description: `The _pending backlog rose on every one of the last ${drainState.GROWTH_RUNS} sweeps (now ${last.pending}): intake is outrunning the drain, or a discovery path is writing junk.`,
      hint: 'Check which show dirs grew: du over data/review-texts/_pending; look for a bare-title show (generic-title-guard).',
    }],
  ];
  // BRO-8089: open (unsettled) candidates per era rising week over week = intake is outrunning the drain.
  const og = drainState.evaluateOpenGrowth(history);
  conds.push(['pending-open-growth', og.firing, {
    title: `_pending open stubs rose week over week: ${og.eras.map((e) => `${e.era} ${e.from}->${e.to}`).join(', ')}`,
    description: `Unsettled _pending stubs grew by ${og.eras.map((e) => `${e.delta} (${e.era})`).join(', ')} since last week's sweep. Producers are writing stubs the drain has not settled; the intake triage (scripts/lib/pending-intake.js) should stop junk at the source.`,
    hint: 'Run: node scripts/replay-pending-bylines.js --all-pending --triage-only --dry-run, group by source; add the missing triage rule or fix the producer.',
  }]);
  for (const [conditionKey, firing, body] of conds) {
    try {
      // BRO-8089: open-stub growth is machine-fixable (a missing triage rule or a producer emitting junk), so it
      // files a dispatchable Fix card (ACTION), not a digest line; the others stay digest.
      const disp = conditionKey === 'pending-open-growth'
        ? { disposition: 'auto', cardAction: 'Fix', severity: 'error', cooldownHours: 168 }
        : { disposition: 'digest', severity: 'warning', cooldownHours: 24 };
      if (firing) await alert({ conditionKey, ...body, ...disp });
      else await resolve(conditionKey, { reason: 'drain healthy on the latest sweep' });
    } catch (e) { console.log(`  drain alert ${conditionKey} failed: ${e.message}`); }
  }
  return h;
}

module.exports = {
  inShard,
  pendingPromoteRejectReason,
  isInconclusiveReject,
  NON_THEATRE_SECTIONS,
  findExistingFileForUrl,
  isRedundantPendingStub,
  sameTrailingArticleId,
  nearSameArticleUrl,
  nextFetchFailureCount,
  stampFetchAttempt,
  primaryBodyIsSound,
  sameArticleSettleReason,
  // Liveness of the --all-open scope (audit S7-T7) — exported for
  // tests/unit/show-liveness.test.mjs.
  PENDING_DRAIN_LIVE_STATUSES,
  pendingDrainLivenessOptions,
  isPendingDrainEligible,
  parseClosedWithinDays,
  // BRO-2735
  processShow,
  shouldAlertUnrecoverable,
  unrecoverableAlertPayload,
  PENDING_UNRECOVERABLE_STAGE,
  // BRO-7930
  planPendingWork,
  countPendingFiles,
  raiseDrainHealthAlerts,
};

if (require.main === module) {
  (async () => {
    const ids = showIds();
    // BRO-3999: landed textless stubs are outside _pending, including shows
    // with NO pending directory. The existing opening-night and 6-hourly /
    // weekly enrichment callers persist these repairs in the private repo.
    const showData = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
    const shows = showData.shows || showData;
    const retryIds = allPending ? undefined : allOpen
      ? shows.filter(show => isPendingDrainEligible(show, closedWithinDays)).map(show => show.id)
      : ids;
    // --skip-empty-body-retry (BRO-7004): the poller's per-show press-night drain shares timeBudget
    // with this phase, so a retry pass could spend the whole budget before the first _pending stub.
    // A shard runs beside its siblings: the shared retry phase would fetch the same stubs n times (BRO-8023).
    if (!args.includes('--skip-empty-body-retry') && !triageOnly && !shardArg) {
      const retried = await retryEmptyBodyReviews({ root: REVIEW_TEXTS_ROOT, shows, showIds: retryIds, dryRun,
      cooldownHours: showArg || showsArg ? 1 : 6,
      budget: createRunBudget(Math.min(2, timeBudget.minutes || 2)) });
      require('./lib/flag-copies-after-naming').flagCopiesAfterNaming((retried && retried.namedShows) || []);
    }
    const scopeNote = allOpen && closedWithinDays > 0 ? ` (open/previews + closed within ${closedWithinDays}d)` : '';
    console.log(`Processing ${ids.length} show(s)${scopeNote}${dryRun ? ' [DRY RUN]' : ''}\n`);

    let totalPromoted = 0, totalKept = 0, totalRejected = 0, totalDropped = 0, totalUnrecoverable = 0, totalRefetched = 0, totalTagged = 0, totalInspected = 0, totalTried = 0, totalCandidates = 0;
    const alertPromises = [];
    const settledTotals = {}; // BRO-7945: out-of-window copies settled this run (sibling | outside-all)
    // BRO-7930: sweeps rotate from a persisted cursor; the poller / --show runs stay newest-first.
    // BRO-8023: a triage-only or era-scoped batch is not a sweep: it must not move the rotation cursors or
    // write a drain-health history row (a no-fetch run would read as a zero-promote sweep).
    const sweep = (allOpen || allPending) && !triageOnly && !eraArg && !shardArg;
    const state = sweep ? drainState.loadState(REVIEW_TEXTS_ROOT) : null;
    const cursorPrefix = allPending ? '' : 'open_';
    // Recent = opened in the last 2 years (the owner's no-gaps scope), through the shared show data.
    const showById = new Map(shows.map(sh => [sh.id, sh]));
    const RECENT_MS = 730 * 864e5;
    const tierOf = id => { const o = Date.parse((showById.get(id) || {}).openingDate || ''); return Number.isFinite(o) && Date.now() - o <= RECENT_MS ? 'recent' : 'other'; };
    let plan, tierEnds = {};
    if (sweep) {
      const recentFirst = drainState.scopeTurn(state, allPending ? 'all-pending' : 'all-open') % 2 === 0;
      // --all-open and --all-pending walk different subsets: each keeps its own cursors so one cannot reset the other's pass.
      const t = rotateTiered(planPendingWork(ids, { raw: true }), { cursors: { recent: state.cursors[cursorPrefix + 'recent'] || null, other: state.cursors[cursorPrefix + 'other'] || null }, tierOf, recentFirst });
      plan = t.work; tierEnds = t.tierEnds;
      console.log(`Rotation: ${plan.reduce((n, p) => n + p.files.length, 0)} file(s) queued (${recentFirst ? 'recent-show files first' : 'older-show files first'}), cursors recent=${state.cursors[cursorPrefix + 'recent'] || '(top)'} other=${state.cursors[cursorPrefix + 'other'] || '(top)'}`);
    } else plan = planPendingWork(ids);
    const reached = { recent: null, other: null };
    let completedPass = true;
    for (const { showId: id, files } of plan) {
      const { promoted, kept, rejected, droppedRedundant, budgetExceeded, unrecoverable, refetched, tagged, inspected, tried, lastFile, redundantCopies, alertPromise, candidates } = await withSpendShow(id, () => processShow(id, { files }));
      totalCandidates += candidates || 0;
      for (const [k, n] of Object.entries(redundantCopies || {})) settledTotals[k] = (settledTotals[k] || 0) + n;
      totalPromoted += promoted;
      totalKept += kept;
      totalRejected += rejected || 0;
      totalDropped += droppedRedundant || 0;
      totalUnrecoverable += unrecoverable || 0;
      totalRefetched += refetched || 0;
      totalTagged += tagged || 0;
      totalInspected += inspected || 0;
      totalTried += tried || 0;
      if (lastFile) reached[tierOf(id)] = pathKey(id, lastFile);
      if (alertPromise) alertPromises.push(alertPromise);
      if (budgetExceeded) { completedPass = false; break; }
    }
    await Promise.all(alertPromises);

    console.log(`\n━━━ Replay complete ━━━`);
    console.log(`Promoted: ${totalPromoted}`);
    console.log(`Rejected (wrong-prod or wrong-year, tagged and kept): ${totalRejected}`);
    console.log(`Dropped (url already filed, stub had nothing extra): ${totalDropped}`);
    console.log(`Tagged as settled junk (skipped from now on): ${totalTagged}`);
    console.log(`Kept in _pending: ${totalKept}`);
    console.log(`  of which re-fetched body rebuilt: ${totalRefetched}`);
    console.log(`  out-of-window copies settled (BRO-7945): ${JSON.stringify(settledTotals)}; fetch requests ${runFetchCache.stats().calls}, unique URLs fetched ${runFetchCache.stats().unique} (cache hits ${runFetchCache.stats().cacheHits})`);
    console.log(`  of which UNRECOVERABLE (no text, no byline — see alerts above): ${totalUnrecoverable}`);
    if (triageOnly) console.log(`  of which fetch candidates (triage-only, not fetched): ${totalCandidates}`);
    if (VERDICTS.size) {
      const total = [...VERDICTS].filter(([k]) => !k.startsWith('restored:')).reduce((a, [, n]) => a + n, 0); // a restore also gets a verdict
      const junk = [...VERDICTS].filter(([k]) => /^(?:junk|settled|rejected|duplicate)/.test(k) && !/needs fetch/.test(k)).reduce((a, [, n]) => a + n, 0);
      console.log(`\nVerdict per stub (${total} stubs; settled/junk/duplicate ${junk} = ${total ? Math.round(100 * junk / total) : 0}%):`);
      for (const [k, n] of [...VERDICTS].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(6)}  ${k}`);
    }

    if (sweep) {
      // A tier that reached its last file finished its pass: its cursor resets so the next run starts at the top.
      // Otherwise it resumes after the last file reached. A tier not reached this run keeps its cursor.
      const nextCursors = { ...state.cursors };
      for (const tier of ['recent', 'other']) {
        if (reached[tier]) nextCursors[cursorPrefix + tier] = tierEnds[tier] && reached[tier] >= tierEnds[tier] ? null : reached[tier];
      }
      const pending = countPendingFiles();
      console.log(`Rotation: ${completedPass ? 'every queued file reached' : 'budget hit'}; next cursors recent=${nextCursors[cursorPrefix + 'recent'] || '(top)'} other=${nextCursors[cursorPrefix + 'other'] || '(top)'}; _pending now holds ${pending} file(s)`);
      if (!dryRun) {
        state.cursors = nextCursors;
        const scope = allPending ? 'all-pending' : 'all-open';
        state.turns = { ...state.turns, [scope]: drainState.scopeTurn(state, scope) + 1 };
        state.turn = (state.turn || 0) + 1;
        state.history.push({ at: new Date().toISOString(), scope: allPending ? 'all-pending' : 'all-open', promoted: totalPromoted, dropped: totalDropped, rejected: totalRejected, tagged: totalTagged, inspected: totalInspected, tried: totalTried, pending, openByEra: drainState.countOpenByEra(PENDING_ROOT) });
        drainState.saveState(REVIEW_TEXTS_ROOT, state);
        await raiseDrainHealthAlerts(state.history);
        // BRO-7930 limbo gate: every unflagged, unscored file older than the grace window gets a route.
        try {
          const { routeLimbo } = require('./lib/route-limbo');
          const r = routeLimbo({ apply: true, log: console.log });
          const stuck = r.counts.stuckRefetch || 0;
          try {
            if (stuck > 0) await defaultRouteAlert({ conditionKey: 'limbo-refetch-stuck', title: `${stuck} review file(s) routed to refetch 14+ days ago still have no scorable text`, description: 'route-limbo-reviews.js routed these files to refetch and the collector did not recover a scorable body. Run: node scripts/route-limbo-reviews.js --all-shows --list | grep refetch', hint: 'Open each URL; fix the extractor or mark the file rejected.', disposition: 'digest', severity: 'warning', cooldownHours: 72 });
            else defaultResolveCondition('limbo-refetch-stuck', { reason: 'no stuck refetch-routed limbo files' });
          } catch (e) { console.log(`  limbo alert failed: ${e.message}`); }
          console.log(`Limbo gate: ${r.counts.routed} routed (${JSON.stringify(r.counts.byRoute)}), ${r.counts.grace} still inside the ${r.graceDays}-day grace window`);
        } catch (e) { console.log(`Limbo gate failed: ${e.message}`); }
      }
    }
  })().catch(e => {
    console.error(e);
    process.exitCode = 1;
  }).finally(cleanup);
}
