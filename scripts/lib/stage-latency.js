'use strict';

const fs = require('fs');
const path = require('path');
const { isTestRun } = require('./test-run-guard');

/** @typedef {'review-first-seen'|'review-text-collected'|'scored'|'rebuilt'|'deployed-live'|'excluded'|'held'} Stage */

const DEFAULT_LOG = path.join(__dirname, '../../data/audit/stage-latency.jsonl');

// Rotation: the log is append-only and committed to git, so unbounded growth
// eventually hits GitHub's 100 MiB push limit (2026-07-05: 100.15MB broke
// every data-committing workflow for a day). When the file crosses
// MAX_LOG_BYTES, drop the oldest lines and keep the newest RETAIN_BYTES.
// SLA/latency consumers only need recent days; history is preserved in the
// daily data/audit/opening-night-latency-*.json snapshots.
const MAX_LOG_BYTES = 40 * 1024 * 1024;
const RETAIN_BYTES = 20 * 1024 * 1024;

/**
 * Trim logFile to its newest retainBytes, aligned to a line boundary.
 * Rewrites atomically (tmp + rename) so concurrent readers never see a
 * partial file. A concurrent append between read and rename can lose that
 * one line — acceptable for an audit log, and rotation is rare.
 *
 * @returns {boolean} true if the file was rotated
 */
function rotateIfNeeded(logFile, maxBytes = MAX_LOG_BYTES, retainBytes = RETAIN_BYTES) {
  let size;
  try {
    size = fs.statSync(logFile).size;
  } catch {
    return false; // no file yet
  }
  if (size <= maxBytes) return false;

  const fd = fs.openSync(logFile, 'r');
  let chunk;
  try {
    const start = Math.max(0, size - retainBytes);
    chunk = Buffer.alloc(Math.min(retainBytes, size));
    fs.readSync(fd, chunk, 0, chunk.length, start);
  } finally {
    fs.closeSync(fd);
  }
  // Start at the first complete line
  const nl = chunk.indexOf(0x0a);
  const trimmed = chunk.subarray(nl + 1);
  const tmp = `${logFile}.rotate-tmp-${process.pid}`;
  fs.writeFileSync(tmp, trimmed);
  fs.renameSync(tmp, logFile);
  process.stderr.write(
    `[stage-latency] rotated log: ${size} -> ${trimmed.length} bytes (kept newest lines)\n`
  );
  return true;
}

/**
 * Append one structured JSONL line to the stage-latency log.
 * Safe for concurrent writers — one atomic append per call.
 * Rotates the log first when it exceeds MAX_LOG_BYTES.
 *
 * @param {object} opts
 * @param {string}  opts.showId
 * @param {string}  [opts.reviewKey]   "{outletId}:{critic}:{url}" stable dedup key
 * @param {Stage}   opts.stage
 * @param {string}  [opts.at]          ISO-8601; defaults to now
 * @param {object}  [opts.metadata]    free-form extras (runId, sha, reviewCount, …)
 */
