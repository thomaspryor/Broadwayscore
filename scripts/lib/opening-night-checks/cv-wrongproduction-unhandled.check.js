'use strict';

const fs = require('fs');
const path = require('path');
const {
  hasStrongDifferentShowSignal,
  hasNamedDifferentDirectorSignal,
  hasDifferentCityProductionSignal,
  hasDifferentStateProductionSignal,
  shouldSkipWrongProductionAudit,
  explainExclusion,
  computeCvIsStale,
} = require('../review-guards');
const { cvWrongProductionPromotion, DELIBERATE_DECLINE_REASONS, LOW_STRONG_HANDLED_REASONS } = require('../cv-wrongproduction-promotion');
const { laneBypasses } = require('../opening-night-lane/trust-model');
const { isWithinPriorRun, isWithinOptOutPriorRun, isWithinTourLeg } = require('../wrong-production-autoclear');
const { parseDate } = require('../date-utils');
const { buildMentionRegex, sourceTextNamesShow } = require('./slug-mismatch.check');

const name = 'cv-wrongproduction-unhandled';
const description = 'Source file has contentVerification.wrongProduction=true without top-level clear flag AND still appears in reviews.json (the juan-a-ramirez bypass class)';

/**
 * Clear flags that legitimately keep a CV.wrongProduction=true file in reviews.json:
 * - humanReviewedWrongProduction: true — a human has audited and approved inclusion
 * - wrongProductionManualClear: true — explicit CV override set by a curator
 * - wrongProductionAutoCleared: true — rebuild-time auto-clear for known UK outlets
 *
 * If NONE of these are set AND the review shipped, we have the exact bypass path
 * that let juan-a-ramirez ship as Schmigadoon. Flag with severity=error.
 */
const CLEAR_FLAGS = ['humanReviewedWrongProduction', 'wrongProductionManualClear', 'wrongProductionAutoCleared'];

// The verifier's own temporal-override annotation (content-verifier.js). It is
// written only when applyTemporalOverrides downgraded the LLM's wrongProduction
// verdict to 'low' for a review inside the 30-day opening window, and only
// after its strong-different-show and named-different-director bypasses
// declined to keep the verdict.
const TEMPORAL_OVERRIDE_RE = /\[OVERRIDE: review (?:within \d+d of|near) opening, likely correct production\]/;
// applyTemporalOverrides' window. Re-checked against the CURRENT dates so a
// marker stamped while the file held a stale date near opening is not trusted
// after the date was corrected.
const TEMPORAL_WINDOW_DAYS = 30;
// A curator's written clear reason, not a placeholder or a negation.
const NOT_A_CLEAR_RE = /^(?:false|no|not\b|0|pending|todo|tbd|unclear|unknown)/i;

function withinTemporalWindow(publishDate, openingDate) {
  const p = parseDate(publishDate);
  const o = parseDate(openingDate);
  if (!p || !o || Number.isNaN(p.getTime()) || Number.isNaN(o.getTime())) return false;
  return Math.abs(p.getTime() - o.getTime()) <= TEMPORAL_WINDOW_DAYS * 86400000;
}

/**
 * BRO-4427: the verifier's temporal override fired (low confidence + OVERRIDE
 * marker, publishDate inside the opening window, no current different-show or
 * named-director evidence) AND the review's own text names the show by its full
 * title or alias in the lede. Whole-title only (titleWords:false) and lede only
 * (sourceTextNamesShow's first 1500 chars), so a roundup or an article about
 * another show that mentions this one in passing stays an error.
 */
// The verifier's own words for "this is some other show/production", wider than
// hasStrongDifferentShowSignal's markers: corroboration is refused on any of them.
const OTHER_SHOW_RE = /\b(?:different|another|other|wrong|earlier|previous|original|prior)\s+(?:show|production|musical|play|revival|staging|cast|run|version)\b|\b(?:cast|casts)\b|\b(?:london|west end|tour|touring|regional|off-broadway|off broadway|national|revival|staging|premiere|workshop|concert)\b|\b(?:19|20)\d\d\b/i;

