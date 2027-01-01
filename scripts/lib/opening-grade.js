'use strict';

const path = require('path');

/**
 * BRO-7082: grade every opening, in all four markets, on one question: did the
 * pipeline get its reviews live on its own, or did a person / Claude session
 * have to step in during opening week?
 *
 * Pure (CLAUDE.md §15). scripts/grade-openings.js gathers inputs; tests require these.
 *
 * "Needed hands" uses the SAME evidence the press-night record uses
 * (press-night-manual-actions.manualActionsFromCommits: an `ingest-urls:` dispatch,
 * or a non-bot commit touching the show's review files), widened to opening week,
 * plus the record's own manualActions and file-level hand steps (review-provenance).
 * Commits touching more than SWEEP_SHOWS shows are corpus-wide maintenance and are
 * ignored. Bot-filed Linear cards are not evidence. Without git history covering
 * the window an opening is 'not-gradable', never a pass.
 *
 * An `ingest-urls:` commit by the CI bot is a hand dispatch of ingest-urls.yml
 * EXCEPT the scheduled tic-daily ingests made before tic-daily passed a caller
 * (BRO-7082 adds `ingest-urls(<caller>):` subjects). Those are kept apart as
 * kind 'ingest-dispatch' so the baseline can show both counts honestly.
 */

const { manualActionsFromCommits, isBotAuthor, fileChangeOf, outletIdFromFile } = require('./press-night-manual-actions');
const { handSteps, GATING_FIX_FIELDS, originFor } = require('./review-provenance');
// review-guards pulls scraper/axios/playwright in transitively. The morning digest
// requires this module for its render helpers only and runs without npm ci
// (tests/unit/morning-digest-action.test.mjs walks literal require()s), so the
// rule loads at first grade, which only grade-openings.js does.
const INCLUSION_RULE_MODULE = './review-guards';
let _guards = null;
function reviewGuards() {
  // build-deps: ./review-guards.js
  if (!_guards) _guards = require(INCLUSION_RULE_MODULE);
  return _guards;
}
const isIncludableForRebuild = (f, show, filePath) => reviewGuards().isIncludableForRebuild(f, show, filePath);

// BRO-8491: a recovered page the scorer then rejected as not a review (Cloud 9: a Charlotte Ritchie interview filed
// under the Times) is not a review the first pass missed.
const isRejectedNonReview = (f) => reviewGuards().isRejectedNonReview(f);

const HOUR = 3600000;
const MARKETS = ['broadway', 'off-broadway', 'west-end', 'off-west-end'];
const MARKET_LABEL = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway', 'west-end': 'West End', 'off-west-end': 'Off-West End' };
const MARKET_TZ = { broadway: 'America/New_York', 'off-broadway': 'America/New_York', 'west-end': 'Europe/London', 'off-west-end': 'Europe/London' };
const BEFORE_H = 72; // previews and early embargo lifts
const AFTER_H = 7 * 24; // opening week
const SWEEP_SHOWS = 3;
// BRO-7161 F19: breadth alone is not proof of maintenance (a person fixing four
// shows in one commit is hand work). A commit touching more than SWEEP_SHOWS
// shows is ignored only when its subject names a maintenance operation, or it
// touches more than SWEEP_CEILING shows (no human fixes that many at once).
const SWEEP_CEILING = 12;
// Anchored to the start of the subject (after an optional BRO-N): "fix: refresh reviews for X, Y" is a person's fix, "BRO-6745 reverify" is maintenance.
const MAINTENANCE_SUBJECT = /^\s*(?:BRO-\d+[:\s-]*)?(?:chore[:(\s]|maintenance|sweep|backfill|re-?verif|re-?score|re-?build|bulk\b|checkpoint|dedup|reindex|retrofit|migrat|normali[sz]e|prune|purge|stamp\b)/i;
// BRO-7161 F18: a gap-audit row older than this no longer vouches that nothing is missing.
const STALE_AUDIT_H = 72;

const toMs = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const round1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

function tzOffsetMs(tz, ms) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms)).reduce((o, x) => { o[x.type] = x.value; return o; }, {});
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
}

/** Approximate embargo, 22:00 local on the opening date, as UTC ms (null for a bad date). */
function estimateEmbargoMs(openingDate, category) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(openingDate || ''))) return null;
  const [y, m, d] = openingDate.split('-').map(Number);
  const naive = Date.UTC(y, m - 1, d, 22);
  return naive - tzOffsetMs(MARKET_TZ[category] || 'America/New_York', naive);
}

/** Shows that opened in [fromDate, toDate] (inclusive YYYY-MM-DD) in the four graded markets. */
function selectOpenings(shows, { fromDate, toDate }) {
  return (shows || []).filter((s) => s && MARKETS.includes(s.category)
    && typeof s.openingDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.openingDate)
    && s.openingDate >= fromDate && s.openingDate <= toDate
    && !/^cancel/i.test(String(s.status || '')));
}

/** The press-night record for this opening: same night, else the nearest within 3 days. */
function pickPressNight(records, show) {
  const target = toMs(`${show.openingDate}T12:00:00Z`);
  let best = null;
  for (const r of records || []) {
    if (!r || r.showId !== show.id) continue;
    const gap = Math.abs(toMs(`${r.night}T12:00:00Z`) - target);
    if (!(gap <= 3 * 24 * HOUR)) continue;
    if (!best || gap < best.gap) best = { rec: r, gap };
  }
  return best ? best.rec : null;
}

/** Show directories a commit touched (first path segment). */
function showsTouched(commit) {
  return new Set((commit.files || []).map((f) => String(f).split('/')[0]).filter(Boolean));
}

function isExcludedFile(f) {
  return !!(f && (f.wrongProduction || f.wrongShow || f.isRoundupArticle || f.duplicateOf || f.contentTier === 'invalid'));
}

// Only suppress a signal when every exact touched file is present and excluded.
// Missing or renamed files may represent a genuine recovery.
function exclusivelyExcluded(paths, files) {
  return paths.length > 0 && paths.every((p) => {
    const f = (files || []).find((item) => item && item._file === p);
    return f && isExcludedFile(f);
  });
}

/**
 * BRO-7161 F17: is this review file actually live on the site? Delegates to the
 * rebuild's own inclusion rule (review-guards.isIncludableForRebuild, the same
 * definition the gap audit uses for "covered"), so a stub, empty body, non-review
 * or preview placeholder never counts. A throw counts as not live (fail closed).
 * @param {object} f review file with _file = '<show>/<name>.json'
 * @param {object} show shows.json entry
 * @param {string|null} rtDir review-texts root, for guards that read sibling files
 */
function isLiveFile(f, show, rtDir = null) {
  if (!f) return false;
  try {
    const filePath = rtDir && f._file ? path.join(rtDir, f._file) : null;
    return isIncludableForRebuild(f, show, filePath) === true;
  } catch (_) {
    return false;
  }
}

/** True when a commit is corpus-wide maintenance, not a person fixing this opening (BRO-7161 F19). */
function isSweepCommit(c) {
  const n = showsTouched(c).size;
  if (n <= SWEEP_SHOWS) return false;
  return n > SWEEP_CEILING || MAINTENANCE_SUBJECT.test(String(c.subject || ''));
}

