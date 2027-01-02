'use strict';
/**
 * live-wrong-production-settlement.js (BRO-9286): the pure half of the settler for LIVE reviews whose content check
 * says "a different production" but not with enough confidence for the rebuild to act on it.
 *
 * Why: the opening-week grades (scripts/lib/opening-grade.js) showed most hand fixes on new openings were a session
 * flagging wrongProduction on a review that was live on the site (14 of 22, Nov 29 - Dec 13). In most of those the
 * content verifier had already said so (Jack and the Beanstalk at Hackney: south-london reviewed the Greenwich panto,
 * reviewedVenue "Greenwich Theatre"), but at low confidence, so cvWrongProductionPromotion() kept it advisory
 * ('cv-advisory') and the review stayed live until someone noticed. Owner 2026-12-13: disputes are settled by the
 * models we already run, never by a person. This class asks the same three-model question as the held-out settler
 * (held-out-settlement.js) from the other side:
 *
 *   other_production (every model that answered, 2+)      -> flag wrongProduction=true (an approvedFixes entry bound
 *                                                             to the url + body judged, like an applied fix plan)
 *   nobody says "review" and the content check doubted it -> the same flag
 *   review / not_review                                   -> keep it live; stamped so it is not asked again
 *   not unanimous                                         -> a second round (BRO-9988): each model sees the others'
 *                                                             answers and reasons, unnamed, and answers again
 *   still not unanimous                                   -> safe default: keep it live; settled for this body
 *   no quorum                                             -> a failure; MAX_FAILURES in a row on the same body reach
 *                                                             a worker card that fixes the settler, never the owner
 *                                                             (--stuck --alert, check-corpus-drift.yml)
 *
 * Overriding the rebuild on purpose: 'cv-advisory' and 'own-cast-evidence' are the rebuild declining to act on ONE
 * low-confidence model's word. This settler replaces that single verdict with a unanimous 2-3 model vote, which is the
 * standard the owner set for disputes (2026-12-13). A flag it places is a settled ruling: the held-out queue skips it
 * (held-out-queue.js queueCandidate), and only a refetched body (new binding) re-opens it.
 *
 * not_review excludes only a review whose FIRST content check doubted it is a review at all (BRO-10082, articleDoubt),
 * and never one whose own link or headline says "review" (presentsAsReview):
 * nothing else ever asks about those. For every other row it does not exclude, on purpose: that is a different question with its own guards (the cv wrongArticle
 * path, the ensemble scoreability check). This settler only answers "which production".
 *
 * lane-exempt: this pure module never sees a lane review. Its only caller (scripts/settle-live-wrong-production.js
 * collectRows) hands laneBypasses(d, 'wrongProduction', show) to cvWrongProductionPromotion, which answers reason 'lane',
 * and whyNotRow refuses that row (carve-out:lane), pinned by tests/unit/settle-live-wrong-production.test.mjs.
 *
 * A copy too thin to judge (BRO-10493: a teaser, a login box, share buttons) is never hidden on that vote alone. The
 * models are asked what kind of page it is; unless all of them say it is something else (an event page, a gallery), it
 * stays up and is marked for a refetch. And a file this vote hid is asked about again once its text changes (votedHidden).
 *
 * Every verdict is bound to the url + body judged (approved-fix-flag.js), so a refetched body re-opens the question.
 * Pure (CLAUDE.md §15): scripts/settle-live-wrong-production.js reads files and casts votes.
 */
const { approvedFixBinding, approvedFixStillBound } = require('./approved-fix-flag');
const { voteMayEdit, voteMayFlag, newestStamp } = require('./approved-fix-writer-guards');
const { STAMP, binding } = require('./live-vote-binding');
const { tallyVotes, parseVerdict, buildDisputePrompt, VERDICTS, MAX_TEXT_CHARS } = require('./coverage-hole-settlement');
const { buildSecondRoundPrompt } = require('./held-out-settlement');
const { isThinCopy, buildPageKindPrompt } = require('./thin-copy');

const SETTLER = 'live-wrong-production-settler';
// BRO-9988: a first-round split used to be kept live and only asked again 30 days later, so real errors (a review of the
// 2014 film on a stage page) stayed up and re-fired the daily row. A vote from before this day gets its second round now.
const SECOND_ROUND_FROM = Date.parse('2026-12-29T00:00:00Z');
const KEEP_RECHECK_DAYS = 45;
// A kept review is asked about again only while its show is this recent (BRO-10082).
const KEPT_RECHECK_SHOW_DAYS = 90;
const STUCK_ALERT_KEY = 'live-wrong-production:settler-stuck';
const MAX_FAILURES = 3;
// cvWrongProductionPromotion() reasons that leave a cv.wrongProduction=true verdict advisory on a live review. The
// others ('skip-audit', 'prior-run', 'tour-leg', 'venue-carveout') are deliberate carve-outs by another rule with its
// own evidence, and a hand verdict (manual clear, humanReviewedWrongProduction) is never re-asked. 'allow-early-date'
// is advisory (BRO-10359): it waives a date and says nothing about which production the text reviews, so the lifetime
// sweep reports such a row every day and only a vote can end it. Test: every decline reason is swept or voted on.
const ADVISORY_REASONS = new Set(['cv-advisory', 'own-cast-evidence', 'allow-early-date']);

/** The live verdict, or null (none, judged other content, a failure, or past its recheck). */
function liveSettlement(d, now = Date.now()) {
  const s = d && d[STAMP];
  if (!s || typeof s !== 'object' || !s.verdict) return null;
  if (s.boundTo !== binding(d)) return null;
  if (s.recheckAfter && Date.parse(s.recheckAfter) <= now) return null;
  if (owesSecondRound(s)) return null; // voted before the second round existed: re-opened once
  return s;
}

/** Did the models that answered give more than one answer? */
function notUnanimous(votes) {
  return Object.values(votes || {}).filter((n) => Number(n) > 0).length > 1;
}

/** A kept review whose first vote was split. A flag placed with nobody saying "review" owes nothing. */
const owesSecondRound = (s) => s.verdict !== 'other_production' && notUnanimous(s.votes) && !(s.round >= 2);