function emitStage({ showId, reviewKey, stage, at, metadata }) {
  // Prevention (2026-07-24): CI unit tests exercise review-file-writer, whose
  // saveReview emits review-first-seen unconditionally. Without STAGE_LATENCY_LOG
  // pointed at a temp file those fixture rows (guard-*, test-show-2026, fake URLs)
  // landed in the committed prod log and the opening-night SLA counted them as
  // "stuck ≥60 min". BSC_STAGE_LATENCY_MUTE=1 (set in test.yml's unit step) makes
  // the emit a no-op UNLESS a test explicitly points STAGE_LATENCY_LOG at its own
  // file — so stage-latency's own tests still work.
  // NODE_TEST_CONTEXT: a local `node --test` run has no test.yml env, and it
  // appended fake 'rebuilt' rows to the tracked log (2026-09-29, as BRO-4220 did
  // for the spend ledger). Node sets it in every test process and its children.
  if ((process.env.BSC_STAGE_LATENCY_MUTE === '1' || isTestRun()) && !process.env.STAGE_LATENCY_LOG) return;

  const logFile = process.env.STAGE_LATENCY_LOG || DEFAULT_LOG;

  const line = JSON.stringify({
    showId,
    reviewKey: reviewKey || null,
    stage,
    at: at || new Date().toISOString(),
    ...(metadata ? { metadata } : {}),
  });

  try {
    const dir = path.dirname(logFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    rotateIfNeeded(logFile);
    fs.appendFileSync(logFile, line + '\n', { encoding: 'utf8', flag: 'a' });
  } catch (err) {
    // Never block the production pipeline — log to stderr and continue
    process.stderr.write(`[stage-latency] write failed: ${err.message}\n`);
  }
}

// How far back a review-level event keeps its show "tracked". Must comfortably
// exceed the SLA's evaluation horizon (two opening weekends ≈ 14 days) so a
// show whose review is still in flight never drops out of the set while the
// SLA is still watching it.
const TRACKED_WINDOW_DAYS = 21;

// Scan every byte rotation retains. An earlier draft scanned only the newest
// 8 MB, which is a silent starvation bug: rotation keeps 20 MB, so a
// review-level event sitting in retained bytes 8–20 MB is inside the 21-day
// window but invisible to the scan. Its show would drop out of the tracked
// set, stop receiving 'rebuilt' terminals, and its already-delivered review
// would start paging as stuck with nothing to re-add it. Reading what is
// retained costs at most one 20 MB read per rebuild, and after this change the
// log holds ~200 lines/day, so in steady state it is a few hundred KB.
const TRACKED_SCAN_BYTES = RETAIN_BYTES;

const REVIEW_LEVEL_STAGES = new Set(['review-first-seen', 'review-text-collected', 'scored']);

/**
 * Show IDs with a review-level stage event in the recent window — i.e. the
 * shows the opening-night SLA could currently be watching.
 *
 * rebuild-all-reviews uses this to decide which shows get a per-show 'rebuilt'
 * terminal. Emitting one for all ~1,210 shows with reviews was 99.87% of the
 * log and rotated the review history away every ~3.5 days (task #388); emitting
 * one for NO show would silently clear nothing and page everything. Scoping to
 * tracked shows keeps the terminal exactly as informative as before for every
 * show that can have an in-flight review, at ~5% of the volume.
 *
 * @param {object} [opts]
 * @param {string} [opts.logFile]
 * @param {Date}   [opts.now]
 * @param {number} [opts.days=21]
 * @returns {Set<string>}
 */
function readTrackedShowIds({ logFile, now = new Date(), days = TRACKED_WINDOW_DAYS, scanBytes = TRACKED_SCAN_BYTES } = {}) {
  const file = logFile || process.env.STAGE_LATENCY_LOG || DEFAULT_LOG;
  const out = new Set();

  let text;
  let truncated = false;
  try {
    // Open FIRST, then fstat the open descriptor. Sizing from a separate
    // statSync(path) races rotateIfNeeded(), which replaces the file via
    // tmp+rename: a 40 MB stat followed by a read of the renamed-in 20 MB file
    // would seek past EOF, return a zero-filled buffer, and yield an EMPTY
    // tracked set — i.e. every show silently loses its 'rebuilt' terminal for
    // that run. fstat binds the size to the same inode we go on to read.
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - scanBytes);
      const want = Math.min(scanBytes, size);
      const buf = Buffer.alloc(want);
      // Honour the ACTUAL byte count — a short read must not be padded with
      // NUL bytes and parsed as if it were log content.
      const bytesRead = fs.readSync(fd, buf, 0, want, start);
      text = buf.subarray(0, bytesRead).toString('utf8');
      // Drop a partial first line when we started mid-file.
      if (start > 0) {
        truncated = true;
        const nl = text.indexOf('\n');
        text = nl === -1 ? '' : text.slice(nl + 1);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    // ENOENT (no log yet) is normal on a fresh checkout — nothing is tracked.
    if (err && err.code !== 'ENOENT') {
      process.stderr.write(`[stage-latency] tracked-show scan failed: ${err.message}\n`);
    }
    return out;
  }

  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  let oldestSeen = null;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || !e.at) continue;
    if (!oldestSeen || e.at < oldestSeen) oldestSeen = e.at;
    if (!e.showId) continue;
    if (!REVIEW_LEVEL_STAGES.has(e.stage)) continue;
    if (e.at < cutoff) continue;
    out.add(e.showId);
  }

  // Say so when the scan could not actually see the whole window. If the
  // oldest line we read is NEWER than the cutoff, older events exist that we
  // never looked at, so a show could be silently missing from the set — which
  // costs it its 'rebuilt' terminal and makes its delivered review page as
  // stuck. Better a loud line in the rebuild log than a monitor that quietly
  // narrows and nobody notices (the vacuous-gate class).
  if (truncated && oldestSeen && oldestSeen > cutoff) {
    process.stderr.write(
      `[stage-latency] WARNING: tracked-show scan covered only back to ${oldestSeen}, `
      + `but the ${days}-day window starts at ${cutoff}. Shows whose only recent activity `
      + `predates the scanned region will not receive a 'rebuilt' terminal this run.\n`
    );
  }
  return out;
}