// BRO-7145: the scheduled gap-recovery driver (launchd nightly + opening-window
// runs, scripts/gap-recovery-driver.js checkpoint message) commits under the
// owner's git identity, so it graded as "hand-commit" and inflated needed-hands
// (28+ text-gap commits in the 11-06..11-14 window alone). It is automation.
const AUTOMATED_RECOVERY_SUBJECT = /^feat: gap-recovery driver (?:checkpoint \d+|final|adopt-orphans|after-error) - \d+ accepted\b/;
function isAutomatedRecoveryCommit(c) { return AUTOMATED_RECOVERY_SUBJECT.test(String((c && c.subject) || '')); }
// BRO-9286: gap-recovery-nightly.js step 4c (gap-close-corroborated.js --apply, BRO-8691) also commits under the
// owner's git identity. It only stamps the corroboratedComplete breadcrumb on texts the pipeline already holds
// (no review added, no text recovered), so it is neither hand work nor a first-pass miss. The Conversation
// (2026-12-07) graded needed-hands on two of these nightly commits.
const AUTOMATED_MAINTENANCE_SUBJECT = /^data: close \d+ \/ revoke \d+ corroborated-complete review texts \(BRO-8691\)$/;
// BRO-9286: approvedFixes written by a model-vote settler (owner 2026-12-13: disputes are settled by the models, never
// a person) are automation, so they never grade an opening as needing hands. Parity with each settler's SETTLER
// constant is pinned in opening-grade.test.mjs.
const MODEL_VOTE_SETTLERS = new Set(['coverage-holes-settler', 'held-out-settler', 'live-wrong-production-settler']);
function isAutomatedMaintenanceCommit(c) { return AUTOMATED_MAINTENANCE_SUBJECT.test(String((c && c.subject) || '').trim()); }

/** Embargo and hand-evidence window bounds for an opening (shared with grade-openings.js). */
function openingWindow(show, pressNight) {
  const embargoMs = toMs(pressNight && pressNight.embargoAt) ?? estimateEmbargoMs(show.openingDate, show.category);
  return { embargoMs, lo: embargoMs - BEFORE_H * HOUR, hi: embargoMs + AFTER_H * HOUR };
}


// BRO-7145: every hand signal names its cause so the weekly email can say WHY an
// opening needed a person, and a repeat outlet shows up as a repeat class.
const CAUSE_LABEL = {
  'discovery-gap': 'review missed by discovery',
  'text-gap': 'full text recovered by hand',
  'wrong-label': 'wrong-production or wrong-show flag',
  'date-guard': 'publish-date guard',
  'duplicate-identity': 'duplicate or URL identity',
  attribution: 'critic or outlet attribution',
  'scoring-by-hand': 'score set by hand',
  'content-tier': 'content tier or non-review flag',
  'false-alarm': 'hand ingest of a review already live',
  other: 'other fix',
};
const CAUSE_BY_FIELD = {
  wrongProduction: 'wrong-label', wrongShow: 'wrong-label', wrongProductionManualClear: 'wrong-label',
  publishDate: 'date-guard', combinedWith: 'date-guard',
  duplicateOf: 'duplicate-identity', url: 'duplicate-identity', showId: 'duplicate-identity',
  contentTier: 'content-tier', isRoundupArticle: 'content-tier',
  humanReviewScore: 'scoring-by-hand',
};
const field = (x) => String(x).replace(/^approvedFix:/, '');

/** Cause class of a set of gating fields / hand steps (first known field wins). */
function causeOfFields(fields) {
  for (const f of fields || []) { const c = CAUSE_BY_FIELD[field(f)]; if (c) return c; }
  // A file a hand caller created (ingest:execute-approved-fix, ...) is a review discovery missed.
  if ((fields || []).some((f) => /^ingest:/.test(String(f)))) return 'discovery-gap';
  return 'other';
}

const FIRST_PASS_CAUSES = new Set(['discovery-gap', 'text-gap']);
// BRO-7145: how long before a hand ingest the outlet's own file must have been live for the ingest to be redundant.
const REDUNDANT_MARGIN_H = 2;
// Automated second-pass ingests (bot-authored, never hand work).
const SWEEP_FIND_SUBJECT = /^ingest: /i;

/**
 * BRO-7821: did a sweep commit at `atMs` add `p` only because its checkout predates a rename? True when an
 * earlier NON-sweep commit added `p`, and a commit between the two deleted `p` while adding another file of
 * the same outlet for the same show (the review moved to a named file; it was never missing). A path that was
 * deleted outright (a wrong-production stub removed) is not a rename, so a later sweep find of it still counts.
 * The first-pass and rename commits are bot commits, which `commits` (hand + sweep) leaves out: grade-openings
 * passes them as `pathHistory`, the full-diff history of every path a sweep commit added.
 */
// BRO-7821 review: the re-added path may still exist and carry a DIFFERENT article (Kilgallen 2026-12-07: the
// sweep re-used cititour--unknown.json, freed by a rename, for a second cititour url). Only a path that is gone
// (the ownership gate dropped the same-url re-creation) or that holds the url of another file of the outlet is a
// re-creation.
function reAddedFileIsSameArticle(p, files, showId, outletId) {
  const f = (files || []).find((x) => x && x._file === p);
  if (!f) return true;
  if (!f.url) return false;
  const { sameArticleUrl } = require('./url-utils');
  return (files || []).some((o) => o && o !== f && o.url && outletIdFromFile(o._file, showId) === outletId && sameArticleUrl(o.url, f.url));
}

function sweepReAddedRenamedPath(p, atMs, commits, showId, outletId) {
  const when = (x) => toMs(x && x.at);
  const list = (commits || []).filter((x) => x && when(x) != null && when(x) < atMs);
  return list.some((e) => !SWEEP_FIND_SUBJECT.test(e.subject || '') && Array.isArray(e.added) && e.added.includes(p)
    && list.some((m) => m !== e && when(m) > when(e) && Array.isArray(m.deleted) && m.deleted.includes(p)
      && Array.isArray(m.added) && m.added.some((q) => q !== p && q.startsWith(`${showId}/`) && outletIdFromFile(q, showId) === outletId)));
}
// A sweep find before the embargo, or in the first hours while the
// opening-night poller is still running, raced the first pass rather than
// caught its miss (2026-11-11 data: 68 of 194 finds were pre-embargo).
const SWEEP_GRACE_H = 6;

// BRO-8035: the window poller does one full (paid) read of every outlet per FULL_RUN_SLOT_HOURS slot; the free reads in
// between fail whenever the runner's IP is blocked. A sweep find made sooner than that after the review was posted beat
// the first pass by minutes, it did not catch a miss: 3 of londontheatre1's 4 "misses" were found 1.6 to 2.8 h after
// posting (The Moth, The Bridge, A Dickens of a Christmas); The Lives of Others, found after 20.5 h, was a real one.
// Needs the page's own post time (pagePublishedAt) and proof the first pass reads this outlet at all
// (firstPassOutlets), so an hourly sweep can never hide an outlet the poller is blind to. Either unknown: counted.
const POSTED_GRACE_H = require('./outlet-opening-window').FULL_RUN_SLOT_HOURS;
function foundSoonAfterPosting(addedPaths, files, atMs) {
  if (atMs == null || !addedPaths.length) return false;
  return addedPaths.every((p) => {
    const f = (files || []).find((x) => x && x._file === p) || (files || []).find((x) => x && x._renamedFrom && x._renamedFrom.file === p);
    const posted = f ? toMs(f.pagePublishedAt) : null;
    if (posted == null) return false;
    // The commit lands up to 25 min after the sweep wrote the file; firstSeenAt is when it was found.
    const seen = toMs(f.firstSeenAt);
    const found = seen != null && seen < atMs && atMs - seen < HOUR ? seen : atMs;
    return found >= posted && found - posted < POSTED_GRACE_H * HOUR;
  });
}