function isCorroboratedTemporalOverride(data, show) {
  const cv = data.contentVerification || {};
  if (cv.confidence !== 'low' || !TEMPORAL_OVERRIDE_RE.test(String(cv.reasoning || ''))) return false;
  if (!show || !withinTemporalWindow(data.publishDate, show.openingDate)) return false;
  if (hasStrongDifferentShowSignal(cv.issues, cv.reasoning)
      || hasNamedDifferentDirectorSignal(cv.issues, cv.reasoning, show, data.fullText)
      || hasDifferentCityProductionSignal(cv.issues, cv.reasoning, show)
      || hasDifferentStateProductionSignal(cv.issues, cv.reasoning, show)) return false;
  const cvText = [...(Array.isArray(cv.issues) ? cv.issues : []), String(cv.reasoning || '').replace(TEMPORAL_OVERRIDE_RE, '')].join(' ');
  if (OTHER_SHOW_RE.test(cvText)) return false;
  // A one-word title (Company, Six, Hair) appears in ledes of unrelated reviews.
  if (String(show.title || '').trim().split(/\s+/).length < 2) return false;
  const mentionRe = buildMentionRegex(show, { titleWords: false, minWords: 2 });
  const segments = [data.fullText, data.bwwExcerpt, data.dtliExcerpt, data.showScoreExcerpt, data.pullQuote]
    .filter((t) => typeof t === 'string' && t);
  return sourceTextNamesShow(segments, mentionRe);
}

/**
 * BRO-5437: why a file that matched a shipped row with CV.wrongProduction=true
 * and no clear flag is nonetheless already handled by a documented pipeline
 * decision, or null when it is a real unhandled case. The lifetime sweep found
 * 1153 hits, almost all in these classes, which buried the real ones:
 *
 * - 'manual-clear-reason': wrongProductionManualClear holds a curator's written
 *   reason (string) instead of the boolean the CLEAR_FLAGS test expects.
 * - 'rebuild-skip-audit': shouldSkipWrongProductionAudit (wrongProductionOverride,
 *   allowCrossMarket, humanReviewedWrongProduction=false), the rebuild's own
 *   "operator overrode the wrongProduction audit" predicate.
 * - 'self-healed' (BRO-7579): the rebuild itself cleared a stale CV-promoted flag
 *   (wrongProductionSelfHealed + top-level wrongProduction=false: own-cast or venue
 *   carve-out evidence, or a current CV pass that says false). The marker is
 *   self-correcting: a later high-confidence CV flip re-promotes wrongProduction=true,
 *   which takes the file out of this class. Without it every self-healed file counted
 *   as a violation (71 of 223) and each new one re-fired the daily digest row.
 * - 'not-shipped': the file's own top-level wrongProduction flag is set, the rebuild
 *   excludes it for some reason (explainExclusion != null, BRO-9094: e.g.
 *   previewPlaceholder wins over wrongProduction on a same-url twin) AND no shipped row carries this
 *   file's own url+outlet+critic (opts.exactShipped), so the row it matched
 *   belongs to a sibling file (e.g. a mis-split byline).
 * - 'duplicate-not-shipped': a duplicateOf copy of an existing sibling file
 *   that the rebuild excludes; the shipped row is the sibling's.
 * - 'prior-run-or-tour-leg': published inside an operator-declared priorRuns /
 *   tourLegs window, which the rebuild's CV pre-pass deliberately honors
 *   (never an inheritReviews:false window, BRO-5285).
 * - 'temporal-override-low-confidence': the verifier's [OVERRIDE ...] downgrade
 *   to 'low' and the CURRENT strong-different-show / named-director markers
 *   still find nothing (re-run here so a row verified before a marker was added
 *   is re-judged). The juan-a-ramirez class (low + OVERRIDE but explicit
 *   different-show evidence) stays a violation, as does a file whose CURRENT
 *   publishDate is no longer within 30 days of opening.
 * - 'rebuild-declined:<reason>' (BRO-7894): cvWrongProductionPromotion, the
 *   rebuild's own promotion gate, declined this current (non-stale) verdict on
 *   purpose. Before this class, every new own-cast-evidence review re-fired the
 *   daily digest row (BRO-5437/6459/6523/7836).
 *
 * - 'awaiting-live-vote' / 'awaiting-rebuild' (BRO-7894): under AWAITING_VOTE_GRACE_HOURS old
 *   and queued for the 6-hourly live wrong-production vote, or excluded by the rebuild's own
 *   promotion gate on its next run (awaitingSettlement). Past the window it alarms again.
 *
 * The lifetime sweep sets all of these aside (context.setAsideHandled). The
 * opening-night checklist's ±2-day run sets aside only the two that leave nothing to decide
 * (settledForChecklist, BRO-9768) and still reports every other class.
 */