// Stages that put a show "in need of" a per-show 'rebuilt' terminal: a review
// or show-level hold the SLA consumers must later see cleared. 'rebuilt' itself
// and per-show 'deployed-live' are terminals, not needs.
const NEEDS_TERMINAL_STAGES = new Set([
  'review-first-seen', 'review-text-collected', 'scored', 'excluded', 'held', 'pending-unrecoverable',
]);

/**
 * Shows with an event newer than their latest per-show 'rebuilt' line.
 *
 * Why (BRO-7661): rebuild ran ~160x/day and wrote a per-show 'rebuilt' for every
 * tracked show each time (~97% of the log, ~8 MB/day), so size rotation kept
 * ~3 days and dropped the review-level history the time-to-publish SLA needs
 * (0 reviews evaluated, alert never cleared). Every consumer
 * (opening-night-sla, time-to-publish-sla) reads only the FIRST per-show
 * 'rebuilt' at/after an event, so one line per event is exactly as informative.
 *
 * Reads the WHOLE log (not a tail): with sparse terminals a tail scan would miss
 * a show's last 'rebuilt' and re-emit, or miss an event and starve a terminal.
 *
 * @returns {Set<string>|null} null when the log is unreadable (caller falls back)
 */
function readPendingTerminalShowIds({ logFile, now = new Date(), days = TRACKED_WINDOW_DAYS } = {}) {
  const file = logFile || process.env.STAGE_LATENCY_LOG || DEFAULT_LOG;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return new Set();
    process.stderr.write(`[stage-latency] pending-terminal scan failed: ${err.message}\n`);
    return null;
  }
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const lastEvent = new Map();
  const lastRebuilt = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || !e.showId || !e.at) continue;
    if (e.stage === 'rebuilt' && !e.reviewKey) {
      if (!lastRebuilt.has(e.showId) || e.at > lastRebuilt.get(e.showId)) lastRebuilt.set(e.showId, e.at);
    } else if (NEEDS_TERMINAL_STAGES.has(e.stage) && e.at >= cutoff) {
      if (!lastEvent.has(e.showId) || e.at > lastEvent.get(e.showId)) lastEvent.set(e.showId, e.at);
    }
  }
  const out = new Set();
  for (const [showId, at] of lastEvent) {
    const rb = lastRebuilt.get(showId);
    if (!rb || at > rb) out.add(showId);
  }
  return out;
}

/**
 * Drop per-show 'rebuilt' lines that no event needs: keep only the first one
 * after each need-event for that show (file order). Global (showId-less) lines,
 * every non-'rebuilt' line and unparseable lines are kept verbatim. Decided by timestamp, not file order. Atomic
 * tmp+rename like rotateIfNeeded. Idempotent. One-off repair for the pre-fix
 * flood plus a safety net run by the daily rotation cron (never on the append
 * path: it reads the whole file).
 *
 * @returns {{changed:boolean, before:number, after:number, dropped:number}}
 */