// BRO-9419: a sweep find the first pass did not miss. Either
//  - 'first-pass-had-it': the listing poller had already filed the same article when the sweep found it. Global Majority's
//    Guardian review: poller 10:45 on 2026-12-06, sweep 10:54; the sweep's commit landed first and its copy was kept.
//  - 'not-published-yet': the sweep filed another page (the Guardian's film topic page for The Lives of Others, 2026-10-31),
//    and the outlet's review came out later (2026-11-02), replacing the url within a day of publication.
// Every path the commit added must qualify; an unknown time or a url nobody corrected proves nothing, so it still counts.
function sweepFindNotAMiss(addedPaths, files, atMs, show, rtDir, outletId) {
  if (atMs == null || !addedPaths.length) return null;
  const { sameArticleUrl } = require('./url-utils');
  const mine = (files || []).filter((x) => x && x._file && outletIdFromFile(x._file, show.id) === outletId);
  const reasons = addedPaths.map((p) => {
    const f = mine.find((x) => x._file === p) || mine.find((x) => x._renamedFrom && x._renamedFrom.file === p);
    const seen = f ? toMs(f.firstSeenAt) : null;
    if (seen == null || !f.url) return null;
    // The poller's copy is usually marked a duplicate of the sweep's; any other flag (wrong production ...) disqualifies it.
    if (mine.some((o) => o !== f && (o.source === 'outlet-listing-poller' || o.ingestOriginBy === 'source:outlet-listing-poller') && toMs(o.firstSeenAt) != null && toMs(o.firstSeenAt) < seen
      && o.url && sameArticleUrl(o.url, f.url) && isLiveFile({ ...o, duplicateOf: null, duplicateReason: null }, show, rtDir))) return 'first-pass-had-it';
    const day = /^\d{4}-\d{2}-\d{2}/.test(String(f.publishDate || '')) ? Date.parse(`${String(f.publishDate).slice(0, 10)}T00:00:00Z`) : NaN;
    if ((f.urlCorrectedFrom || f.urlUpdatedFrom) && day > atMs && seen > atMs && seen >= day && seen - day < 24 * HOUR) return 'not-published-yet';
    return null;
  });
  return reasons.every(Boolean) ? reasons[0] : null;
}

/** Outlets the listing poller itself filed a review for among these files: proof the first pass can read them. */
function firstPassOutletsOf(files) {
  return new Set((files || []).filter((f) => f && f._file && (f.source === 'outlet-listing-poller' || f.ingestOriginBy === 'source:outlet-listing-poller'))
    .map((f) => outletIdFromFile(f._file, String(f._file).split('/')[0])).filter(Boolean));
}

// BRO-8618: a show added to shows.json days after it opened cannot be found by any first-pass outlet path
// (the poller only reads for shows in its pool). Cirque Alice (Off-West End, opened 2026-12-15) was added
// on 2026-12-20 at 15:53 UTC; the aggregator-gap sweep filed its theatre-weekly review 38 min later, and
// that counted as a theatre-weekly first-pass miss although the window poller page-confirms it once the
// show exists. The signal: the show's review-texts folder first appeared SHOW_LATE_H or more after at
// least SHOW_LATE_MIN_OUTLETS outlets had already published. Finds that arrive with the show (within
// SWEEP_GRACE_H of its first file) are the show's miss, not each outlet's.
const SHOW_LATE_H = 48;
const SHOW_LATE_MIN_OUTLETS = 3;
/**
 * PURE. ms of the show's first review file when the show itself arrived late, else null.
 * firstFileMs: first commit adding any file under <showId>/ (null = unknown; shallow boundaries are the
 * caller's job). Publish dates count from the end of their day (UTC), and only from 3 days before the
 * embargo, so an earlier run's reviews cannot make a show look late.
 */