/** The vote flagged it. If it still ships, the flag did not work: that must alarm, never read as "ruled". */
const voteTookItDown = (data, s) => s.verdict === 'other_production' || data.wrongProduction === true || data.isNonReview === true;

/**
 * BRO-9511: did the live wrong-production vote rule that this review stays, on this url + body and before its recheck
 * date? "Review of this production" does (at least 2 models). So does whatever stood after the second round
 * (BRO-9988): the vote's safe default keeps the review live and nothing asks again, so the row has nothing left to do.
 * liveSettlement() is null for a vote that still owes its second round.
 */
function liveVoteKept(data, now) {
  const { liveSettlement } = require('../live-wrong-production-settlement');
  const s = liveSettlement(data, now);
  if (!s || voteTookItDown(data, s)) return false;
  const count = (v) => Number((s.votes || {})[v]) || 0;
  // A first-round not_review leaves the question to other guards (ship-check).
  return (s.verdict === 'review' && count('review') >= 2) || s.round >= 2;
}

/**
 * BRO-9768: a hit the opening-night checklist must not raise either. The models already ruled unanimously that this
 * is a review of this production, or the file is excluded and the live row is another file's. All 4 checklist alerts
 * open on 2026-12-24 were only these two, each asking a person about a question the vote had answered hours before.
 */
function settledForChecklist(data, show, filePath, opts = {}) {
  if (liveVoteKept(data, opts.now)) return 'live-vote-kept';
  return handledReason(data, show, filePath, opts) === 'not-shipped' ? 'not-shipped' : null;
}

/** When this file was last taken off the site: by the live vote, by a collection-time check, or by an approved fix. ms, or -Infinity. */
function takenDownAt(data, now) {
  const s = require('../live-wrong-production-settlement').liveSettlement(data, now);
  const fixes = (Array.isArray(data.approvedFixes) ? data.approvedFixes : [])
    .filter((f) => f && (f.field === 'wrongProduction' || f.field === 'isNonReview') && f.newValue === true && data[f.field] === true).map((f) => f.at);
  const ats = [s && s.verdict !== 'review' && voteTookItDown(data, s) && s.at,
    ...(data.wrongProduction === true ? [data.wrongProductionDetectedAt, data.wrongProductionFlaggedAt] : []), ...fixes];
  return Math.max(...ats.map((t) => Date.parse(t || '')).filter((t) => t <= now), -Infinity);
}

/**
 * BRO-9988: this review was taken down within AWAITING_VOTE_GRACE_HOURS and the rebuild's own rules leave it out; the
 * reviews.json the sweep read is from before that. On 2026-12-29 that was 16 of the 17 rows, all flagged by a vote
 * minutes old. BRO-10359: it holds whoever took it down. On 2026-12-31 the collector flagged a 2015 Tempest at 13:04 and
 * the 13:10 sweep listed it. Still shipping after the window means the flag did not work, and it alarms.
 */
function takedownAwaitsRebuild(data, show, filePath, now = Date.now()) {
  if (!show || (data.wrongProduction !== true && data.isNonReview !== true)) return false;
  return withinGrace(takenDownAt(data, now), now) && explainExclusion(data, show, filePath) != null;
}