function compactRebuiltLines(logFile) {
  let text;
  try { text = fs.readFileSync(logFile, 'utf8'); } catch (err) {
    if (err && err.code !== 'ENOENT') console.warn(`[stage-latency] compactRebuiltLines: cannot read ${logFile}: ${err.code || err.message}`);
    return { changed: false, before: 0, after: 0, dropped: 0 };
  }
  const lines = text.split('\n').filter(Boolean);
  // Consumers match by TIMESTAMP ('rebuilt' at >= event at), and concurrent runs
  // can append an event line after a later-stamped 'rebuilt', so decide by `at`,
  // never by file order.
  const eventTimes = new Map(); // showId -> [at]
  const rebuilds = new Map();   // showId -> [{ i, at }]
  lines.forEach((line, i) => {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (!e || !e.showId || !e.at) return;
    if (e.stage === 'rebuilt' && !e.reviewKey) {
      if (!rebuilds.has(e.showId)) rebuilds.set(e.showId, []);
      rebuilds.get(e.showId).push({ i, at: e.at });
    } else if (NEEDS_TERMINAL_STAGES.has(e.stage)) {
      if (!eventTimes.has(e.showId)) eventTimes.set(e.showId, []);
      eventTimes.get(e.showId).push(e.at);
    }
  });
  // Keep a rebuilt iff some event lies in (previous kept rebuilt, this rebuilt].
  const drop = new Set();
  for (const [showId, list] of rebuilds) {
    list.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : x.i - y.i));
    const ev = (eventTimes.get(showId) || []).sort();
    let prevKept = '';
    let k = 0;
    for (const r of list) {
      while (k < ev.length && ev[k] <= prevKept) k++;
      if (k < ev.length && ev[k] <= r.at) prevKept = r.at; else drop.add(r.i);
    }
  }
  const before = Buffer.byteLength(text, 'utf8');
  if (!drop.size) return { changed: false, before, after: before, dropped: 0 };
  const body = lines.filter((_, i) => !drop.has(i)).join('\n') + '\n';
  const tmp = `${logFile}.compact-tmp-${process.pid}`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, logFile);
  return { changed: true, before, after: Buffer.byteLength(body, 'utf8'), dropped: drop.size };
}

/**
 * Which shows get a per-show 'rebuilt' terminal this run.
 *
 * Extracted from rebuild-all-reviews.js so the decision is testable (CLAUDE.md
 * rule 15) — inline, an inverted condition or a deleted guard here would ship
 * with zero test failure while either flooding the log again or, worse,
 * emitting terminals for nobody and paging every in-flight review.
 *
 * @param {string[]|Iterable<string>} showIdsWithReviews shows present in reviews.json
 * @param {Set<string>} trackedShowIds from readTrackedShowIds()
 * @returns {string[]} intersection, in input order
 */
function selectTerminalShowIds(showIdsWithReviews, trackedShowIds) {
  const tracked = trackedShowIds instanceof Set ? trackedShowIds : new Set(trackedShowIds || []);
  const out = [];
  for (const showId of showIdsWithReviews || []) {
    if (tracked.has(showId)) out.push(showId);
  }
  return out;
}

// Exclusion reasons (rebuild-all-reviews.js logExclusion stat keys) that mean
// "the pipeline looked at this item and decided it is not a review of this
// show". rebuild emits a per-review 'excluded' stage for these, and the SLA
// treats that as a terminal. Without it a junk discovery (a Rolling Stone
// concert review filed under a show, a news story, a listing page) has no
// terminal stage and pages as "stuck" until the log rotates: on 2026-10-15
// all 3 paged reviews were exactly that (BRO-5427).
//
// This is an ALLOW-list on purpose. Reasons that mean "not yet" (skippedNoScore,
// pre-opening holds, processing errors, unvalidated domains, suspected
// misattribution, bodyless aggregator scores) are left out so a real review
// stalled behind them keeps paging, and a new reason added to rebuild later
// stays page-worthy until someone decides otherwise.
const TERMINAL_EXCLUSION_REASONS = new Set([
  'skippedBlockedUrl', 'skippedCancelledBeforeOpening', 'skippedCombinedReviewOfOtherMemberOnly',
  'skippedCrossMarket', 'skippedCrossOutletDupe', 'skippedCrossOutletDuplicateUrl',
  'skippedCrossOutletFingerprintDedup', 'skippedCrossShowDupe', 'skippedCrossShowUrl',
  'skippedDirectorMismatch', 'skippedFabricated', 'skippedFilmTvContamination',
  'skippedFullTextWrongAuthor', 'skippedGarbage', 'skippedInvalidUrl', 'skippedListingPage',
  'skippedLlmRejected', 'skippedNamedNonReviewUrl', 'skippedNonReview', 'skippedNotReview',
  'skippedPersonalRepost', 'skippedPostLoopOtherProductionUrl', 'skippedPreviewFirstLookPiece', 'skippedRejectedAt',
  'skippedRejectionReason', 'skippedRoundup', 'skippedSyndicated', 'skippedTourContamination',
  'skippedUrlPathCrossMarket', 'skippedUrlYearMismatch', 'skippedUrlYearStandalone',
  'skippedWrongAttribution', 'skippedWrongContent', 'skippedWrongProduction', 'skippedWrongShow',
]);
// Deliberately NOT terminal (ship-check, BRO-5427):
// - same-identity dedups (skippedDuplicateUrl/Of/Text, skippedWithinShowDupe,
//   skippedFingerprintDedup*, skipped*CriticDedup/OutletDedup, *Twin,
//   skippedCircularDuplicateTiebreak): the loser shares show+outlet+url with
//   the KEPT file, so its 'excluded' line would silence the kept review too.
// - skippedDateMismatch / skippedLateDateMismatch: fire on a mis-parsed
//   publishDate or a stale openingDate, i.e. a real review behind bad data.
// Text-quality reasons are terminal only once the pipeline has given up on
// the file (fetchDiscoveryAbandoned); before that they mean "re-collect".
const TERMINAL_WHEN_ABANDONED_REASONS = new Set([
  'skippedScraperGarbage', 'skippedShowNotMentioned', 'skippedCorrupted',
  // BRO-9604: an abandoned stub has no score input and never will (BRO-8871: four
  // theconversation.com stubs filed under a show paged as stuck for hours).
  'skippedNoScore',
]);