/**
 * When an earlier vote on this same body put the review back in the queue (its recheck date came, or it never had a
 * second round), or null. The daily sweep gives the vote its normal hours from here before calling the row unhandled.
 */
function queuedAgainSince(d) {
  const s = d && d[STAMP];
  if (!s || typeof s !== 'object' || !s.verdict || s.boundTo !== binding(d)) return null;
  if (owesSecondRound(s)) return SECOND_ROUND_FROM;
  const at = Date.parse(s.recheckAfter || '');
  return Number.isFinite(at) ? at : null;
}

/** A person's earlier ruling on which production this review covers (a manual clear or a reviewed verdict). */
function handSettledProduction(d) {
  return !!d && (d.wrongProductionManualClear === true || d.wrongProductionOverride === true || typeof d.humanReviewedWrongProduction === 'boolean');
}

/**
 * BRO-9400: has the "is this URL's venue another production?" question been answered for this body? The rebuild's
 * venue-url-mismatch check stops re-queueing a review once it has: a live vote (any verdict, a split included, until its
 * recheck date) or a person's earlier ruling. A flag placed by the vote excludes the review on its own.
 */
function venueQuestionSettled(d, now = Date.now()) {
  return handSettledProduction(d) || liveSettlement(d, now) !== null;
}

/** Consecutive failed attempts on the current body. */
function failureCount(d) {
  const s = d && d[STAMP];
  if (!s || s.verdict || s.boundTo !== binding(d)) return 0;
  return Number(s.failures) || 0;
}

// BRO-9988: a row that failed MAX_FAILURES times was never asked again, so fixing the cause did not settle it. One more
// try a day, on the same cheap vote; between tries it still counts as failing, so the alert stays up while it fails.
const FAILED_RETRY_HOURS = 20;
function failedVoteRetryDue(d, now) {
  const at = Date.parse((d[STAMP] || {}).at || '');
  return Number.isFinite(at) && now - at >= FAILED_RETRY_HOURS * 3600000;
}

/**
 * Is this record a row for the settler? A live review (explainExclusion null) whose content check says another
 * production, kept advisory by `promotion` (cvWrongProductionPromotion's answer), with no hand verdict and no live
 * settlement of its own.
 * @param {object} d review record
 * @param {{live:boolean, promotion:{promote:boolean, reason?:string}|null, now?:number}} ctx
 * @returns {string|null} why it is NOT a row, or null when it is one
 */
function whyNotRow(d, { live, promotion, venueMismatch = false, articleDoubt = false, laneHolds = false, reask = false, now = Date.now() }) {
  if (!d) return 'no-record';
  const cv = d.contentVerification;
  // BRO-9400: a West End review whose URL names another venue (rebuild's isVenueMismatch, e.g. an Almeida run filed
  // under the Ambassadors transfer) asks the same "which production" question. Before this it only went to
  // data/audit/needs-human-review.json, where nothing answered it (the same 115 rows from Nov 1 to Dec 15).
  const venueRow = (venueMismatch === true || articleDoubt === true) && !(cv && cv.wrongProduction === true && promotion && promotion.promote);
  if (!venueRow && (!cv || cv.wrongProduction !== true)) return 'cv-not-wrong-production';
  if (d.wrongProduction === true || d.wrongShow === true) return 'already-flagged';
  if (!live) return 'not-live';
  if (d._locked === true) return 'locked';
  // A person already said it is a review; which production it covers may still be asked.
  if (articleDoubt && d.nonReviewManualClear === true && venueMismatch !== true && !(cv && cv.wrongProduction === true)) return 'hand-cleared';
  if (handSettledProduction(d)) return d.wrongProductionManualClear === true || d.wrongProductionOverride === true ? 'hand-cleared' : 'hand-reviewed';
  if (venueRow) {
    // cvWrongProductionPromotion answers before its lane check when the cv verdict is not wrong-production, so the
    // caller's own laneBypasses answer is checked here too (ship-check). A cv carve-out by another rule stands as well.
    if (laneHolds === true || (promotion && promotion.reason === 'lane')) return 'carve-out:lane';
    if (cv && cv.wrongProduction === true && promotion && !promotion.promote && !ADVISORY_REASONS.has(promotion.reason)) return `carve-out:${promotion.reason || 'none'}`;
  } else {
    if (!promotion || promotion.promote) return 'rebuild-promotes';
    if (!ADVISORY_REASONS.has(promotion.reason)) return `carve-out:${promotion.reason || 'none'}`;
  }
  if (!String(d.fullText || '').trim()) return 'no-text';
  if (!reask && liveSettlement(d, now)) return 'settled';
  if (failureCount(d) >= MAX_FAILURES && !failedVoteRetryDue(d, now)) return 'settler-failing';
  return null;
}

/** The settler's scope (scripts/settle-live-wrong-production.js): is the show in scope: opened within `recentDays` of now, or not opened yet; null = every show. */
function inScope(show, { recentDays, all, now = Date.now() }) {
  if (!show) return false;
  if (all || recentDays === null || recentDays === undefined) return true;
  const open = Date.parse(show.openingDate || '');
  if (!Number.isFinite(open)) return /^(upcoming|previews|open)/i.test(String(show.status || ''));
  return open >= now - recentDays * 864e5;
}

/**
 * BRO-7894: the rebuild's CV pre-pass (rebuild-all-reviews.js) acts on a wrong-production verdict
 * only at high/medium confidence, or low with strong different-show evidence (cvLowButStrong);
 * cvWrongProductionPromotion leaves that gate to its callers. A low verdict it answers
 * promote:true for (no confident ensemble score to make it 'cv-advisory') was therefore skipped
 * by the rebuild AND by this settler ('rebuild-promotes'): nobody ruled on it, and the lifetime
 * sweep re-fired on it (6 past daily-row cases). With the gate folded in it is advisory, so the
 * vote takes it.
 * The same goes for a STALE verdict (the text changed after the check): the rebuild skips it at any confidence, except a
 * high "wrong article" one that names a different show (its trustWrongArticleDespiteStale). Both sides passing it to the
 * other left 5 past daily rows with nobody to rule on them (Dec 2026 replay).
 */