function handledReason(data, show, filePath, opts = {}) {
  const reason = settledReason(data, show, filePath, opts);
  if (reason && !reason.startsWith('awaiting-')) return reason;
  // A row the last sweep already reported stays listed until it is settled: hiding it while it waits (a daily retry, a
  // re-check, a lost clock) would list it again later as new.
  if (opts.isOpen && show && opts.isOpen(`${show.id}::${path.basename(filePath)}`, data.url)) return null;
  // With clocks, the clock alone decides how long a row may wait. A stamp on the file (a re-check, a new takedown) can be
  // rewritten every day, so falling back to it would let a stuck row wait for ever. Without clocks (the build gate, a
  // sweep with no usable last snapshot) the stamp is all there is.
  return opts.pendingSince ? firstSeenWaiting(data, show, filePath, opts) : reason;
}

function settledReason(data, show, filePath, opts) {
  const cv = data.contentVerification || {};
  const mc = data.wrongProductionManualClear;
  if (typeof mc === 'string' && mc.trim().length >= 12 && !NOT_A_CLEAR_RE.test(mc.trim())) return 'manual-clear-reason';
  if (shouldSkipWrongProductionAudit(data)) return 'rebuild-skip-audit';
  if (data.wrongProductionSelfHealed === true && data.wrongProduction === false) return 'self-healed';
  // BRO-9511: the live wrong-production vote (settle-live-wrong-production.js, BRO-9286) already ruled on this body.
  if (liveVoteKept(data, opts.now)) return 'live-vote-kept';
  // BRO-10082: a first check's doubt is stored for the vote alone, never for the rebuild, so any live vote on it is the
  // ruling: a split keeps the review live by design and is asked again on its recheck date.
  if (cv.firstCheck && typeof cv.firstCheck === 'object') {
    const s = require('../live-wrong-production-settlement').liveSettlement(data, opts.now);
    if (s && !voteTookItDown(data, s)) return 'first-check-voted';
  }
  // BRO-9094: ANY rebuild exclusion counts, not only 'wrongProduction'. A same-url twin
  // flagged wrongProduction + isPreviewPlaceholder reports 'previewPlaceholder' first,
  // yet the shipped row it matched is its sibling's all the same.
  if (data.wrongProduction === true && show && !opts.exactShipped
      && explainExclusion(data, show, filePath) != null) return 'not-shipped';
  if (takedownAwaitsRebuild(data, show, filePath, opts.now)) return 'awaiting-rebuild';
  // A duplicate copy (same url+outlet+critic as its duplicateOf target, so
  // exactShipped is always true for it) that the rebuild drops: the shipped
  // row is the target's, and the target is judged on its own in this sweep.
  // The target must carry its own verdict (a CV result or a clear): when it was
  // never verified, this copy's CV is the only check on that url and stays.
  if (show && typeof data.duplicateOf === 'string' && data.duplicateOf
      && data.duplicateOf !== path.basename(filePath)
      && explainExclusion(data, show, filePath) != null) {
    let target = null;
    try { target = JSON.parse(fs.readFileSync(path.join(path.dirname(filePath), data.duplicateOf), 'utf8')); } catch { /* missing/unreadable */ }
    if (target && (target.contentVerification
        || CLEAR_FLAGS.some((f) => target[f] === true) || shouldSkipWrongProductionAudit(target)
        || liveVoteKept(target, opts.now))) {
      return 'duplicate-not-shipped';
    }
  }
  if (show && ((isWithinPriorRun(data.publishDate, show.priorRuns) && !isWithinOptOutPriorRun(data.publishDate, show.priorRuns))
      || isWithinTourLeg(data.publishDate, show.tourLegs))) {
    return 'prior-run-or-tour-leg';
  }
  if (cv.confidence === 'low' && TEMPORAL_OVERRIDE_RE.test(String(cv.reasoning || ''))
      && show && withinTemporalWindow(data.publishDate, show.openingDate)
      && !hasStrongDifferentShowSignal(cv.issues, cv.reasoning)
      && !hasNamedDifferentDirectorSignal(cv.issues, cv.reasoning, show, data.fullText)
      && !hasDifferentCityProductionSignal(cv.issues, cv.reasoning, show)
      && !hasDifferentStateProductionSignal(cv.issues, cv.reasoning, show)) {
    return 'temporal-override-low-confidence';
  }
  // BRO-7894: the rebuild read this same, current verdict and deliberately declined to
  // promote it (BRO-5805 own-cast evidence, BRO-6716 venue carve-out, medium CV vs a
  // confident ensemble, a lane, an allow flag). Same function the rebuild calls, so a
  // carve-out added there is honored here with no mirror to maintain. A stale verdict
  // (text changed since it was verified: the url-swap path that reintroduced
  // juan-a-ramirez) and a low-confidence "different show" verdict stay violations.
  const cvLowButStrong = cv.confidence === 'low' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
  if (show && (cv.confidence === 'high' || cv.confidence === 'medium' || cvLowButStrong) && !computeCvIsStale(data)) {
    const { reason } = cvWrongProductionPromotion(data, show, {
      cvLowButStrong, laneHolds: laneBypasses(data, 'wrongProduction', show),
    });
    const handledSet = cvLowButStrong ? LOW_STRONG_HANDLED_REASONS : DELIBERATE_DECLINE_REASONS;
    // Own-cast evidence answers "which production", not "is this a review of one show":
    // a wrongArticle verdict (roundup, preview, other-show piece) stays a violation.
    if (reason === 'own-cast-evidence' && cv.wrongArticle === true) return null;
    if (handledSet.has(reason)) return `rebuild-declined:${reason}`;
  }
  return awaitingSettlement(data, show, opts.now, opts);
}