// BRO-9604 class guard: every reason rebuild logs as an exclusion must be
// classified on purpose, so a new junk reason cannot silently become a page
// ("opening-night reviews stuck" came back 6 times in 30 days, each fixed one
// reason). scripts/stage-latency-reason-classes.test.mjs fails on an unclassified
// logExclusion reason. Page-worthy on purpose: a real review may sit behind these.
const NON_TERMINAL_EXCLUSION_REASONS = new Set([
  // same-identity dedups: the loser shares show+outlet+url with the kept file
  // inherited-flag duplicates: the pointer can be stale and share a URL with a live sibling (review BRO-9604)
  'skippedDuplicateOfInheritedFlag', 'skippedDuplicateTextInheritedFlag',
  'skippedDuplicate', 'skippedDuplicateOf', 'skippedMultiCriticOutletDedup', 'skippedOutletNameDedup',
  'skippedFinalSameUrlDedup', 'skippedDuplicateText', 'skippedDuplicateUrl', 'skippedWithinShowDupe',
  'skippedCircularDuplicateTiebreak', 'skippedExcerptFingerprintDedup', 'skippedFingerprintDedup',
  'skippedFingerprintDedupSwapped', 'skippedGluedBylineTwin', 'skippedPlaceholderBylineTwin',
  'skippedSameArticleNamedTwin', 'skippedOutletAsCriticDedup', 'skippedUnknownCriticDedup',
  'skippedUnknownOutletDedup', 'skippedTheatreRecordDuplicate',
  // a real review behind bad or missing data
  'skippedDateMismatch', 'skippedLateDateMismatch', 'skippedPreOpening', 'skippedPrematurePreOpening',
  'heldPreOpeningCorroboration', 'skippedBodylessAggregatorScore', 'skippedCvWrongProductionHeld',
  'skippedOutletDomainUnvalidated', 'skippedSuspectedMisattribution', 'skippedProcessingError',
  'skippedRegionalRoundupExcerpt', 'skippedRegionalVenue', 'skippedRegistrationWallStub',
  'skippedSubmissionRefusedUrl', 'skippedUnverifiableWebSearchRow',
  // not per-review exclusions (show-level holds, bookkeeping)
  'skippedOrphanDirs', 'skippedPreviewsShows', 'skippedUpcomingShows',
  'crossMarketNullUrlRelay', 'priorRunSuperseded',
]);

// Only reviews first seen inside the tracked window get an 'excluded' line.
// createExcludedStageEmitter writes each review once, so volume is bounded by
// new excluded discoveries, not by rebuild frequency. The window matches
// TRACKED_WINDOW_DAYS: a junk item found in previews, weeks before its show
// enters the checklist window, still needs its terminal when the show does.
const EXCLUDED_STAGE_WINDOW_MS = TRACKED_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * Should rebuild emit a per-review 'excluded' terminal for this exclusion?
 * @param {string} reason  logExclusion stat key
 * @param {object} data    review-text file contents
 * @param {Date}   [now]
 */
function shouldEmitExcludedStage(reason, data, now = new Date()) {
  if (!data || !data.url || !data.firstSeenAt || !data.outletId) return false;
  const terminal = TERMINAL_EXCLUSION_REASONS.has(reason)
    || (TERMINAL_WHEN_ABANDONED_REASONS.has(reason) && data.fetchDiscoveryAbandoned === true);
  if (!terminal) return false;
  const seen = Date.parse(data.firstSeenAt);
  if (!Number.isFinite(seen)) return false;
  return now.getTime() - seen <= EXCLUDED_STAGE_WINDOW_MS;
}