function rebuildEffectivePromotion(d, promotion, cvLowButStrong = false) {
  if (!promotion || promotion.promote !== true) return promotion;
  const { computeCvIsStale, hasStrongDifferentShowSignal } = require('./review-guards');
  const cv = (d && d.contentVerification) || {};
  const conf = cv.confidence;
  const acts = conf === 'high' || conf === 'medium' || cvLowButStrong;
  const trustedStale = cv.wrongArticle === true && conf === 'high' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
  if (!acts || (computeCvIsStale(d) && !trustedStale)) {
    return { promote: false, reason: 'cv-advisory' };
  }
  return promotion;
}

/**
 * BRO-7894: the vote's queue decision for one record, shared by the settler (collectRows) and the lifetime sweep, so the
 * sweep never waits for a vote that is not coming. `borrowed`: the verdict is a same-url duplicate copy's, which the
 * rebuild never sees, so it stays advisory. `raw` is the promotion gate's answer, `promotion` the one the rebuild acts on.
 * @returns {{why:string|null, promotion:object|null, raw:object|null, cvLowButStrong:boolean}} why = whyNotRow's answer
 */
function queueDecision(d, show, { live, borrowed = false, venueMismatch = false, articleDoubt = false, reask = false, now = Date.now() }) {
  const { hasStrongDifferentShowSignal } = require('./review-guards');
  const cv = d.contentVerification || {};
  // Same inputs the rebuild's CV pre-pass uses, so a lane review comes back reason 'lane' and is never voted on.
  const cvLowButStrong = cv.confidence === 'low' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning);
  let laneHolds = false;
  try { laneHolds = require('./opening-night-lane/trust-model').laneBypasses(d, 'wrongProduction', show); } catch { laneHolds = true; }
  let raw = null;
  let promotion = null;
  try {
    raw = require('./cv-wrongproduction-promotion').cvWrongProductionPromotion(d, show, { cvLowButStrong, laneHolds });
    promotion = rebuildEffectivePromotion(d, raw, cvLowButStrong);
  } catch { promotion = null; }
  if (borrowed && promotion && promotion.promote) promotion = { promote: false, reason: 'cv-advisory' };
  return { why: whyNotRow(d, { live, promotion, venueMismatch, articleDoubt, laneHolds, reask, now }), promotion, raw, cvLowButStrong };
}

/**
 * Default --recent-days of the settler run in enrich-reviews.yml (every 6h): null = every show (BRO-10082). At 90 days,
 * 1,168 doubted reviews on older shows had no vote coming, and every review of a page added for an earlier run was out
 * of scope from the start.
 */
const DEFAULT_RECENT_DAYS = null;

// BRO-7894: a verdict stamped this recently is in scope whatever the show's age. A re-verification
// of an older show's review (Angry Alan 2025, Les Mis arena concert, Nov 2026) otherwise had no
// vote to settle it and re-fired the daily cv-wrongproduction lifetime-sweep row.
const FRESH_VERDICT_DAYS = 7;

/** Was this record's content-check verdict stamped within FRESH_VERDICT_DAYS of now? */
function freshVerdict(d, now = Date.now()) {
  const t = Date.parse((d && d.contentVerification && d.contentVerification.verifiedAt) || '');
  return Number.isFinite(t) && t <= now && now - t <= FRESH_VERDICT_DAYS * 864e5;
}

/**
 * One record's scope for the vote: its show is in scope, its verdict is fresh, or the vote already
 * stamped it (a split or keep with a recheck date, or failed attempts): once admitted it stays in
 * scope for its rechecks and the --stuck audit after the verdict ages past FRESH_VERDICT_DAYS
 * (Codex ship-check 2026-12-22).
 */
function rowInScope(show, d, { recentDays = DEFAULT_RECENT_DAYS, all = false, now = Date.now() } = {}) {
  return !!show && (inScope(show, { recentDays, all, now }) || freshVerdict(d, now)
    || !!(d && d[STAMP] && typeof d[STAMP] === 'object'));
}

/** Does the stored content check say "another production" about the text stored now (not one fetched since)? */
function contentCheckDoubts(d) {
  return !!d.contentVerification && d.contentVerification.wrongProduction === true && !require('./review-guards').computeCvIsStale(d);
}

/**
 * Does the page itself say it is a review: its link (/reviews/, -broadway-review), its headline "(Broadway review)", or
 * the content check's own article type? Then a "not a review" vote is about what we saved (a cookie wall, a cut-off
 * lede, a 200-word capsule), not about the article, and it must not take the review down. 19 of the 77 reviews this
 * rule hid Dec 27-29 2026 were real ones like that (BRO-9988). Another show's review is "other_production", so this
 * never shields one. The same holds when the content check doubted the production too: that check read the same bad copy.
 * A rating the page itself prints says so too (BRO-10410): a paywalled post shows only a plot teaser, and its "****"
 * headline was recorded minutes before all three models called the teaser "not a review" and took it down.
 */