/**
 * BRO-7894: which automatic step will settle this shipped row next, whatever the age of its verdict:
 * - 'awaiting-rebuild': the rebuild's own rules leave the file out already, or its promotion gate flags it on the next
 *   run. The reviews.json the sweep read is from before that.
 * - 'awaiting-live-vote': the 6-hourly vote has it in its queue, or (a duplicate copy) has the kept copy in its queue.
 * null when nothing is coming, or the vote keeps failing on it: that row must alarm at once.
 */
function nextSettler(data, show, filePath, now = Date.now()) {
  if (!show) return null;
  try {
    if (explainExclusion(data, show, filePath) == null) return queuedSettler(data, show, now);
    if (!data.duplicateOf || data.wrongProduction === true || data.isNonReview === true) return 'awaiting-rebuild';
  } catch { return null; }
  // The live row is the kept copy's. The vote step takes that one when it votes on this copy's doubt (same url, borrowed
  // verdict) or gives it a first check. Both are asked with the settler's own functions.
  try {
    const keptPath = path.join(path.dirname(filePath), data.duplicateOf);
    const kept = JSON.parse(fs.readFileSync(keptPath, 'utf8'));
    if (kept.contentVerification || kept.url !== data.url) {
      return require('../first-content-check').awaitsFirstCheck(kept, show, keptPath) ? 'awaiting-live-vote' : null;
    }
    const S = require('../live-wrong-production-settlement');
    const row = { ...kept, contentVerification: data.contentVerification };
    if (S.failureCount(row) >= S.MAX_FAILURES || !S.rowInScope(show, row, { now })) return null;
    return S.queueDecision(row, show, { live: explainExclusion(row, show, keptPath) === null, borrowed: true, now }).why === null ? 'awaiting-live-vote' : null;
  } catch { return null; }
}

/**
 * BRO-7894: a row some step will settle waits AWAITING_VOTE_GRACE_HOURS from when the SWEEP first saw it waiting for that
 * step (snapshot field pendingSince: {settler, since, first}). Every grace before this one was timed from a stamp on the
 * file (the verdict, the vote's recheck date, the takedown), so each new way into the queue that stamps nothing alarmed
 * again: on 2026-12-31 a text clean-up voided two votes 43 minutes before the next vote. Replayed over all 333 listings
 * since 2026-10-10, that was most of the 85 that would still have alarmed.
 * A row still waiting past the window alarms, so a stalled vote or rebuild shows. A vote that hands over to the rebuild
 * starts the rebuild's own window, but two windows is the most any row gets.
 * Only the lifetime sweep passes opts.pendingSince; opts.onPending hears the row's clock.
 */