function normalizeReviewUrl(url) {
  return String(url || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '')
    .replace(/#.*$/, '')
    // Drop tracking params only: a query string can be the review's identity
    // (WordPress ?p=123), so it is not stripped wholesale.
    .replace(/([?&])(utm_[a-z]+|fbclid|gclid|ref|cmpid)=[^&]*/g, '$1')
    .replace(/[?&]+$/, '').replace(/\?&+/, '?')
    .replace(/\/+(\?|$)/, '$1');
}

/**
 * Identity of a review for matching stages across emitters. reviewKey is
 * "{outletId}:{critic}:{url}", but the critic part is not stable: the
 * first-seen line can say "unknown" or "neil-griffiths" while a later stage
 * says "Neil Griffiths" after byline enrichment. Match on show + outlet + url.
 */
function reviewIdentity(showId, reviewKey) {
  const s = String(reviewKey || '');
  const i = s.indexOf(':');
  if (i < 0) return null;
  const j = s.indexOf(':', i + 1);
  if (j < 0) return null;
  const rest = s.slice(j + 1);
  // "outlet:https://x" (no critic segment) splits inside the scheme; refuse it
  // rather than produce a url that silently never matches.
  if (rest.startsWith('//')) return null;
  const url = normalizeReviewUrl(rest);
  if (!url) return null;
  return `${showId}||${s.slice(0, i).toLowerCase()}||${url}`;
}

// Show-level "held, not open yet" (BRO-5480). rebuild skips an upcoming or
// in-previews show wholesale, before any per-file decision, so its reviews get
// neither a 'rebuilt' nor an 'excluded' terminal. On 2026-10-16 three
// wrongProduction finds for an upcoming West End show paged as "stuck" for
// 11+ hours. rebuild emits one 'held' line per tracked held show per run;
// the SLA treats a review as held while a FRESH line exists (the show is
// still not open), so the line stops counting soon after the show opens.
const SHOW_HELD_REASONS = new Set(['skippedUpcomingShows', 'skippedPreviewsShows']);
const HELD_FRESH_MS = 2 * 60 * 60 * 1000;
// BRO-9112: a held show's line is re-written only after this long (or when a review is first seen after it). Under the
// freshness window, so with rebuild's ~30 min cadence the SLA always sees a
// fresh line (worst gap = refresh + one cadence, never worse than the pre-dedupe cadence).
const HELD_REFRESH_MS = 25 * 60 * 1000;

/**
 * Is `now` (UTC) strictly before the show's opening date? Only then is a
 * wholesale pre-opening skip a "held" show; on opening day itself reviews are
 * due, so a still-'previews' status must not mute them.
 * @param {string} openingDate 'YYYY-MM-DD' (or ISO)
 */
function isBeforeOpeningDate(openingDate, now = new Date()) {
  const d = String(openingDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  return now.toISOString().slice(0, 10) < d;
}

/**
 * Does a wholesale pre-opening skip count as "held"? Before the opening date,
 * yes. An 'upcoming' show with no usable opening date has not opened either.
 * A 'previews' show with no date, or any show on/after its opening date, is
 * not held: its reviews are due (or overdue) and must page if stuck.
 */
function isHeldBeforeOpening(statKey, openingDate, now = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(openingDate || ''))) return statKey === 'skippedUpcomingShows';
  return isBeforeOpeningDate(openingDate, now);
}

// BRO-9604: the daily status job flips a show to 'open' hours into its opening day
// (11:08-18:03 UTC on five real openings), and rebuild skips the whole show until then.
// With the hold ending at 00:00 UTC, every old-production find made that morning paged
// (BRO-7828, 7913, 8836, 9599). Press night is the evening, so the hold for a show that
// is STILL skipped whole runs to just before curtain; after that it is a real stall.
const OPENING_NIGHT_UTC_HOUR = { london: 18, other: 22 };

/**
 * isHeldBeforeOpening, but held through opening DAY until that evening.
 * @param {string} statKey whole-show skip reason
 * @param {string} openingDate 'YYYY-MM-DD'
 * @param {string} category shows.json category (picks the market's curtain hour)
 */