function presentsAsReview(d) {
  const head = String(d.fullText || '').slice(0, 300);
  // "<show>-on-broadway-reviews-b2949783" is a news item about the reviews, not one of them.
  const link = require('./content-filters').isReviewSlugUrl(d.url) && !/[-_]reviews[-_][^/]*\/?$/i.test(String(d.url).split(/[?#]/)[0]);
  const cv = d.contentVerification || {};
  // The content check's "review" counts only when it did not also doubt the production: a print cutting of another play
  // is a review too, and does not belong here.
  return link || /\([^()]{0,40}\breview\)/i.test(head) || (cv.articleType === 'review' && cv.wrongProduction !== true)
    || (hasPrintedRating(d) && cv.wrongProduction !== true);
}

/** Is a critic's rating read off the outlet's own page on file? Loose text patterns ("1/5" in a page
 * count) do not count, nor does json-ld: a ticket shop's page carries its customers' 4.5/5 there. */
function hasPrintedRating(d) {
  return !!d.originalScore && d.originalScoreCleared !== true && d.originalScoreSource !== 'json-ld'
    && require('./score-extractors').OUTLET_VERIFIED_SOURCES.has(d.originalScoreSource)
    && !require('./star-reliability').LOW_RELIABILITY_EXTRACTION.has(d.originalScoreSource);
}

const NOT_A_REVIEW_REASON = 'BRO-10082 model vote: not a review of this show';
// The coverage-holes vote (settle-coverage-holes.js) hides never-scored files on the same question, and made the same
// mistake on 9 thin copies. Its flags are re-opened here too, so the page-kind question is asked in one place.
const VOTE_REASONS = new RegExp(`^(?:${NOT_A_REVIEW_REASON}$|auto \\(not a review\\): models agreed the page )`);
const REJECTION_FIELDS = ['rejectionReason', 'rejectedAt', 'rejectedBy', 'rejectionReasoning', 'rejectionAgreeCount'];
const VOTERS_THAT_HIDE = new Set([SETTLER, require('./coverage-hole-settlement').SETTLER]);

/**
 * BRO-10493: a file this vote hid as "not a review", without the flag, when the question is open again: the text or the
 * link changed since (a refetch brought the article), or the copy it judged was too thin and nobody asked what kind of
 * page it is. Null otherwise. Nothing else re-opens one: 16 refetched files, a full Curtain Up review of Death of a
 * Salesman among them, were still hidden on the vote about their old text on 2027-01-01.
 */
function votedHidden(d) {
  if (!d || d.isNonReview !== true || !VOTE_REASONS.test(String(d.isNonReviewReason || '')) || d._locked === true) return null;
  const last = newestStamp(d, 'isNonReview');
  if (last && !VOTERS_THAT_HIDE.has(last.by)) return null; // someone else has ruled since
  const s = d[STAMP] && typeof d[STAMP] === 'object' ? d[STAMP] : {};
  // The approval holds what the flag was placed on; a failed attempt since then re-stamps `s` but not the approval.
  const changed = last && last.boundTo ? !approvedFixStillBound(last, d) : s.boundTo !== binding(d);
  if (!changed && !(isThinCopy(d) && !s.pageKind)) return null;
  // The scorer's own "not a review" on the same copy goes with it, or the file is never live enough to be asked about.
  // One given after the text changed is about the text on file now, and stands.
  const { isAutomatedTextRejection } = require('./stale-automated-text-verdict');
  const sameCopy = d.rejectionReason === 'not_a_review' && isAutomatedTextRejection(d)
    && (!changed || require('./review-guards').isTimestampAfter(d.textFetchedAt, d.rejectedAt));
  return { record: { ...d, isNonReview: false, isNonReviewReason: null, ...(sameCopy ? Object.fromEntries(REJECTION_FIELDS.filter((k) => k in d).map((k) => [k, null])) : {}) }, changed };
}

const recheck = (now, days) => new Date(now + days * 864e5).toISOString();
function stampOf(d, fields, now) {
  return { ...fields, by: SETTLER, boundTo: binding(d), at: new Date(now).toISOString() };
}

/**
 * The decision for one row once the vote is in.
 * @param {object} d review record
 * @param {object|null} tally tallyVotes() output; null asks for a vote
 * @returns {{action:string, needsVote?:boolean, edits?:object, stamp?:object, votes?:object}}
 */
function planRow(d, opts = {}) {
  const now = opts.now || Date.now();
  const plan = planVote(d, { ...opts, now });
  return !plan.edits || voteMayEdit(d, plan.edits) ? plan : keptApproved(d, now);
}

/** BRO-10503: a fix made by hand kept this very text live; a vote does not overturn it. Final until the text changes. */
function keptApproved(d, now) {
  return { action: 'kept-approved', stamp: stampOf(d, { verdict: 'split-kept-live', reason: 'an approved fix for this text says it belongs here; kept live' }, now) };
}

function planVote(d, { tally = null, pageKind = null, round = 1, venueRow = false, articleDoubt = false, urlPlace = null, doubted = contentCheckDoubts(d), now = Date.now() } = {}) {
  const stamped = (fields) => stampOf(d, { ...fields, ...(round > 1 ? { round } : {}) }, now);
  if (!tally) return { action: 'vote', needsVote: true };
  if (tally.outcome === 'no-quorum') {
    return { action: 'failed', stamp: stampOf(d, { verdict: null, failures: failureCount(d) + 1, answered: tally.answered }, now) };
  }
  const votes = tally.counts || {};
  // BRO-9988: nobody says it is a review of this production, and the content check already said so: it does not belong
  // here whether the models call it "another production" or "not a review" (a 2012 cutting of a different play was
  // "not a review" to all of them, and stayed up).
  // Only for a doubt about this very text, read whole: the prompt cuts a long page, and the review may sit past the cut.
  // And not when every model said "not a review" of a page that says it is one: that is a bad copy (presentsAsReview).
  const badCopy = !(votes.review > 0) && !(votes.other_production > 0) && (presentsAsReview(d) || d.nonReviewManualClear === true); // or a person said it is one
  // BRO-10493: everyone read a teaser or share buttons and said "not a review". That is about the copy, so it hides the
  // file only when they also agree the page itself is something else. Otherwise it stays up and is fetched again.
  const allNotReview = tally.answered >= 2 && votes.not_review === tally.answered;
  if (allNotReview && (articleDoubt || doubted) && d.nonReviewManualClear !== true && isThinCopy(d)) {
    if (!badCopy && !pageKind) return { action: 'ask-page-kind', needsPageKind: true, votes };
    if (!badCopy && pageKind.outcome === 'no-quorum') {
      return { action: 'failed', stamp: stampOf(d, { verdict: null, failures: failureCount(d) + 1, answered: pageKind.answered }, now) };
    }
    if (badCopy || pageKind.counts.not_review !== pageKind.answered) {
      return { action: 'thin-copy-kept', refetch: true, stamp: stamped({ verdict: 'thin-copy', votes, recheckAfter: recheck(now, KEEP_RECHECK_DAYS), ...(pageKind ? { pageKind: pageKind.counts } : {}), reason: 'too little of the page was saved to judge it; kept live and fetched again' }) };
    }
  }
  const readWhole = String(d.fullText || '').length <= MAX_TEXT_CHARS;
  const nobodyKeeps = !(votes.review > 0) && tally.answered >= 2 && doubted && !badCopy && readWhole;
  if (!nobodyKeeps && round < 2 && (tally.outcome === 'split' || notUnanimous(votes))) return { action: 'deliberate', needsDeliberation: true, votes };
  if (!nobodyKeeps && tally.outcome === 'split') {
    return { action: 'split-kept-live', stamp: stamped({ verdict: 'split-kept-live', votes, reason: 'models still disagreed after seeing each other\'s reasons; kept live (final for this text)' }) };
  }
  // Flagging needs every model that answered (at least 2) to say other_production, the held-out settler's bar: a
  // wrong flag takes a real review off the site, a wrong keep leaves today's site. Backtest (2 voters, 2026-12-13): 16
  // of 19 hand-flagged reviews flagged, 2 of 30 hand-cleared ones flagged.
  if (!nobodyKeeps && tally.verdict === 'other_production' && votes.other_production !== tally.answered) {
    return { action: 'split-kept-live', stamp: stamped({ verdict: 'split-kept-live', votes, reason: 'not every model said another production, after a second round; kept live (final for this text)' }) };
  }
  // BRO-10370: Deadline's season pages (47,000 to 70,000 characters) hold Purpose, Redwood and The Outsiders in full past
  // the cut, and three models that saw only the top took all three down.
  if (articleDoubt && allNotReview && !readWhole) {
    return { action: 'split-kept-live', stamp: stamped({ verdict: 'split-kept-live', votes, reason: `models read only the first ${MAX_TEXT_CHARS} characters; kept live (final for this text)` }) };
  }
  if (articleDoubt && !badCopy && tally.verdict === 'not_review' && (tally.counts || {}).not_review === tally.answered) {
    return {
      action: 'flag-not-a-review',
      // lane-guarded: collectRows hands whyNotRow laneHolds, and an article-doubt row on a lane review is carve-out:lane
      edits: { isNonReview: true, isNonReviewReason: NOT_A_REVIEW_REASON },
      stamp: stamped({ verdict: 'not_review', votes, ...(pageKind ? { pageKind: pageKind.counts } : {}) }),
      votes,
    };
  }
  if (nobodyKeeps || tally.verdict === 'other_production') {
    const why = !(votes.other_production > 0) ? 'does not review this production' : urlPlace ? `reviews the production at ${urlPlace} (named in the url)` : d.contentVerification && d.contentVerification.reviewedVenue
      ? `reviews the production at ${String(d.contentVerification.reviewedVenue).slice(0, 120)}`
      : 'reviews a different production';
    return {
      action: 'flag-wrong-production',
      // lane-guarded: collectRows (settle-live-wrong-production.js) passes laneBypasses into cvWrongProductionPromotion; a lane row is carve-out:lane and never reaches here
      edits: { wrongProduction: true, wrongProductionReason: `BRO-9286 model vote: ${why}` },
      stamp: stamped({ verdict: 'other_production', votes, ...(pageKind ? { pageKind: pageKind.counts } : {}) }),
      votes,
    };
  }
  // A venue-URL row kept live is settled for its body: the URL does not change, so re-asking every 45 days would only
  // re-bill the same answer across every old West End show (ship-check). A refetched body reopens it (binding).
  return { action: 'kept-live', stamp: stamped({ verdict: tally.verdict, votes, ...(venueRow ? {} : { recheckAfter: recheck(now, KEEP_RECHECK_DAYS) }) }) };
}

/**
 * Apply a plan to a record (mutates and returns it). The stamp is bound to the record after the edits (none touch the
 * url or body). The flag is recorded like execute-approved-fix.js records a plan: one approvedFixes entry per field,
 * bound to the body judged, so the push restore re-applies it all-or-none and hasApprovedFlag() honours it.
 */
function applyPlan(d, plan, now = Date.now()) {
  for (const [k, v] of Object.entries(plan.edits || {})) d[k] = v;
  // Every writer that sets wrongProduction=true retracts a fresh auto-clear breadcrumb, or the push-time restore can
  // read the flag as a clear to undo (review-write-guard.js invalidateWrongProductionAutoClear, BRO-2708).
  if (plan.edits && plan.edits.wrongProduction === true) require('./review-write-guard').invalidateWrongProductionAutoClear(d);
  if (plan.edits) {
    const at = new Date(now).toISOString();
    const boundTo = approvedFixBinding(d);
    const entries = Object.entries(plan.edits).map(([field, newValue]) => ({
      fixId: `${SETTLER}-${at.slice(0, 10)}`, field, newValue, at, by: SETTLER,
      reason: plan.released ? 'model vote: no longer called "not a review" (the copy it judged changed or was too thin)' : plan.edits.isNonReview ? 'model vote: not a review of this show' : 'model vote: a review of a different production', ...(plan.votes ? { votes: plan.votes } : {}), boundTo,
    }));
    d.approvedFixes = [...(Array.isArray(d.approvedFixes) ? d.approvedFixes : []), ...entries];
  }
  if (plan.refetch) d.needsRefetch = true; // not a ruling: no approvedFixes entry (collect-review-texts.js clears it)
  if (plan.stamp) d[STAMP] = plan.stamp;
  return d;
}

/**
 * The stuck-settler alert (audit side): rows the vote failed on MAX_FAILURES times running. Ids and counts only.
 * @param {{scanned:number, rows:Array<{file:string, failures:number}>}} out
 */
function decideStuckAlert(out) {
  const { buildAuditAlert } = require('./audit-alert');
  if (!out || !(out.scanned > 0)) return [];
  return [buildAuditAlert({
    conditionKey: STUCK_ALERT_KEY,
    rows: (out.rows || []).map((r) => `${r.file}: live; the model vote failed ${r.failures} times running`),
    title: (n) => `The model vote keeps failing on ${n} live wrong-production ${n === 1 ? 'review' : 'reviews'}`,
    intro: 'scripts/settle-live-wrong-production.js (enrich-reviews.yml, every 6 hours) settles live reviews the content check calls another production by a Claude/OpenAI/Gemini vote (BRO-9286). It failed on these 3 times running: its model calls are not answering.',
    hint: 'Fix the settler (API keys, model ids, quota), then run node scripts/settle-live-wrong-production.js --apply. Do not read the texts or settle the rows by hand, and do not ask the owner. Done when node scripts/settle-live-wrong-production.js --stuck reports 0.',
    resolveReason: 'the model vote settled every live wrong-production review',
  })];
}

/**
 * Settle one record. `explain` is explainExclusion; `castVote(prompt)` returns [{ model, verdict }]. Returns
 * { action, next, changed, votes }; the input is not mutated. A flag is re-checked with `explain`: if the review is
 * still live after it, nothing is written and the attempt counts as a failure.
 */
async function settleRecord(d, opts) {
  const hidden = votedHidden(d);
  if (!hidden) return settleLive(d, opts);
  const now = opts.now || Date.now();
  const r = await settleLive(hidden.record, { ...opts, articleDoubt: true });
  // No answer: it stays hidden as it was, and the attempt is counted.
  if (!r.changed || !(r.next[STAMP] || {}).verdict) {
    const next = r.changed ? { ...d, [STAMP]: r.next[STAMP] } : d;
    return { ...r, next, changed: r.changed };
  }
  if (r.next.isNonReview === true) {
    return { ...r, action: 'kept-hidden', next: { ...r.next, ...Object.fromEntries(REJECTION_FIELDS.filter((k) => k in d).map((k) => [k, d[k]])) } };
  }
  // Every model read it and called it a review: later checks may not hide it again. A thin or split one gets no such
  // marker, so its full copy is judged like any other.
  const isReview = r.next[STAMP].verdict === 'review' && Object.keys(r.next[STAMP].votes || {}).length === 1;
  const clear = { isNonReview: false, isNonReviewReason: null, ...(isReview ? { nonReviewManualClear: true } : {}) };
  const next = applyPlan(r.next, { edits: clear, released: true, votes: r.next[STAMP].votes }, now);
  return { ...r, action: `released (${r.action})`, next, changed: true };
}

async function settleLive(d, { show, filePath, explain, castVote, prompt, voterCount, venueRow = false, articleDoubt = false, urlPlace = null, doubted = contentCheckDoubts(d), now = Date.now() }) {
  // No flag this vote could place is open to it: nothing to ask, nothing to pay for.
  if (!voteMayFlag(d, 'wrongProduction') && !(articleDoubt && voteMayFlag(d, 'isNonReview'))) {
    return { action: 'kept-approved', changed: true, next: applyPlan(JSON.parse(JSON.stringify(d)), keptApproved(d, now), now), votes: null };
  }
  // Under two voters no vote can reach quorum: count the failure without paying for a call.
  const base = voterCount >= 2 ? prompt() : '';
  let votes = voterCount >= 2 ? await castVote(base) : [];
  // BRO-10082: an old show's kept verdict is settled for its body too: nothing about it changes, so asking again every 45
  // days would only re-bill the same answer across the whole back catalogue. A refetched body reopens it (binding).
  const settledForBody = venueRow || !inScope(show, { recentDays: KEPT_RECHECK_SHOW_DAYS, now });
  let plan = planRow(d, { tally: tallyVotes(votes), venueRow: settledForBody, articleDoubt, urlPlace, doubted, now });
  if (plan.needsDeliberation) {
    // Same second round, same rules as held-out-settlement.js settleRecord: everyone who answered must answer again, or
    // a dissenter lost to an error would leave a "unanimous" flag behind.
    const first = votes;
    votes = await castVote(buildSecondRoundPrompt(base, first));
    const again = (m) => votes.find((v) => v && v.model === m);
    const missing = first.filter((v) => v && VERDICTS.includes(v.verdict) && !VERDICTS.includes((again(v.model) || {}).verdict));
    if (missing.length && missing.every((m) => /spend cap/i.test(String((again(m.model) || {}).error || '')))) {
      return { action: 'deferred (spend cap in second round)', changed: false, next: d, votes };
    }
    const tally = missing.length ? { outcome: 'no-quorum', answered: votes.filter((v) => v && VERDICTS.includes(v.verdict)).length } : tallyVotes(votes);
    plan = planRow(d, { tally, round: 2, venueRow: settledForBody, articleDoubt, urlPlace, doubted, now });
  }
  if (plan.needsPageKind) {
    const first = plan.votes;
    votes = await castVote(buildPageKindPrompt(show, d));
    const unread = votes.filter((v) => !v || !VERDICTS.includes(v.verdict));
    if (votes.length - unread.length < 2 && unread.every((v) => /spend cap/i.test(String((v || {}).error || '')))) {
      return { action: 'deferred (spend cap in the page-kind question)', changed: false, next: d, votes };
    }
    plan = planRow(d, { tally: { outcome: 'decided', verdict: 'not_review', counts: first, answered: first.not_review }, pageKind: tallyVotes(votes), round: 2, venueRow: settledForBody, articleDoubt, urlPlace, doubted, now });
  }
  let next = applyPlan(JSON.parse(JSON.stringify(d)), plan, now);
  if (plan.action.startsWith('flag-') && explain(next, show, filePath) === null) {
    const fail = planRow(d, { tally: { outcome: 'no-quorum', answered: 0 }, now });
    next = applyPlan(JSON.parse(JSON.stringify(d)), fail, now);
    return { action: 'flag-ineffective (still live)', changed: true, next, votes };
  }
  return { action: plan.action, changed: JSON.stringify(next) !== JSON.stringify(d), next, votes };
}

/**
 * BRO-10082: did the content check read another house in the text than this show's (reviewedVenueContradicts knows the
 * renames), for a review no declared earlier run or tour leg explains?
 */
function namesAnotherVenue(d, show) {
  const { reviewedVenueContradicts, computeCvIsStale } = require('./review-guards');
  if (!reviewedVenueContradicts(d, show) || computeCvIsStale(d)) return false;
  return !inDeclaredRun(d, show);
}

/** Days before a run's first night that a page saved in the web archive cannot be a review of that run. */
const ARCHIVE_LEAD_DAYS = 45;

/**
 * BRO-10445: does an undated review belong to another run of the title that has its own page? Only a date keeps an
 * earlier run's review off a later run's page (two Slave Play 2019 reviews scored the 2021 return), so an undated one is
 * asked about when it names another run's theater and never this show's, or when the web archive saved the page before
 * this run began (whether or not we have a page for the run it saw).
 * @param {object} d review record
 * @param {object} show the show whose page it is on
 * @param {Array<object>|function():Array<object>} siblings the title's other productions; a function is called only when needed (slow)
 * @returns {{theater:string, openingDate:string, savedOn:string}|null} theater is '' when only the archive date speaks, savedOn
 *   is '' when only the text does
 */
function undatedOtherRun(d, show, siblings, now = Date.now()) {
  // toDateMs reads "February 10th, 2023" too; a bare Date.parse called those reviews undated.
  const { toDateMs } = require('./date-utils');
  if (!d || !show || !show.venue || Number.isFinite(toDateMs(d.publishDate))) return null;
  if (/\btour\b/i.test(`${show.category || ''} ${show.venue}`) || /-tour-/.test(String(show.id))) return null;
  // An earlier run this page counts as its own (priorRuns without inheritReviews: false) explains its theater and its time.
  const counted = (Array.isArray(show.priorRuns) ? show.priorRuns : []).filter((p) => p && p.inheritReviews !== false);
  let savedOn = '';
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(String(d.archiveOrgTimestamp || ''));
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}`;
    const saved = Date.parse(iso);
    // A page is saved after it is written, so a copy from any time after a counted run began may be a review of that run.
    const ours = counted.some((p) => saved >= toDateMs(p.previewsStartDate || p.openingDate)) || inDeclaredRun({ publishDate: iso }, show);
    if (saved < toDateMs(show.previewsStartDate || show.openingDate) - ARCHIVE_LEAD_DAYS * 864e5 && !ours) savedOn = iso;
  }
  const text = ` ${plainWords(d.fullText)} `;
  const own = houseNames(show);
  let named = null;
  if (text.length > 300 && ![...own, ...counted.flatMap(houseNames)].some((h) => saysHouse(text, h))) {
    const ownCores = new Set(own.map((h) => h.core));
    // A run still to open has no reviews yet; one with no opening date on file may have.
    named = ((typeof siblings === 'function' ? siblings() : siblings) || [])
      .filter((s) => s && s.id !== show.id && s.venue && !(toDateMs(s.openingDate) > now) && !/^(upcoming|announced)$/.test(String(s.status)))
      .find((s) => houseNames(s).some((h) => !ownCores.has(h.core) && namesTheatre(text, h))) || null;
  }
  return named || savedOn ? { theater: named ? named.venue : '', openingDate: (named && named.openingDate) || '', savedOn } : null;
}

/** Does the text call this house a theater ("Golden Theatre", "Theatre Royal Haymarket")? */
function namesTheatre(text, h) {
  return new RegExp(` ${h.core} theat(er|re) `).test(text) || (/ theat(er|re) /.test(` ${h.full} `) && h.core.includes(' ') && text.includes(` ${h.full} `));
}

/** Does the text name this house at all? A single word counts only as a house ("Golden Theatre", "at the Golden"), not as prose. */
function saysHouse(text, h) {
  if (h.core.includes(' ')) return text.includes(` ${h.core} `);
  return namesTheatre(text, h) || text.includes(` ${h.full} `) && h.full !== h.core || (!COMMON_WORD.has(h.core) && new RegExp(` (at|in|to) (the )?${h.core} `).test(text));
}

/** Lower-case words only, accents folded. */
function plainWords(v) {
  return String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Words of a house name that are ordinary prose ("on stage", "the company"), so never a house by themselves. */
const COMMON_WORD = new Set(['stage', 'stages', 'company', 'house', 'playhouse', 'studio', 'studios', 'center', 'centre', 'garden', 'square', 'street', 'space', 'royal', 'world', 'works', 'festival', 'place', 'arts', 'theaters', 'theatres', 'downtown', 'national', 'public', 'court', 'hall', 'room', 'academy', 'island', 'warehouse', 'factory', 'church']);

/**
 * How a review may write a run's house: `full` is the whole name, `core` the name without "the", "theatre" or
 * "centre" at either end, never inside ("Circle in the Square", "Manhattan Theatre Club") ("Barbican Centre" and "Barbican Theatre" are one house). A city, a room or a suffix is also
 * dropped ("Mercury Theater, Chicago", "Signature Center/Linney Courtyard", "Drury Lane- Oakbrook").
 */
function houseNames(s) {
  const { venueAliases } = require('./show-names');
  return [s.venue, s.venueSpellingNormalizedFrom].filter(Boolean).flatMap((v) => [v, ...String(v).split(/\s*[,/]\s*|\s*[-–—]\s+/).slice(0, 1)]).flatMap(venueAliases).flatMap((v) => {
    const full = plainWords(v);
    const core = full.replace(/^(?:(?:the|theatre|theater) )+/, '').replace(/(?: (?:theatre|theater|centre|center))+$/, '');
    const last = core.split(' ').pop();
    // "John Golden" is written "Golden Theatre", "Bernard B. Jacobs" is "Jacobs Theatre".
    return [{ full, core }, ...(core.includes(' ') && last.length > 4 && !COMMON_WORD.has(last) ? [{ full, core: last }] : [])];
  }).filter((h) => h.core.length > 3);
}

/** Was this review published during an earlier run or tour leg the show's own page declares as the same production? */
function inDeclaredRun(d, show) {
  const { isWithinPriorRun, isWithinOptOutPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  // An earlier run that has its own page (inheritReviews: false) explains nothing: its reviews belong there.
  const counted = isWithinPriorRun(d.publishDate, show.priorRuns) && !isWithinOptOutPriorRun(d.publishDate, show.priorRuns);
  return !!counted || !!isWithinTourLeg(d.publishDate, show.tourLegs);
}

/** The prompt note one settler row needs. The url's place goes first: its note caught about twice as many (BRO-9606). */
function promptContext(row, venueNamed) {
  if (row.otherRun) return { otherRun: row.otherRun };
  if (row.urlPlace) return { urlPlace: row.urlPlace };
  if (row.venueInText) return { venueMismatch: row.venueInText, venueInText: true };
  return { venueMismatch: row.venueMismatch ? venueNamed() : null };
}

/** The vote prompt: the shared dispute question with the other productions of the title listed. */
function buildPrompt(show, d, siblings, { venueMismatch = null, venueInText = false, urlPlace = null, otherRun = null } = {}) {
  const asked = buildDisputePrompt(show, d, { siblings });
  const at = asked.indexOf('\nAnswer with one verdict:');
  const add = (text, note) => (at === -1 ? text + note : text.slice(0, at) + note + text.slice(at));
  // BRO-10370: both models answered "other_production" to a column that reviews the BAM Hamlet and then Bedlam's Othello,
  // on the Othello page, because most of it is about Hamlet. On every form of the question: that url names BAM.
  // A show that closed and came back has one page with the later opening date, and its May reviews looked like another
  // production's (Othello, back in November). Only this vote is told: it takes live reviews down, while the votes that put
  // hidden ones back must not pull in an earlier run kept off on purpose. A run with its own page is not ours.
  const earlier = (Array.isArray(show.priorRuns) ? show.priorRuns : []).filter((r) => r && r.inheritReviews !== false && (r.openingDate || r.previewsStartDate || r.closingDate))
    .slice(0, 6).map((r) => `- ${r.venue || show.venue || show.theater || 'same venue'}, ${r.previewsStartDate || r.openingDate || 'unknown'} to ${r.closingDate || 'unknown'}`);
  const question = add(asked, [
    '',
    ...(earlier.length ? ['Earlier runs of this same production (a review of one of these is "review", not "other_production"):', ...earlier, ''] : []),
    'Note: one article may review several shows. Look for the part about the production above before you answer. If the critic',
    'saw it and assesses it, even in a few sentences, second, or as a comparison, it is "review", however much is about another show.',
  ].join('\n'));
  // BRO-10445: the same staging on two pages, so "same director and company" settles nothing. Which run did the critic see?
  if (otherRun) {
    const facts = otherRun.savedOn
      ? `Note: this review has no date, but the web archive saved this page on ${otherRun.savedOn}, before the run above began (${show.previewsStartDate || show.openingDate}).`
        + ' It can only be about the run above if the text itself says so (its cast, its theater, or a preview performance of it).'
      : `Note: this review has no date. The same title also ran at ${otherRun.theater}${otherRun.openingDate ? `, opening ${otherRun.openingDate}` : ''}, and that run has its own page.`;
    const decide = otherRun.savedOn
      ? ['Decide which run the critic saw. The page is older than the run above, so answer "other_production", even when the staging and',
        'company are the same, unless the text itself shows the critic saw the run above.']
      : ['Decide which run the critic saw. Naming the other theater is not enough: reviews of a transfer often say where the show was',
        'first seen. Answer "other_production" only if the text shows the critic saw another run (it gives that run\'s theater as where the',
        'show is playing now, its dates or its company, or calls the show new there), even when the staging and company are the same. If it',
        'reviews the run at the venue above, or says it is re-running an earlier review for that run, or nothing settles it, answer "review".'];
    return add(question, ['', facts, ...decide, 'In "why", quote the words that decided it.'].join('\n'));
  }
  // Outlets re-run their own review when a show transfers intact (Variety and THR, Oslo 2017). That is their review of
  // the transfer; without this line both came back "other_production" because the first run has its own page.
  const base = add(question, [
    '',
    'Note: if the page itself says this outlet is re-running its earlier review because the same staging has transferred',
    'to THIS production (same director and company), it is the outlet\'s review of this production: "review".',
  ].join('\n'));
  // BRO-9606: the url stages the show somewhere else, and the content check approved it anyway. Replayed Dec 29 on 33 reviews
  // judged ours and 28 judged another staging: asked with the venue note below both models caught 7 of the 28; told to
  // compare the people, 13 and 14 in two runs. One real one was lost per run (Cyrano 2026, now held by a reviewer ack).
  // Softening "different lead actors" for recasts did not save it and dropped the catch to 10, so the line stays.
  if (urlPlace) {
    const directors = (Array.isArray(show.creativeTeam) ? show.creativeTeam : []).filter((c) => c && /^(co-)?director$/i.test(String(c.role || '').trim()) && c.name).map((c) => c.name).slice(0, 2);
    return add(question, [
      '',
      ...directors.length ? [`The production at the venue above is directed by ${directors.join(' and ')}.`] : [],
      `Note: the page URL names a different place (${urlPlace}). Two cases look alike, so compare the people. Name to yourself the`,
      'director, lead actors and choreographer in the text, and what you know of the director and lead actors of the production at the venue above.',
      'If they match, the staging transferred or toured and this is "review". If the production above had a different director or different lead actors,',
      'it is another staging: "other_production", even when the text never names a venue. In "why", name the person who decided it.',
    ].join('\n'));
  }
  if (!venueMismatch) return base;
  // BRO-9400: a venue-URL row is asked about the venue the URL names. A production that played that venue before
  // transferring here (e.g. Almeida -> West End) is the SAME production: only a different staging is other_production.
  const note = [
    '',
    venueInText
      ? `Note: the content check read a different venue in the text (${venueMismatch}). If that is only another name for the venue above, or its company, building or stage, it is the same venue. If the same staging (same director and company)`
      : `Note: the page URL names a different venue (${venueMismatch}). If the same staging (same director and company)`,
    'played that venue before transferring to the venue above, a review of that earlier run is "review", not',
    '"other_production". Answer "other_production" only for a different staging of the title.',
  ].join('\n');
  return add(base, note);
}

module.exports = {
  presentsAsReview, votedHidden,
  STAMP, SETTLER, STUCK_ALERT_KEY, decideStuckAlert, SECOND_ROUND_FROM, KEEP_RECHECK_DAYS, MAX_FAILURES, ADVISORY_REASONS, VERDICTS,
  binding, liveSettlement, contentCheckDoubts, inDeclaredRun, promptContext, queuedAgainSince, failureCount, whyNotRow, queueDecision, rebuildEffectivePromotion, inScope, DEFAULT_RECENT_DAYS, FRESH_VERDICT_DAYS, freshVerdict, rowInScope, handSettledProduction, venueQuestionSettled, planRow, applyPlan, settleRecord, namesAnotherVenue, undatedOtherRun, buildPrompt, tallyVotes, parseVerdict,
};