function firstSeenWaiting(data, show, filePath, opts) {
  if (!show) return null;
  const now = opts.now == null ? Date.now() : opts.now;
  const key = `${show.id}::${path.basename(filePath)}`;
  const settler = nextSettler(data, show, filePath, now);
  if (!settler) return null;
  const prev = opts.pendingSince[key] || {};
  const past = (t) => { const ms = Date.parse(t || ''); return Number.isFinite(ms) && ms <= now ? ms : now; };
  const first = past(prev.first);
  const since = prev.settler === settler ? past(prev.since) : now;
  if (opts.onPending) opts.onPending(key, { settler, since: new Date(since).toISOString(), first: new Date(first).toISOString() });
  return withinGrace(since, now) && now - first <= 2 * AWAITING_VOTE_GRACE_HOURS * 3600000 ? settler : null;
}

// BRO-7894: hours a fresh row may wait for the live wrong-production vote (enrich-reviews.yml,
// every 6h, 90 rows a run) before the sweep calls it unhandled. Every daily-row card from
// 2026-12-10 to 2026-12-21 was a review the sweep caught 1-12h before that vote (or the rebuild
// after it) settled it; the vote ruled on each within this window.
const AWAITING_VOTE_GRACE_HOURS = 36;
const withinGrace = (at, now) => Number.isFinite(at) && now >= at && now - at <= AWAITING_VOTE_GRACE_HOURS * 3600000;

/**
 * BRO-7894: the pipeline is still settling this review and its verdict is under
 * AWAITING_VOTE_GRACE_HOURS old (cv.verifiedAt; firstSeenAt for a verdict with no stamp):
 * - 'awaiting-rebuild': the rebuild's own promotion gate (cvWrongProductionPromotion) excludes it
 *   on its next run; the reviews.json the sweep read predates the verdict.
 * - 'awaiting-live-vote': it is in the live vote's queue right now (the settler's own rowInScope
 *   and whyNotRow, so a carve-out added there is honored here).
 * Past the window, or once the vote keeps failing on it (whyNotRow 'settler-failing'), it is a
 * violation again, so a stalled vote or rebuild still alarms. Returns the class or null.
 */
function awaitingSettlement(data, show, now = Date.now(), { forBuild = false } = {}) {
  if (!show) return null;
  const cv = data.contentVerification || {};
  // A stale verdict (text changed since it was checked: the url-swap path that reintroduced
  // juan-a-ramirez) never waits for the rebuild, which ignores it. The vote does take it, and reads the
  // text stored now, so it may wait for the vote like any other row (BRO-9988: a text refetched 7 hours
  // after its check alarmed 2.5 hours before the vote took it down). The age is the VERDICT's
  // (cv.verifiedAt; firstSeenAt only for a verdict with no stamp), never textFetchedAt, which many
  // scripts rewrite and would keep resetting the window (ship-check 2026-12-22).
  const S = require('../live-wrong-production-settlement');
  const fresh = (at) => withinGrace(at, now);
  const verdictFresh = fresh(Date.parse(cv.verifiedAt || data.firstSeenAt || ''));
  // BRO-9988: a kept review whose recheck date came is back in the same 6-hourly queue. It used to alarm that morning,
  // so every keep was good for one more digest row 45 days later.
  if (!verdictFresh && !fresh(S.queuedAgainSince(data) ?? NaN)) return null;
  const settler = queuedSettler(data, show, now, forBuild);
  return settler === 'awaiting-rebuild' && !verdictFresh ? null : settler;
}

/**
 * The half both graces share: does the rebuild's promotion gate or the live vote have this row next?
 * forBuild is the build gate's question (cv-wrongproduction-build-gate.js): may this row go LIVE while it waits? Not on
 * a confident verdict whose text changed since (the vote still rules on a held row, so holding costs only the wait). The
 * sweep's own rule for a failing vote does not apply there: it is about a list that must not flicker.
 */