function isHeldBeforeOpeningNight(statKey, openingDate, category, now = new Date()) {
  if (isHeldBeforeOpening(statKey, openingDate, now)) return true;
  const d = String(openingDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const hour = require('./venue-classification').isLondonMarket(category) ? OPENING_NIGHT_UTC_HOUR.london : OPENING_NIGHT_UTC_HOUR.other;
  return now.getTime() < Date.parse(`${d}T${hour}:00:00Z`);
}

/** Latest show-level 'held' timestamp per show. */
function latestShowHeldAt(entries) {
  const out = new Map();
  for (const e of entries || []) {
    if (!e || e.stage !== 'held' || !e.showId || e.reviewKey) continue;
    const prev = out.get(e.showId);
    if (!prev || e.at > prev) out.set(e.showId, e.at);
  }
  return out;
}

/** Is the show still held (not open) as of `now`, per a held line at/after firstSeen? */
function isShowHeld(heldAt, firstSeen, now = new Date()) {
  if (!heldAt || !firstSeen || heldAt < firstSeen) return false;
  return now.getTime() - Date.parse(heldAt) <= HELD_FRESH_MS;
}

/**
 * Identities of reviews rebuild excluded as not-a-review-of-this-show (an
 * 'excluded' stage line). Consumers that count reviews (the opening-night SLA,
 * time-to-publish) skip these.
 * @param {object[]} entries parsed stage-latency lines
 * @returns {Set<string>}
 */
function excludedReviewIdentities(entries) {
  // An exclusion stops counting once the review is collected or re-seen after
  // it (a cleared flag, a re-fetch): the next rebuild re-decides, and until
  // then the review is back in flight (ship-check, BRO-5427).
  const lastExcluded = new Map();
  const lastActivity = new Map();
  for (const e of entries || []) {
    if (!e || !e.showId || !e.reviewKey || !e.at) continue;
    const isExcl = e.stage === 'excluded';
    if (!isExcl && e.stage !== 'review-text-collected' && e.stage !== 'review-first-seen') continue;
    // BRO-9604: a collection that kept no text brings nothing new to re-decide. The
    // collector re-visits flagged junk and logs textLength 0, which put it back in
    // flight for another hour-plus each time (Deadline and SMH finds, Dec 6-7).
    if (e.stage === 'review-text-collected' && e.metadata && e.metadata.textLength === 0) continue;
    const id = reviewIdentity(e.showId, e.reviewKey);
    if (!id) continue;
    const m = isExcl ? lastExcluded : lastActivity;
    if (!m.has(id) || e.at > m.get(id)) m.set(id, e.at);
  }
  const out = new Set();
  for (const [id, at] of lastExcluded) {
    const act = lastActivity.get(id);
    if (!act || at >= act) out.add(id);
  }
  return out;
}

/**
 * One show-level 'held' line per refresh window, not one per rebuild run
 * (BRO-9112: 923 lines in the log, a held show re-emitted every run). The
 * first call reads each show's latest held line (same reason) from the log
 * once; later calls consult the in-process map. A line is still re-written
 * when the show's reason changed or the last line is older than
 * HELD_REFRESH_MS, so isShowHeld's HELD_FRESH_MS window never lapses.
 *
 * @returns {(showId: string, reason: string) => boolean} true when a line was written
 */
function createHeldStageEmitter({ logFile, emit = emitStage, now } = {}) {
  let latest = null;
  let seen = null; // showId -> latest review-first-seen `at`: isShowHeld needs a held line at/after it
  const load = () => {
    latest = new Map();
    seen = new Map();
    const file = logFile || process.env.STAGE_LATENCY_LOG || DEFAULT_LOG;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    for (const line of text.split('\n')) {
      const isSeen = line.includes('"review-first-seen"');
      if (!isSeen && !line.includes('"held"')) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && e.stage === 'review-first-seen' && e.showId && e.at) {
        if (!seen.get(e.showId) || e.at > seen.get(e.showId)) seen.set(e.showId, e.at);
        continue;
      }
      if (!e || e.stage !== 'held' || !e.showId || e.reviewKey || !e.at) continue;
      const prev = latest.get(e.showId);
      if (!prev || e.at > prev.at) latest.set(e.showId, { at: e.at, reason: e.metadata && e.metadata.reason });
    }
  };
  return function maybeEmitHeld(showId, reason) {
    if (!showId) return false;
    if (!latest) load();
    const t = (now ? now() : new Date()).getTime();
    const prev = latest.get(showId);
    // A review first seen after the last held line needs a newer one, or isShowHeld (heldAt >= firstSeen) lets it page.
    const seenAfter = seen.get(showId) && prev && seen.get(showId) > prev.at;
    if (prev && prev.reason === reason && !seenAfter && t - Date.parse(prev.at) < HELD_REFRESH_MS) return false;
    const at = new Date(t).toISOString();
    latest.set(showId, { at, reason });
    emit({ showId, stage: 'held', at, metadata: { reason } });
    return true;
  };
}