function showArrivedLateAt({ files = [], show, embargoMs, firstFileMs }) {
  if (!Number.isFinite(firstFileMs) || !Number.isFinite(embargoMs) || firstFileMs < embargoMs + SHOW_LATE_H * HOUR) return null;
  const early = new Set();
  for (const f of files || []) {
    // Rejected files (other production, duplicate, invalid, non-review) are no evidence the show was late.
    if (!f || isExcludedFile(f) || f.isNonReview || f.isPreviewPlaceholder) continue;
    // A file first seen well before the folder existed was moved or renamed in (show id rename), not born late.
    const seen = toMs(f.firstSeenAt);
    if (seen != null && seen < firstFileMs - SWEEP_GRACE_H * HOUR) return null;
    const d = String((f && f.publishDate) || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const endOfDay = Date.parse(`${d}T23:59:59Z`);
    if (!Number.isFinite(endOfDay) || endOfDay < embargoMs - 3 * 24 * HOUR) continue;
    if (endOfDay + SHOW_LATE_H * HOUR > firstFileMs) continue;
    const o = outletIdFromFile(f._file || '', show.id);
    if (o) early.add(o);
  }
  return early.size >= SHOW_LATE_MIN_OUTLETS ? firstFileMs : null;
}

/**
 * Cause of one commit signal (BRO-7375). The file status beats the subject:
 * a commit that CREATED the outlet's file found a review the first pass
 * missed; one that only MODIFIED it fixed text the first pass already had.
 * Without status (older logs, older grade files) the subject decides.
 */
function causeOfSignal({ kind, source, fileChange } = {}) {
  const base = kind === 'ingest-dispatch' ? 'discovery-gap' : causeOfSubject(source);
  if (!FIRST_PASS_CAUSES.has(base)) return base;
  // A hand deletion removed something that should not have been live: a
  // duplicate, a misattributed copy, or junk (mirror, listing page, stub).
  if (fileChange === 'deleted') return causeOfDeletion(source);
  if (fileChange === 'added') return 'discovery-gap';
  if (fileChange === 'modified') return 'text-gap';
  return base;
}

/**
 * BRO-8490: a later pass that MODIFIED an outlet's file did not recover text the first pass missed when
 * (A) the review was first seen less than SWEEP_GRACE_H before that pass (the first pass's own text stage
 * was still running: BTG reviews are filed minutes before the driver's refetch), or (B) automation had
 * already fetched the full text a margin before it (Cloud 9: poller text on 11-12, an ingest-urls
 * commit on 11-14 only added a source). Unknown timing or no file proves nothing, so it stays a miss.
 */
function textAlreadyFirstPass(files, show, rtDir, outletId, atMs, commit, { grace = false } = {}) {
  const paths = ((commit && commit.files) || []).filter((p) => p.startsWith(`${show.id}/`) && outletIdFromFile(p, show.id) === outletId);
  // A commit that added or renamed an outlet file may carry a real repair, and without a file list there is nothing to judge.
  if (!commit || !Array.isArray(commit.added) || paths.some((p) => commit.added.includes(p))) return false;
  // A later byline backfill renames the file the commit touched (a-youngish-perspective--unknown.json ->
  // --lucy-holz.json, BRO-8510); the rename stamps `_renamedFrom.file`, so the touched path still resolves.
  // The exact path wins; otherwise EVERY file renamed from it must pass (a split cannot hide a hand-made half).
  const resolved = paths.map((p) => {
    const exact = (files || []).filter((f) => f && f._file === p);
    return exact.length ? exact : (files || []).filter((f) => f && f._renamedFrom && f._renamedFrom.file === p);
  });
  const mine = resolved.flat();
  if (!mine.length || resolved.some((r) => !r.length) || atMs == null) return false;
  return mine.every((f) => {
    if (f.duplicateOf || !isLiveFile(f, show, rtDir)) return false;
    const seen = toMs(f.firstSeenAt), fetched = toMs(f.textFetchedAt);
    // BRO-8491: files promoted from the pending-byline queue carried no ingestOrigin (667 since 2026-11-15), so The
    // King's Ransom's Times text, recovered 21 min after it was found, counted as a miss. Unstamped: judge its source.
    const automated = originFor({ data: f }).origin === 'automated';
    if (grace && seen != null && atMs - seen >= 0 && atMs - seen < SWEEP_GRACE_H * HOUR && f.contentTier === 'complete' && automated) return true;
    return automated && f.source !== 'ingest-urls' && f.contentTier === 'complete' && fetched != null && fetched < atMs - REDUNDANT_MARGIN_H * HOUR
      && !/^(gap-recovery|manual|hand)/.test(String(f.fetchMethod || '')) && typeof f.fullText === 'string' && f.fullText.length > 0;
  });
}

/** Cause class of a hand commit that only deleted the outlet's file (BRO-7145). */
function causeOfDeletion(subject) {
  const t = String(subject || '').toLowerCase();
  if (/cross-outlet|attribut|byline|re-credit/.test(t)) return 'attribution';
  if (/duplic|same-url|superseded|syndicat|dedupe/.test(t)) return 'duplicate-identity';
  if (/mirror|listing|placeholder|\bstub\b|junk|non.?review|not a review|event page|mis-ingested/.test(t)) return 'content-tier';
  return 'other';
}

/** Cause class of a hand commit or log line, from its subject. */
function causeOfSubject(subject) {
  const t = String(subject || '').toLowerCase();
  if (/wrongprod|wrongshow|wrong.show/.test(t)) return 'wrong-label';
  // BRO-7145 ship-check: a non-review or a cross-outlet copy outranks the
  // ingest/refetch words it is usually phrased with.
  if (/isnonreview|non-review|non_review|not_a_review|not a review/.test(t)) return 'content-tier';
  if (/cross-outlet/.test(t)) return 'attribution';
  // BRO-7375: a text recovery ("NYT browser recovery", the gap-recovery
  // driver's "accepted" checkpoints) fixed the text of a review the first pass
  // already found; it is not a review discovery missed.
  // Attribution, date and duplicate words win: "re-credited row so it
  // refetches" is a byline fix (ship-check).
  if (/recover|full.?text|refetch|gap-recovery driver/.test(t) && !/\bmissed\b|discover|ingest-urls|byline|criticname|re-credit|attribut|outletid|publishdate|date guard|duplic|dedupe|syndicat/.test(t)) return 'text-gap';
  if (/ingest|missed|discovery|on-monitor|opening.night monitor|\bdirect\b|recover|full.?text|pull quote|\badd(ed)?\b.*review|\bfeat: .*review/.test(t)) return 'discovery-gap';
  if (/byline|criticname|re-credit|attribut|outletid|cross-outlet/.test(t)) return 'attribution';
  if (/publishdate|date guard/.test(t)) return 'date-guard';
  if (/duplic|syndicat|same-url|superseded/.test(t)) return 'duplicate-identity';
  if (/wrongprod|wrongshow|wrong.show|stale|combinedwith|tour|cross-market|misfiled/.test(t)) return 'wrong-label';
  if (/override|score|rating|isnonreview|non-review|non_review|not_a_review|not a review|box-office|junk/.test(t)) return /override|score|rating/.test(t) ? 'scoring-by-hand' : 'content-tier';
  // BRO-7145: the 2-month audit left 21 openings in 'other'; these are the subject families behind them.
  if (/gather-reviews:/.test(t)) return 'discovery-gap';
  if (/false flag|adjudicate|blocker|re-?clear|move[d]? .*(production|review)|correct venue|review fixes/.test(t)) return 'wrong-label';
  if (/\brestore\b|fill .*body|re-?trim|wrongly rejected/.test(t)) return 'text-gap';
  if (/blocklist|placeholder|\bstub\b|\bmirror\b|\blisting\b|\bdrop |\bdelete |mislabelled/.test(t)) return 'content-tier';
  if (/name the .* after|critic ?name/.test(t)) return 'attribution';
  return 'other';
}

/** Outlet id of a review file: its own outletId, else the "<outlet>--<critic>.json" name. */
function outletOfFile(f) {
  if (f && typeof f.outletId === 'string' && f.outletId) return f.outletId;
  const name = String((f && f._file) || '').split('/')[1] || '';
  const o = name.split('--')[0];
  return o && !o.endsWith('.json') ? o : null;
}

const median = (a) => {
  const v = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/**
 * Grade one opening.
 * @param {object} p
 * @param {object} p.show            shows.json entry
 * @param {object[]} p.files         parsed review files for the show (each with _file = '<show>/<name>.json')
 * @param {object[]|null} p.publishedReviews reviews.json rows (all shows allowed).
 *   Authoritative for current live counts; null keeps a file-based estimate for historical replays.
 * @param {object[]} p.commits       review-texts commits (press-night-manual-actions.parseGitLog shape)
 * @param {number|null} p.historyFromMs  earliest instant the git history covers (null = full history)
 * @param {object|null} p.pressNight press-night record or null
 * @param {object|null} p.gapResult  show-review-gap.json result for the show, or null
 * @param {number|null} p.missingCited  aggregator-cited reviews the gap audit still
 *   has not collected (audit-show-review-gap.alertUncollected of gapResult), or null
 *   when there is no audit row
 * @param {number} p.nowMs
 */
function gradeOpening({ show, files = [], publishedReviews = null, commits = [], pathHistory = null, historyFromMs = null, showFirstFileMs = null, pressNight = null, gapResult = null, missingCited = null, rtDir = null, expectedMissing = null, firstPassOutlets = null, nowMs = Date.now() }) {
  const { embargoMs, lo, hi } = openingWindow(show, pressNight);
  const inWin = (t) => t != null && t >= lo && t <= hi;

  const signals = [];
  const bySha = new Map((commits || []).map((c) => [String(c.sha).slice(0, 8), c]));
  const fixCommits = (commits || []).filter((c) => !isSweepCommit(c) && !isAutomatedRecoveryCommit(c) && !isAutomatedMaintenanceCommit(c));
  const recoveryCommits = (commits || []).filter(isAutomatedRecoveryCommit);
  const recoveryShas = new Set(recoveryCommits.map((c) => String(c.sha).slice(0, 8)));
  const seen = new Set();
  const seenPair = new Set();
  // One signal per (commit, outlet): a commit fixing four outlets is four
  // fixes, and a per-outlet repeat must count each (BRO-7375).
  for (const a of manualActionsFromCommits(fixCommits, { showId: show.id, embargoAt: new Date(embargoMs).toISOString(), nightStartH: BEFORE_H, endH: AFTER_H })) {
    const sha = String(a.source || '').split(' ')[0];
    const pair = `${sha} ${a.outletId || ''}`;
    if (seenPair.has(pair)) continue;
    seenPair.add(pair);
    seen.add(sha);
    const c = bySha.get(sha);
    const kind = c && isBotAuthor(c.author, c.email) ? 'ingest-dispatch' : 'hand-commit';
    const source = String(a.source).slice(0, 140);
    const touched = ((c && c.files) || []).filter((p) => outletIdFromFile(p, show.id) === a.outletId);
    signals.push({ kind, at: a.at, outletId: a.outletId, cause: causeOfSignal({ kind, source, fileChange: a.fileChange }), source, ...(a.fileChange ? { fileChange: a.fileChange } : {}), ...(exclusivelyExcluded(touched, files) ? { excludedReview: true } : {}) });
  }
  // ingest-urls.yml's fallback commit ("data: Ingest URLs for <show>") is a
  // hand dispatch the frozen press-night rule does not recognise.
  for (const c of fixCommits) {
    const sha = String(c.sha).slice(0, 8);
    const at = toMs(c.at);
    if (seen.has(sha) || !inWin(at) || !/^data: Ingest URLs for /.test(c.subject || '')) continue;
    if (!(c.files || []).some((f) => f.startsWith(`${show.id}/`))) continue;
    seen.add(sha);
    signals.push({ kind: 'ingest-dispatch', at: new Date(at).toISOString(), outletId: null, cause: 'discovery-gap', source: `${sha} ${String(c.subject).slice(0, 120)}` });
  }
  for (const a of (pressNight && Array.isArray(pressNight.manualActions) ? pressNight.manualActions : [])) {
    const shas = String(a.source || '').match(/\b[0-9a-f]{8}\b/g) || [];
    if (shas.some((s) => seen.has(s))) continue;
    // BRO-8545: the frozen press-night log also records the driver's checkpoints as "manual actions". They are
    // judged once, with grace and the excluded-review check, in the recoveryCommits loop below; re-adding them
    // here counted Ebony Scrooge's text (landed 3.5h BEFORE press night) and a wrong-production Jack and the
    // Beanstalk file as thereviewshub first-pass misses. Matched by sha, or by subject when the commit is not
    // in this call's commit list.
    // Commit present: the recoveryCommits loop judges it. Commit absent (outside the history window, bot-authored):
    // only a checkpoint inside the pre-embargo grace is dropped; a later one stays a signal rather than vanishing.
    const lead = String(a.source || '').split(' ')[0];
    if (recoveryShas.has(lead)) continue;
    if (AUTOMATED_MAINTENANCE_SUBJECT.test(String(a.source || '').replace(/^[0-9a-f]{8}\s+/, '').trim())) continue; // BRO-9286

    const aAt = toMs(a.at);
    if (!bySha.has(lead) && AUTOMATED_RECOVERY_SUBJECT.test(String(a.source || '').replace(/^[0-9a-f]{8}\s+/, '')) && aAt != null && aAt < embargoMs + SWEEP_GRACE_H * HOUR) continue;
    signals.push({ kind: 'press-night-log', at: a.at || null, outletId: a.outletId || null, cause: causeOfSubject(a.source), source: String(a.source || '').slice(0, 140) });
  }
  for (const f of files || []) {
    const created = toMs(f.firstSeenAt);
    if (f.ingestOrigin === 'manual' && inWin(created)) {
      signals.push({ kind: 'hand-created-file', at: f.firstSeenAt, file: f._file || null, outletId: outletOfFile(f), cause: 'discovery-gap', by: f.ingestOriginBy || null, ...(isExcludedFile(f) ? { excludedReview: true } : {}) });
      continue;
    }
    const fixes = (Array.isArray(f.approvedFixes) ? f.approvedFixes : []).filter((x) => x && GATING_FIX_FIELDS.has(x.field) && !MODEL_VOTE_SETTLERS.has(x.by) && inWin(toMs(x.at)));
    if (fixes.length) { signals.push({ kind: 'approved-fix', at: fixes[0].at, file: f._file || null, outletId: outletOfFile(f), cause: causeOfFields(fixes.map((x) => x.field)), fields: fixes.map((x) => x.field) }); continue; }
    if (inWin(created)) {
      const gating = handSteps({ ...f, approvedFixes: [] }).gating;
      if (gating.length) signals.push({ kind: 'hand-step', at: f.firstSeenAt, file: f._file || null, outletId: outletOfFile(f), cause: causeOfFields(gating), steps: gating });
    }
  }

  // BRO-7374: eligibility precedes rebuild dedupe and holds, so it cannot tell
  // us how many reviews readers see. Count the published snapshot directly.
  // Files supply timing only; a missing file cannot remove a published row.
  const liveFiles = publishedReviews === null
    ? (files || []).filter((f) => isLiveFile(f, show, rtDir))
    : publishedReviews.filter((r) => r.showId === show.id).map((r) => {
      const byUrl = files.filter((f) => r.url && f.url === r.url);
      const name = (v) => String(v || '').trim().toLowerCase();
      const matches = byUrl.length ? byUrl : files.filter((f) => r.outletId && f.outletId === r.outletId && name(f.criticName) === name(r.criticName));
      // A later duplicate must not turn an early review into a late arrival.
      const times = matches.map((f) => toMs(f.firstSeenAt)).filter((t) => t !== null);
      return { firstSeenAt: times.length ? new Date(Math.min(...times)).toISOString() : null };
    });
  // BRO-7161 F20: late rescues remain visible and cannot pass opening week.
  // Unknown timing cannot prove lateness. lateLive is a subset of live.
  const isLate = (f) => { const t = toMs(f.firstSeenAt); return t != null && t > hi; };
  const live = liveFiles.length;
  const lateLive = liveFiles.filter(isLate).length;
  const openingWeekLive = live - lateLive;
  // BRO-7147: "known" was the census candidateCount, which counts every URL any
  // source ever surfaced, other productions included (King Lear OB "2 of 10":
  // all 8 extra were a DC, a Sydney, a Chicago and a Texas staging). Known is now
  // opening-week live plus the aggregator-cited reviews missing at that deadline.
  // Late rescues are already in missingCited, so adding current live counts them
  // twice. The census count stays as censusCandidates for reference only.
  const cv = gapResult && gapResult.censusVerdict;
  const censusCandidates = cv && Number.isInteger(cv.candidateCount) ? cv.candidateCount : null;
  // null when no gap audit row exists for the show (unknown, not zero).
  const missing = Number.isInteger(missingCited) ? Math.max(0, missingCited) : null;
  // BRO-7161 F18: unknown coverage is not zero missing. No audit row, or a row
  // too old to vouch for today, cannot back a clean grade.
  const auditAt = toMs(gapResult && gapResult.computedAt);
  const auditStale = gapResult != null && (auditAt == null || nowMs - auditAt > STALE_AUDIT_H * HOUR);
  const coverageUnknown = missing === null || auditStale;
  const known = missing === null ? null : openingWeekLive + missing;
  const windowClosed = nowMs > hi;
  let hoursToLive = null;
  if (pressNight && toMs(pressNight.embargoAt) != null && Array.isArray(pressNight.perReview)) {
    hoursToLive = median(pressNight.perReview.filter((r) => r && !r.baseline && toMs(r.firstLiveAt) != null)
      .map((r) => (toMs(r.firstLiveAt) - toMs(pressNight.embargoAt)) / HOUR));
  }

  const historyCovers = historyFromMs == null || historyFromMs <= lo;
  // BRO-7375: reviews an automated later pass (the aggregator-gap audit's
  // "ingest:" commits) CREATED inside the window: the first pass missed them,
  // but no person stepped in, so they stay out of signals and the verdict.
  const sweepFinds = [];
  // BRO-7145: driver checkpoints are not hand work but still prove the first pass
  // missed a review (file added) or its text (file modified): same first-pass-miss feed.
  for (const c of recoveryCommits) {
    const at = toMs(c.at);
    // BRO-8479: a driver checkpoint before embargo + grace is not a first-pass miss (Ebony Scrooge's text landed
    // 3.5h BEFORE its press night and still counted); same grace the sweep-find loop below uses.
    if (!inWin(at) || at < embargoMs + SWEEP_GRACE_H * HOUR) continue;
    const mine = (c.files || []).filter((f) => f.startsWith(`${show.id}/`));
    for (const o of new Set(mine.map((f) => outletIdFromFile(f, show.id)).filter(Boolean))) {
      const touched = mine.filter((p) => outletIdFromFile(p, show.id) === o);
      if (exclusivelyExcluded(touched, files)) continue;
      const touchedFiles = touched.map((p) => (files || []).find((f) => f && f._file === p));
      if (touchedFiles.length && touchedFiles.every((f) => f && (isExcludedFile(f) || isRejectedNonReview(f)))) continue;
      const change = fileChangeOf(c, mine.filter((f) => outletIdFromFile(f, show.id) === o));
      if (change === 'deleted') continue;
      if (change !== 'added' && textAlreadyFirstPass(files, show, rtDir, o, at, c, { grace: true })) continue;
      sweepFinds.push({ kind: 'sweep-find', at: new Date(at).toISOString(), outletId: o, cause: change === 'added' ? 'discovery-gap' : 'text-gap', fileChange: change || 'modified', source: `${String(c.sha).slice(0, 8)} ${String(c.subject).slice(0, 120)}` });
    }
  }
  for (const c of commits || []) {
    const at = toMs(c.at);
    if (!inWin(at) || at < embargoMs + SWEEP_GRACE_H * HOUR || !SWEEP_FIND_SUBJECT.test(c.subject || '') || !Array.isArray(c.added)) continue;
    const mine = (c.files || []).filter((f) => f.startsWith(`${show.id}/`));
    const outlets = [...new Set(mine.map((f) => outletIdFromFile(f, show.id)).filter(Boolean))];
    for (const o of outlets) {
      if (fileChangeOf(c, mine.filter((f) => outletIdFromFile(f, show.id) === o)) !== 'added') continue;
      // BRO-7821: a stale-checkout re-creation, not a find. Nero (2026-11-08): the window poller added
      // thereviewshub--unknown.json at 13:29, the text collector renamed it to --maryam-philpott at 13:33,
      // and the sweep, on a checkout from before the rename, added --unknown again at 13:35 (the ownership
      // gate dropped it). Counted as a thereviewshub first-pass miss although the first pass filed it.
      if (mine.filter((p) => outletIdFromFile(p, show.id) === o && c.added.includes(p))
        .every((p) => sweepReAddedRenamedPath(p, at, [...(commits || []), ...(pathHistory || [])], show.id, o)
          && reAddedFileIsSameArticle(p, files, show.id, o))) continue;
      // BRO-7471: an added file that is not a live review (a show-listing page, a wrong-production
      // or invalid body) is not a review the first pass missed. Julius Caesar's whatsonstage
      // /shows/ page was counted as a third "whatsonstage miss" that way. Only judged when the
      // grader was given the show's files, so a files-less call keeps the commit-only reading.
      // Judge the exact files the commit added (filename-derived outlet, like the outlet list above);
      // fall back to the outlet's files only if those paths are gone (renamed critic).
      if ((files || []).length) {
        const addedPaths = mine.filter((p) => outletIdFromFile(p, show.id) === o && c.added.includes(p));
        const present = files.filter((f) => addedPaths.includes(f._file));
        const pool = present.length ? present : files.filter((f) => outletIdFromFile(f._file, show.id) === o);
        if (!pool.some((f) => isLiveFile(f, show, rtDir))) continue;
      }
      const added = mine.filter((p) => outletIdFromFile(p, show.id) === o && c.added.includes(p));
      const soon = firstPassOutlets && firstPassOutlets.has(o) && foundSoonAfterPosting(added, files, at);
      const notAMiss = sweepFindNotAMiss(added, files, at, show, rtDir, o);
      sweepFinds.push({ kind: 'sweep-find', at: new Date(at).toISOString(), outletId: o, cause: 'discovery-gap', fileChange: 'added', source: `${String(c.sha).slice(0, 8)} ${String(c.subject).slice(0, 120)}`, ...(soon ? { soonAfterPosting: true } : {}), ...(notAMiss ? { notAMiss } : {}) });
    }
  }
  // BRO-8618: finds that came with a show added late are the show's miss, not the outlet's.
  const showLateAt = showArrivedLateAt({ files, show, embargoMs, firstFileMs: showFirstFileMs });
  if (showLateAt != null) {
    for (const s of [...sweepFinds, ...signals]) {
      const at = toMs(s.at);
      // Discovery misses only: a late show says nothing about whether text collection worked.
      const discovery = s.cause === 'discovery-gap' || s.fileChange === 'added' || s.kind === 'hand-created-file';
      if (s.outletId && discovery && at != null && at <= showLateAt + SWEEP_GRACE_H * HOUR) s.showLate = true;
    }
  }
  // BRO-7145: a hand ingest that only re-adds an outlet the pipeline already had
  // live is a false alarm answered by hand, not a review the opening missed
  // (Desire Under the Elms 2026-11-19: the coverage probe listed a dead Guardian
  // URL, a worker ingested it, while Arifa Akbar's review had been live since the
  // listing poller filed it the evening before). It stays visible as
  // redundantHands, outside the verdict.
  const redundantHands = [];
  if ((files || []).length) {
    for (let i = signals.length - 1; i >= 0; i--) {
      const s = signals[i];
      if (!s.outletId) continue;
      let addedPaths;
      let c = null;
      if (s.kind === 'hand-created-file' && s.file) {
        if (outletIdFromFile(s.file, show.id) !== s.outletId) continue;
        addedPaths = [s.file];
      }
      else if (COMMIT_SIGNAL_KINDS.has(s.kind) && s.fileChange === 'added') {
        c = bySha.get(String(s.source || '').split(' ')[0]);
        if (!c || !Array.isArray(c.added)) continue;
        addedPaths = c.added.filter((p) => p.startsWith(`${show.id}/`) && outletIdFromFile(p, show.id) === s.outletId);
      } else continue;
      if (!addedPaths.length) continue;
      const at = toMs(s.at);
      // Codex review: a commit that also modified or deleted the outlet's files
      // may carry a real repair; only pure additions can be false alarms.
      const touched = (c ? c.files || [] : addedPaths).filter((p) => p.startsWith(`${show.id}/`) && outletIdFromFile(p, show.id) === s.outletId);
      if (touched.some((p) => !addedPaths.includes(p))) continue;
      const mine = files.filter((f) => outletIdFromFile(f._file, show.id) === s.outletId);
      const addedFiles = mine.filter((f) => addedPaths.includes(f._file));
      // The pipeline's own review of this outlet: automated, complete text in
      // hand a margin before the ingest (firstSeenAt alone is a stub's birth),
      // and still live.
      const before = at - REDUNDANT_MARGIN_H * HOUR;
      const earlier = mine.filter((f) => !addedPaths.includes(f._file) && !f.duplicateOf
        && f.ingestOrigin === 'automated' && f.source !== 'ingest-urls'
        && toMs(f.firstSeenAt) != null && toMs(f.firstSeenAt) < before
        && toMs(f.textFetchedAt) != null && toMs(f.textFetchedAt) < before && isLiveFile(f, show, rtDir));
      if (!earlier.length) continue;
      const earlierNames = new Set(earlier.map((f) => String(f._file).split('/').pop()));
      if (s.kind === 'hand-created-file' && !addedFiles.length) continue;
      if (addedFiles.length) {
        // Kept files must be duplicates OF that earlier review, not of anything.
        if (addedFiles.some((f) => !earlierNames.has(String(f.duplicateOf || '').split('/').pop()))) continue;
      } else {
        // Every added file is gone. A rename leaves the ingest's own review
        // under a new name (Thelma & Louise 2026-09-17): any other file of the
        // outlet first seen near the commit means the ingest found something.
        const near = mine.some((f) => !earlier.includes(f) && toMs(f.firstSeenAt) != null && Math.abs(toMs(f.firstSeenAt) - at) <= REDUNDANT_MARGIN_H * HOUR);
        if (near) continue;
      }
      redundantHands.unshift({ ...s, cause: 'false-alarm' });
      signals.splice(i, 1);
    }
  }
  // BRO-8490: a commit that only touched an outlet's text file after the first pass already had it is no miss.
  for (let i = signals.length - 1; i >= 0; i--) {
    const s = signals[i];
    if (!s.outletId || s.kind !== 'ingest-dispatch' || s.cause !== 'text-gap' || s.fileChange !== 'modified') continue;
    if (!textAlreadyFirstPass(files, show, rtDir, s.outletId, toMs(s.at), bySha.get(String(s.source || '').split(' ')[0]))) continue;
    redundantHands.unshift({ ...s, cause: 'false-alarm' });
    signals.splice(i, 1);
  }
  const hard = signals.filter((s) => s.kind !== 'ingest-dispatch');
  let verdict;
  if (signals.length) verdict = 'needed-hands';
  else if (!historyCovers) verdict = 'not-gradable';
  // BRO-7147: a window that closed with cited reviews still missing did not run
  // on its own, whether or not anyone touched it, and with none live at all it
  // is the worst case, so it outranks no-reviews.
  else if (windowClosed && missing > 0) verdict = 'incomplete';
  // A closed week with reviews first seen only after it ended did not run on its own (F20).
  else if (windowClosed && lateLive > 0) verdict = 'incomplete';
  // Nothing live stays visible as no-reviews even without an audit row (F18).
  else if (live === 0) verdict = 'no-reviews';
  else if (coverageUnknown) verdict = 'coverage-unknown';
  else verdict = 'on-its-own';

  return {
    showId: show.id,
    title: show.title || show.id,
    category: show.category,
    openingDate: show.openingDate,
    embargoAt: new Date(embargoMs).toISOString(),
    embargoFrom: pressNight && pressNight.embargoAt ? 'press-night record' : '22:00 local estimate',
    windowEnd: new Date(hi).toISOString(),
    windowClosed,
    live,
    lateLive,
    openingWeekLive,
    known,
    missing,
    censusCandidates,
    hoursToLive: round1(hoursToLive),
    verdict,
    onlyIngestDispatches: verdict === 'needed-hands' && hard.length === 0,
    signals,
    ...(sweepFinds.length ? { sweepFinds } : {}),
    ...(showLateAt != null ? { showArrivedLateAt: new Date(showLateAt).toISOString() } : {}),
    ...(redundantHands.length ? { redundantHands } : {}),
    historyCovers,
    // BRO-7166: usual critics (standing set) with no review yet; never moves the verdict.
    expectedMissing: Array.isArray(expectedMissing) && expectedMissing.length ? expectedMissing : null,
  };
}

const fmtDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "review missed by discovery (thestage, guardian); publish-date guard" from a grade's signals. */
function causeSummary(signals) {
  const by = new Map();
  for (const s of signals || []) {
    if (!s.cause) continue;
    if (!by.has(s.cause)) by.set(s.cause, new Set());
    if (s.outletId) by.get(s.cause).add(s.outletId);
  }
  return [...by].map(([c, o]) => `${CAUSE_LABEL[c] || c}${o.size ? ` (${[...o].slice(0, 3).join(', ')}${o.size > 3 ? ', ...' : ''})` : ''}`).join('; ');
}

// ---------- first-pass misses (BRO-7375) ----------

// Kept in opening-grades.json by grade-openings.js (single writer), longer
// than the 14-day grade window so a 30-day repeat rule can see a month, and
// the 60-day all-markets outlet class (BRO-8025) can see two.
const MISS_HISTORY_DAYS = 65;
const COMMIT_SIGNAL_KINDS = new Set(['hand-commit', 'ingest-dispatch']);

/** "sha subject" with Linear ids removed: a root card that quotes them would list other cards' cases. */
const scrubSource = (s) => String(s || '').replace(/\bBRO-\d+\b/gi, 'card').slice(0, 140);

/**
 * PURE. Reviews the first pass did not get, one row per (show, outlet,
 * cause): { category, outletId, showId, title, embargoAt, cause, at, via }.
 * cause 'discovery-gap' = the review was found later by another path;
 * 'text-gap' = found, but the full text came later by hand. Commit signals
 * are re-caused here (causeOfSignal), so an older grade file written with
 * the subject-only rule reads the same as a new one. Signals with no outlet
 * are dropped: there is nothing to repeat on.
 */
function firstPassMisses(grades) {
  const rows = new Map();
  for (const g of grades || []) {
    if (!g || !g.showId || !g.category) continue;
    for (const s of [...(g.signals || []), ...(g.sweepFinds || [])]) {
      if (!s || !s.outletId || s.excludedReview) continue;
      // Hand steps name a cause for the grade line only; their timing is not
      // checked against the poller's grace window, so they never feed the
      // first-pass recurrence classes (BRO-7145 ship-check).
      if (s.kind === 'hand-step') continue;
      // BRO-8618: the show was not in shows.json when this outlet published; no outlet path could find it.
      if (s.showLate) continue;
      if (s.soonAfterPosting) continue; // BRO-8035: found within one full-read slot of posting
      if (s.notAMiss) continue; // BRO-9419: the first pass already had it, or it was not out yet
      let cause = s.cause || null;
      if (COMMIT_SIGNAL_KINDS.has(s.kind) && s.source) cause = causeOfSignal(s);
      else if (s.kind === 'hand-created-file') cause = 'discovery-gap';
      if (!FIRST_PASS_CAUSES.has(cause)) continue;
      const key = `${g.showId}|${s.outletId}|${cause}`;
      const prev = rows.get(key);
      if (prev && !(String(s.at || '') < String(prev.at || ''))) continue;
      rows.set(key, {
        category: g.category, outletId: s.outletId, showId: g.showId, title: g.title || g.showId,
        embargoAt: g.embargoAt || null, cause, at: s.at || null,
        via: s.source ? scrubSource(s.source) : (s.kind === 'hand-created-file' ? 'review file created by hand' : s.kind),
        ...(s.kind === 'sweep-find' ? { by: 'sweep' } : {}),
      });
    }
  }
  // A review the first pass never found cannot also be one it found without
  // text: the later text fix is part of the same miss (ship-check).
  return sortMisses([...rows.values()].filter((r) => r.cause !== 'discovery-gap' ? !rows.has(`${r.showId}|${r.outletId}|discovery-gap`) : true));
}

const sortMisses = (rows) => rows.sort((a, b) => String(a.embargoAt).localeCompare(String(b.embargoAt)) || a.showId.localeCompare(b.showId) || a.outletId.localeCompare(b.outletId) || String(a.cause).localeCompare(String(b.cause)));

/**
 * PURE. Rolling miss history: the current grades replace every earlier row
 * of a show they still grade (so a re-caused signal never lingers), older
 * shows keep theirs until their opening is MISS_HISTORY_DAYS old.
 * BRO-9466: filesOf(showId) re-judges those older rows: one whose every file from that outlet has since been found not to be
 * a review of this show was never a miss (theatrely's "Specimen returns to Axis Theatre Company" is an announcement).
 */
function mergeMissHistory(prev, current, { nowMs = Date.now(), keepDays = MISS_HISTORY_DAYS, gradedShows = null, filesOf = null } = {}) {
  const fresh = new Set(gradedShows || (current || []).map((r) => r.showId));
  const cutoff = nowMs - keepDays * 864e5;
  const keep = (r) => r && r.showId && r.outletId && !(Date.parse(r.embargoAt) < cutoff);
  const notReview = (f) => !!(f.wrongProduction || f.wrongShow || (f.isNonReview && !f.nonReviewManualClear) || (f.rejectionReason === 'not_a_review' && isRejectedNonReview(f))); // never the invalid tier: a real review can hold a 404 page
  const neverAReview = (r) => {
    const mine = filesOf ? (filesOf(r.showId) || []).filter((f) => f && f._file && outletIdFromFile(f._file, r.showId) === r.outletId) : [];
    return mine.length > 0 && mine.every(notReview);
  };
  const byKey = new Map();
  for (const r of [...(prev || []).filter((x) => keep(x) && !fresh.has(x.showId) && !neverAReview(x)), ...(current || []).filter(keep)]) byKey.set(`${r.showId}|${r.outletId}|${r.cause}`, r);
  return sortMisses([...byKey.values()]);
}

/** One plain-English line for the owner's morning email. */
function gradeLine(g) {
  const head = `${g.title} (${MARKET_LABEL[g.category] || g.category}, opened ${fmtDate(g.openingDate)})`;
  const n = `${g.live} review${g.live === 1 ? '' : 's'} live`;
  // The opening-week cited total may include reviews rescued since the deadline.
  // Show a denominator only while it exceeds the current published count.
  const count = g.known != null && g.known > g.live ? `${n} of ${g.known} cited` : n;
  const sofar = g.windowClosed ? '' : ' so far';
  const late = g.lateLive > 0
    ? (g.openingWeekLive != null ? ` (including ${g.lateLive} added after opening week)` : ` (${g.lateLive} more added after opening week)`)
    : '';
  let tail;
  if (g.verdict === 'needed-hands') {
    const n = g.signals.length;
    const why = causeSummary(g.signals);
    tail = `needed a person or a Claude session${sofar} (${n} fix${n === 1 ? '' : 'es'} by hand${why ? `: ${why}` : ''})`;
  } else if (g.verdict === 'on-its-own') tail = `ran on its own${sofar}`;
  else if (g.verdict === 'incomplete') {
    const m = g.missing || Math.max(0, (g.known || 0) - g.live) || g.lateLive || 0;
    tail = g.missing > 0 || (g.known || 0) > g.live ? `opening week ended with ${m} cited review${m === 1 ? '' : 's'} still missing`
      : `opening week ended before ${m} review${m === 1 ? ' was' : 's were'} found`;
  }
  else if (g.verdict === 'coverage-unknown') tail = 'not graded clean: the missing-review check has no fresh result for it';
  else if (g.verdict === 'no-reviews') tail = (g.known || 0) > 0 ? 'cited reviews are out but none are on the site yet' : g.windowClosed ? 'opening week ended and no reviews were found' : 'no reviews live yet';
  else tail = 'not graded (edit history missing)';
  const usual = Array.isArray(g.expectedMissing) && g.expectedMissing.length
    ? ` Usual critics with no review yet: ${g.expectedMissing.map((m) => m.name || m.outletId).join(', ')}.`
    : '';
  // BRO-7145: a false alarm answered by hand is not counted, but is said.
  const r = Array.isArray(g.redundantHands) ? new Set(g.redundantHands.map((x) => x.outletId).filter(Boolean)) : new Set();
  const redundant = r.size ? ` A person also re-added ${[...r].join(', ')}, already live, not counted.` : '';
  return `${head}: ${count}${late}, ${tail}.${usual}${redundant}`;
}

/** Per-market tallies. */
function summarize(grades) {
  const out = {};
  for (const m of MARKETS) out[m] = { openings: 0, onItsOwn: 0, neededHands: 0, neededHandsIngestOnly: 0, incomplete: 0, noReviews: 0, noReviewsClosed: 0, coverageUnknown: 0, notGradable: 0 };
  for (const g of grades || []) {
    const s = out[g.category];
    if (!s) continue;
    s.openings += 1;
    if (g.verdict === 'on-its-own') s.onItsOwn += 1;
    else if (g.verdict === 'needed-hands') { s.neededHands += 1; if (g.onlyIngestDispatches) s.neededHandsIngestOnly += 1; }
    else if (g.verdict === 'incomplete') s.incomplete += 1;
    else if (g.verdict === 'no-reviews') { s.noReviews += 1; if (g.windowClosed) s.noReviewsClosed += 1; }
    else if (g.verdict === 'coverage-unknown') s.coverageUnknown += 1;
    else s.notGradable += 1;
  }
  return out;
}

/** Digest tally line, e.g. "Openings in the last 14 days that ran on their own: Broadway 2 of 3, West End 1 of 1." */
const NAMED_MAX = 8;
/** "Secret Diary, One Night and 2 more": BRO-10468, a count alone never said which shows, so nobody could check them. */
function nameShows(grades) {
  const names = [...new Set(grades.map((g) => g.title || g.showId))];
  const shown = names.slice(0, NAMED_MAX);
  return names.length > NAMED_MAX ? `${shown.join(', ')} and ${names.length - NAMED_MAX} more` : shown.join(', ');
}

function tallyLine(summary, days, grades = []) {
  // Denominator is graded openings only: a show with no reviews yet, or with
  // missing edit history, neither passed nor failed.
  // An incomplete opening is graded (it failed), so it counts in the denominator.
  const graded = (s) => s.onItsOwn + s.neededHands + (s.incomplete || 0);
  const parts = MARKETS.filter((m) => summary[m] && graded(summary[m]))
    .map((m) => `${MARKET_LABEL[m]} ${summary[m].onItsOwn} of ${graded(summary[m])}`);
  // BRO-7161 F18: openings left out of the denominator are named, never silent.
  const sum = (k) => MARKETS.reduce((n, m) => n + ((summary[m] && summary[m][k]) || 0), 0);
  const notes = [];
  if (sum('noReviewsClosed')) {
    const names = nameShows((grades || []).filter((g) => g.verdict === 'no-reviews' && g.windowClosed && summary[g.category]));
    notes.push(`${sum('noReviewsClosed')} ended opening week with no reviews found${names ? ` (${names})` : ''}`);
  }
  if (sum('coverageUnknown')) notes.push(`${sum('coverageUnknown')} not graded clean (missing-review check stale or absent)`);
  const extra = notes.length ? ` Not counted: ${notes.join('; ')}.` : '';
  return (parts.length ? `Openings in the last ${days} days that ran on their own: ${parts.join(', ')}.` : `No graded openings in the last ${days} days.`) + extra;
}

const DOT = { 'coverage-unknown': '#b45309', 'on-its-own': '#15803d', 'needed-hands': '#b45309', incomplete: '#b91c1c', 'no-reviews': '#999', 'not-gradable': '#999' };
const defaultEsc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Morning-email block: one line per opening of the last `lineDays` days plus the
 * per-market tally over the snapshot's own range. A missing snapshot says
 * "not checked yet" (never silent); a stale one is flagged by the digest banner.
 */
// BRO-7075: the body's pointer to the attachment. The send path rewrites it if the attachment is dropped.
const ATTACHED_REPORT_POINTER = 'listed in the attached report';

function renderOpeningGradesBlock(snapshot, { esc = defaultEsc, nowMs = Date.now(), lineDays = 7, short = false, maxRows = 3 } = {}) {
  const title = 'Did each opening need a person this week?';
  if (!snapshot || !Array.isArray(snapshot.grades)) {
    return `<div style="margin:0 0 16px;font-size:14px;"><b>${title}</b> not checked yet (the daily grade has not run).</div>`;
  }
  const cutoff = new Date(nowMs - lineDays * 86400000).toISOString().slice(0, 10);
  const recent = snapshot.grades.filter((g) => g.openingDate >= cutoff
    // No reviews live is only news when reviews are known to exist (a miss) or
    // opening week already ended (BRO-7161 F18: a closed week with nothing found is a finding).
    && (g.verdict !== 'no-reviews' || (g.known || 0) > 0 || g.windowClosed)
    && (g.verdict !== 'coverage-unknown' || g.windowClosed));
  // BRO-7075 (owner: "still a wall of text"): the phone body names only the
  // openings that needed a person (at most maxRows); clean ones and the rest
  // go to the attached report, which renders this block in full.
  // Worst first, so a failed opening is never the one pushed into the attachment.
  const SEVERITY = { incomplete: 0, 'needed-hands': 1, 'coverage-unknown': 2, 'no-reviews': 3 };
  const shown = short
    ? recent.filter((g) => g.verdict !== 'on-its-own')
      .sort((a, b) => (SEVERITY[a.verdict] ?? 9) - (SEVERITY[b.verdict] ?? 9)).slice(0, maxRows)
    : recent;
  const hidden = recent.length - shown.length;
  // shown is empty only when every recent opening ran on its own.
  const allClean = shown.length === 0 ? (hidden === 1 ? ', which ran on its own' : ', all of which ran on their own') : '';
  const moreLine = short && hidden > 0
    ? `<div style="margin:0 0 6px;font-size:14px;color:#555;">${hidden} more opening${hidden === 1 ? '' : 's'}${allClean}: ${ATTACHED_REPORT_POINTER}.</div>` : '';
  const rows = shown.map((g) => `<div style="margin:0 0 6px;font-size:14px;"><span style="color:${DOT[g.verdict] || '#999'};">&#9679;</span> ${esc(gradeLine(g))}</div>`).join('\n    ');
  const rawDays = Math.round((Date.parse(`${snapshot.to}T00:00:00Z`) - Date.parse(`${snapshot.from}T00:00:00Z`)) / 86400000);
  const days = Number.isFinite(rawDays) && rawDays >= 1 ? rawDays : 14;
  const tally = tallyLine(snapshot.summary || summarize(snapshot.grades), days, snapshot.grades);
  return `<div style="margin:0 0 16px;">
    <p style="font-size:14px;font-weight:700;margin:0 0 8px;">${title}</p>
    ${rows || (moreLine ? '' : '<div style="margin:0 0 6px;font-size:14px;">No openings with reviews in the last week.</div>')}${moreLine}
    <div style="margin:0 0 8px;font-size:13px;color:#555;">${esc(tally)}</div>
  </div>`;
}

module.exports = {
  MARKETS, MARKET_LABEL, BEFORE_H, AFTER_H, SWEEP_SHOWS, SWEEP_CEILING, STALE_AUDIT_H, isLiveFile, isSweepCommit, isAutomatedRecoveryCommit, AUTOMATED_RECOVERY_SUBJECT, isAutomatedMaintenanceCommit, MODEL_VOTE_SETTLERS, openingWindow, showArrivedLateAt, SHOW_LATE_H,
  estimateEmbargoMs, selectOpenings, CAUSE_LABEL, causeOfFields, causeOfSubject, causeOfSignal, firstPassMisses, firstPassOutletsOf, mergeMissHistory, MISS_HISTORY_DAYS, outletOfFile, causeSummary, pickPressNight, showsTouched, isExcludedFile, gradeOpening, gradeLine, summarize, tallyLine, renderOpeningGradesBlock, ATTACHED_REPORT_POINTER,
};