function queuedSettler(data, show, now, forBuild = false) {
  const S = require('../live-wrong-production-settlement');
  const conf = (data.contentVerification || {}).confidence;
  // live: true: callers only reach here for a row that shipped in reviews.json, or (the gate) is about to.
  const { why, promotion, raw, cvLowButStrong } = S.queueDecision(data, show, { live: true, now });
  // Only a verdict the rebuild would act on if it were current. One a confident ensemble score outweighs is advisory at
  // any age, and ships while it waits (as before this rule).
  if (forBuild && (conf === 'high' || conf === 'medium' || cvLowButStrong) && raw && raw.promote && computeCvIsStale(data)) return null;
  // The rebuild's own confidence and staleness gates are folded in: promote:true means the next rebuild really flags it.
  if (promotion && promotion.promote === true) return 'awaiting-rebuild';
  // A vote that keeps failing is not a settler, even in the hours its daily retry is due: the row would leave the list
  // and come back as new every day.
  if ((!forBuild && S.failureCount(data) >= S.MAX_FAILURES) || !S.rowInScope(show, data, { now })) return null;
  return why === null ? 'awaiting-live-vote' : null;
}

/** Back-compat boolean for the live-vote half (tests). */
function awaitingLiveVote(data, show, now = Date.now()) {
  return awaitingSettlement(data, show, now) === 'awaiting-live-vote';
}