/**
 * One 'excluded' line per review, ever. rebuild runs every ~30 min and calls
 * logExclusion for every excluded file each time, so emitting on every call
 * would write ~hundreds of lines per run (the task #388 flood). The first call
 * reads the existing 'excluded' identities from the log once; later calls only
 * consult the in-process set.
 *
 * @param {object} [opts]
 * @param {string} [opts.logFile]
 * @param {function} [opts.emit=emitStage]
 * @returns {(showId: string, reason: string, data: object, reviewKey: string) => boolean}
 *          emits when needed; returns true when a line was written
 */
function createExcludedStageEmitter({ logFile, emit = emitStage, now } = {}) {
  let seen = null;
  const everExcluded = new Set(); // identities that already have an 'excluded' line
  const load = () => {
    const file = logFile || process.env.STAGE_LATENCY_LOG || DEFAULT_LOG;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { seen = new Set(); return; }
    const wanted = [];
    for (const line of text.split('\n')) {
      if (!line.includes('"excluded"') && !line.includes('"review-text-collected"') && !line.includes('"review-first-seen"')) continue;
      try { wanted.push(JSON.parse(line)); } catch { /* skip */ }
    }
    // Same rule the SLA reads with: a superseded exclusion is re-emitted.
    seen = excludedReviewIdentities(wanted);
    for (const e of wanted) {
      if (e && e.stage === 'excluded' && e.showId && e.reviewKey) everExcluded.add(reviewIdentity(e.showId, e.reviewKey));
    }
  };
  return function maybeEmitExcluded(showId, reason, data, reviewKey) {
    if (!shouldEmitExcludedStage(reason, data, now || new Date())) return false;
    // BRO-9604: a url corrected after first-seen leaves the 'review-first-seen' line under
    // the old url, which then never got a terminal (BRO-8720). Clear that identity too; a
    // later discovery at the old url is newer than that one line and pages again.
    const keys = [reviewKey];
    if (data.urlCorrectedFrom) keys.push(`${String(reviewKey || '').split(':').slice(0, 2).join(':')}:${data.urlCorrectedFrom}`);
    let wrote = false;
    for (const key of keys) {
      const id = reviewIdentity(showId, key);
      if (!id) continue;
      if (!seen) load();
      // The old url (key !== reviewKey) is cleared once ever: it can be another file's real
      // url, and writing it again would silence that review's later discovery.
      if (seen.has(id) || (key !== reviewKey && everExcluded.has(id))) continue;
      seen.add(id);
      everExcluded.add(id);
      emit({ showId, reviewKey: key, stage: 'excluded', metadata: { reason } });
      wrote = true;
    }
    return wrote;
  };
}

module.exports = {
  emitStage,
  SHOW_HELD_REASONS,
  HELD_FRESH_MS,
  HELD_REFRESH_MS,
  createHeldStageEmitter,
  latestShowHeldAt,
  isShowHeld,
  isBeforeOpeningDate,
  isHeldBeforeOpening,
  isHeldBeforeOpeningNight,
  createExcludedStageEmitter,
  excludedReviewIdentities,
  reviewIdentity,
  shouldEmitExcludedStage,
  TERMINAL_EXCLUSION_REASONS,
  TERMINAL_WHEN_ABANDONED_REASONS,
  NON_TERMINAL_EXCLUSION_REASONS,
  EXCLUDED_STAGE_WINDOW_MS,
  rotateIfNeeded,
  readTrackedShowIds,
  readPendingTerminalShowIds,
  compactRebuiltLines,
  NEEDS_TERMINAL_STAGES,
  selectTerminalShowIds,
  MAX_LOG_BYTES,
  RETAIN_BYTES,
  TRACKED_WINDOW_DAYS,
  REVIEW_LEVEL_STAGES,
};