function run(show, context) {
  const showDir = path.join(context.reviewTextsRoot, show.id);
  if (!fs.existsSync(showDir)) {
    return { ok: true, severity: 'ok', message: 'No review-texts dir — skipping' };
  }

  const shippedReviews = context.reviewsDoc[show.id] || [];
  const shippedByUrl = new Set(shippedReviews.map(r => r.url).filter(Boolean));
  // Fallback lookup for files that shipped but have no url field on disk
  // (older imports, manually-curated stubs). Match on (outletId, criticName).
  const shippedByOutletCritic = new Set(
    shippedReviews
      .filter(r => r.outletId && r.criticName)
      .map(r => `${r.outletId}::${r.criticName}`)
  );
  if (shippedByUrl.size === 0 && shippedByOutletCritic.size === 0) {
    return { ok: true, severity: 'ok', message: 'No shipped reviews — skipping' };
  }

  let files;
  try {
    files = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
  } catch (err) {
    return { ok: true, severity: 'ok', message: `Could not read review-texts dir: ${err.message}` };
  }

  const violations = [];
  // BRO-4427: corroborated temporal overrides. Reported (and counted by the
  // lifetime audit) but not blocking.
  const warnings = [];
  const handledCounts = {};
  // url+outlet+critic of every file whose own top-level wrongProduction is not
  // set: the files that can account for a shipped row (BRO-5437 not-shipped).
  const siblingKeys = new Set();
  // BRO-6459: urls of those same files. A row whose url another file carries was
  // shipped by that file, even when its critic name differs (a byline re-credit
  // pending): the outlet+critic fallback must not pin it on this flagged file.
  const siblingUrls = new Set();
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
      if (d.wrongProduction !== true) {
        siblingKeys.add(`${d.url}::${d.outletId}::${d.criticName}`);
        if (d.url) siblingUrls.add(`${d.url}::${d.outletId}`);
      }
    } catch { /* unreadable file: cannot vouch for a row */ }
  }
  for (const filename of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(showDir, filename), 'utf8'));
    } catch {
      continue;
    }

    const cv = data.contentVerification;
    if (!cv || cv.wrongProduction !== true) continue;
    const urlMatch = data.url && shippedByUrl.has(data.url);
    const outletCriticMatch = data.outletId && data.criticName
      && shippedByOutletCritic.has(`${data.outletId}::${data.criticName}`);
    if (!urlMatch && !outletCriticMatch) continue;

    // File shipped despite CV.wrongProduction=true. Is any clear flag set?
    const clears = CLEAR_FLAGS.filter(f => data[f] === true);
    if (clears.length > 0) continue;

    // Also respect the top-level wrongProduction=false-with-manual-clear pattern
    if (data.wrongProduction === false && data.wrongProductionManualClear === true) continue;

    // A matched shipped row only counts as a sibling's when ANOTHER file in this
    // dir carries that row's own url+outlet+critic; otherwise (e.g. a critic
    // name normalized differently in reviews.json) treat it as this file's.
    const matchedRows = shippedReviews.filter(r => (data.url && r.url === data.url)
      || (r.outletId === data.outletId && r.criticName === data.criticName));
    // BRO-9988: the same holds when the url is this file's own. The rebuild prints a byline its own way (file "ross",
    // row "Steven Ross"), so an excluded "Unknown" copy was blamed for its live sibling's row.
    const exactShipped = matchedRows.length === 0 || matchedRows.some(r => (!siblingKeys.has(
      `${r.url}::${r.outletId}::${r.criticName}`) && !(data.url && r.url && siblingUrls.has(`${r.url}::${data.outletId}`))) || (r.url === data.url
      && r.outletId === data.outletId && r.criticName === data.criticName));
    // BRO-4427: judged before the sweep's set-aside so the lifetime audit counts them.
    if (isCorroboratedTemporalOverride(data, show)) {
      warnings.push({ filename, url: data.url || '(no url on file)', outletId: data.outletId, criticName: data.criticName, cvConfidence: cv.confidence });
      continue;
    }
    const handled = (context.setAsideHandled ? handledReason : settledForChecklist)(
      data, show, path.join(showDir, filename), { exactShipped, now: context.now == null ? undefined : Number(context.now), pendingSince: context.pendingSince, onPending: context.onPending, isOpen: context.isOpen });
    if (handled) {
      handledCounts[handled] = (handledCounts[handled] || 0) + 1;
      continue;
    }

    violations.push({
      filename,
      url: data.url || '(no url on file)',
      outletId: data.outletId,
      criticName: data.criticName,
      matchedBy: urlMatch ? 'url' : 'outlet+critic',
      cvConfidence: cv.confidence,
      cvReasoning: cv.reasoning ? String(cv.reasoning).slice(0, 120) : null,
      cvIssues: Array.isArray(cv.issues) ? cv.issues.slice(0, 2) : null,
    });
  }

  if (violations.length === 0 && warnings.length > 0) {
    return {
      ok: true,
      severity: 'warning',
      message: warnings.map(v =>
        `${v.outletId}/${v.criticName} (${v.filename}) CV.wrongProduction=true from a temporal override, review text names the show — ${v.url}`
      ).join('\n'),
      details: { warnings, handledCounts, showId: show.id },
    };
  }
  if (violations.length === 0) {
    return {
      ok: true,
      severity: 'ok',
      message: `No unhandled CV.wrongProduction files in shipped set`,
      details: { handledCounts },
    };
  }

  const message = violations.map(v =>
    `${v.outletId}/${v.criticName} (${v.filename}) SHIPPED with CV.wrongProduction=true (${v.cvConfidence} confidence) and no clear flag; reasoning: ${v.cvReasoning || '(none)'} — ${v.url}`
  ).join('\n');

  return {
    ok: false,
    severity: 'error',
    message,
    details: {
      violations,
      warnings,
      handledCounts,
      showId: show.id,
      requiredClearFlags: CLEAR_FLAGS,
      // Self-declared remediation (task #389 pattern, extended for BRO-219).
      // alert, not workflow: this IS the juan-a-ramirez bypass class — a
      // heuristic auto-clearing or auto-excluding a wrongProduction review
      // is exactly the risk this check exists to catch, so a human must
      // judge each violation.
      remediation: {
        kind: 'alert',
        key: `cv-wrongproduction-unhandled:${show.id}`,
        conditionKey: `opening-night-cv-wrongproduction-unhandled-${show.id}`,
        title: `Unhandled CV.wrongProduction on ${show.title || show.id}`,
        description: message,
        severity: 'error',
        reason: `${violations.length} shipped review(s) with CV.wrongProduction=true and no clear flag`,
      },
    },
  };
}

module.exports = { name, description, run, handledReason, nextSettler, settledForChecklist, awaitingSettlement, awaitingLiveVote, AWAITING_VOTE_GRACE_HOURS, isCorroboratedTemporalOverride, liveVoteKept, CLEAR_FLAGS };
