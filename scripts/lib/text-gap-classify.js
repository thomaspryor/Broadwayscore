/**
 * text-gap-classify.js — one pure function that says WHY a review-text file is
 * not complete, in classes the nightly recovery work can act on (zero-gap plan
 * section 1). Built on classifyIncompleteReason (the same decision rebuild
 * writes to incompleteReason), never beside it, so the metric and the pipeline
 * cannot disagree about a failed fetch.
 *
 * Pure: no file or network access. The caller supplies the failed-fetches
 * entry, the outlet registry entry and the show's dates.
 *
 * Order (first match wins):
 *   EXCLUDED, COMPLETE, TERMINAL, FALSE_TRUNCATION_SUSPECT, then the fetch
 *   evidence in the order classifyIncompleteReason applies it (NO_URL, URL_DEAD,
 *   URL_WRONG_PAGE, PAYWALL_PAGE/GARBAGE_PAGE, DEFERRED, BLOCKED), then the text
 *   itself (SHORT_UNVERIFIED, PAYWALL_TRUNCATED, TRUNCATED_OTHER), then
 *   NEVER_FETCHED (URL, no body: includes the excerpt/stub tiers), and UNCLASSIFIED for anything that falls through.
 *
 * Deviations from the plan's table, on purpose:
 *   - soft_404 is DEFERRED, not URL_DEAD: failed-fetch-policy.js lists it in
 *     NON_EVIDENCE_REASONS (the page answered 200; it says nothing about the URL).
 *   - FALSE_TRUNCATION_SUSPECT has no word minimum. The tier classifier upgrades
 *     these at any length; the "Short text" tier reason is what excludes real
 *     capsules, and that is checked directly.
 *   - isNonReview files are EXCLUDED (the plan's section 1 says so) although the
 *     section 0 baseline of 8,365 counted them as open; the metric reports that
 *     count separately (nonReviewIncomplete) so the two definitions reconcile.
 *   - ENGINE_BUG needs the engine ledger (Phase 2) and is not produced here.
 */

'use strict';

const { classifyIncompleteReason } = require('./incomplete-reason');
const { effectiveFailureReason, isNonEvidenceFailure } = require('./failed-fetch-policy');
const { hasExcerpt } = require('./excerpt-fields');
const { stripKnownTrailers, TRAILER_ONLY_SIGNALS, PAYWALL_PROMPT_TAIL_RE } = require('./trailer-signatures');

const GAP_CLASSES = Object.freeze([
  'EXCLUDED',
  'COMPLETE',
  'TERMINAL',
  'FALSE_TRUNCATION_SUSPECT',
  'SHORT_UNVERIFIED',
  'PAYWALL_TRUNCATED',
  'TRUNCATED_OTHER',
  'NO_URL',
  'URL_DEAD',
  'URL_WRONG_PAGE',
  'PAYWALL_PAGE',
  'GARBAGE_PAGE',
  'BLOCKED',
  'DEFERRED',
  'NEVER_FETCHED',
  'UNCLASSIFIED',
]);

// Classes that are not gaps.
const CLOSED_CLASSES = Object.freeze(['EXCLUDED', 'COMPLETE', 'TERMINAL']);

const RECENT_WINDOW_DAYS = 730;
const DAY_MS = 86400000;

const BLOCKED_FETCH_REASONS = new Set(['all_tiers_failed', 'fetch_error', 'all_tiers_timeout']);

function ms(value) {
  const t = Date.parse(value || '');
  return Number.isFinite(t) ? t : null;
}

/**
 * Recency of a show: 'recent' when it opened (else started previews) within the
 * last 730 days or later. A show with neither date counts as recent: an unknown
 * date must not hide a gap from the recent view. `dateKnown` tells the caller
 * how many such shows there are.
 * @param {{openingDate?:string, previewsStartDate?:string}|null|undefined} show
 * @param {number} nowMs
 * @returns {{recency:'recent'|'historic', dateKnown:boolean}}
 */
function recencyOf(show, nowMs) {
  const t = ms(show && show.openingDate) ?? ms(show && show.previewsStartDate);
  if (t == null) return { recency: 'recent', dateKnown: false };
  return { recency: t >= nowMs - RECENT_WINDOW_DAYS * DAY_MS ? 'recent' : 'historic', dateKnown: true };
}

function endsLikeASentence(s) {
  return /[.!?"'")\]]$/.test(s) || /[.!?][”’]$/.test(s);
}

/**
 * Stored tier is truncated, yet the only thing wrong is a known page trailer
 * (or a curly closing quote): the classifier will upgrade it at the next
 * rebuild. A classifier bug, not a missing article.
 */
function isFalseTruncationSuspect(review) {
  if (review.contentTier !== 'truncated') return false;
  const text = String(review.fullText || '').trim();
  if (!text) return false;
  if (/^Short text/i.test(review.contentTierReason || '')) return false;
  const signals = Array.isArray(review.truncationSignals) ? review.truncationSignals : [];
  if (signals.some((s) => !TRAILER_ONLY_SIGNALS.has(s))) return false;
  const stripped = stripKnownTrailers(text, review.outletId).trim();
  const trailerRemoved = stripped !== text;
  const curlyEnd = /[.!?][”’]$/.test(text);
  return (trailerRemoved || curlyEnd) && endsLikeASentence(stripped);
}

// BRO-9446 R7 audit (2026-12-16): 6 of 6 sampled SHORT_UNVERIFIED rows were whole short reviews (EW
// capsules, Time Out, The Stage, FT, blogs) that end with the outlet's closing line: run dates, running time,
// a star rating or a ticket line. Text that short, ending that way, is a finished review, not a cut one.
const SHORT_COMPLETE_MIN_WORDS = 150;
const SHORT_COMPLETE_TAIL_CHARS = 250;
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?'; // whole names only: not 'mark', 'novel' (ship-check)
const SHORT_COMPLETE_END_MARKERS = Object.freeze([
  ['run_dates', new RegExp(`\\b(?:until|to|through|thru|runs? (?:through|until)|booking until|playing until|closes)\\s+(?:\\w+day,?\\s+)?${MONTH}\\s+\\d{1,2}\\b`, 'i')],
  ['run_dates', new RegExp(`\\b${MONTH}\\s+\\d{1,2}\\s*(?:[-–—]|to|through)\\s*(?:${MONTH}\\s+)?\\d{1,2}\\b`, 'i')],
  // a listing line ("Running time: 2hrs", "Run time 90 minutes"), not prose about the running time
  ['running_time', /\brun(?:ning)?\s*time\s*(?::|\s(?:is\s+)?(?:approx\w*\.?\s+)?\d)/i],
  ['stars', /\b(?:one|two|three|four|five|[1-5](?:\.5)?)(?:\s+and\s+a\s+half)?\s+out\s+of\s+(?:five|5)\s+stars?\b|★|⭐|(?:^|\s)\*{2,5}(?:1\/2|½)?(?=\s|$)/i],
  ['tickets', /\btickets?\b[^.]{0,80}(?:\.com|\.org|\.co\.uk|box office|click here|\d{3}[-.]\d{3}[-.]\d{4})/i],
]);
// The text must also END cleanly: a sentence end, or the listing's own last token (url, phone, date, number).
const CLEAN_LISTING_END = /(?:[a-z0-9-]+\.(?:com|org|net|co\.uk|org\.uk|uk)\/?\S*|\d[\d\s-]{5,}\d|\d{1,4}|\))\s*[.)]?$/i;

// BRO-9489: a WordPress taxonomy line after the review ("Filed Under: Theatre Reviews Tagged With:", "Tags: Angela
// Allyn Porchlight ..."): never review prose, so the clean-end test reads the text before it. Short and sentence-free.
const TAXONOMY_TAIL = /\s(?:Filed Under|Posted In|Categories|Tagged(?: With)?|Tags)\s*:[^.!?]{0,250}$/i;

/** Signals the stored tier reason names ("Truncation detected: a, b"), beside the truncationSignals array. */
function reasonSignals(review) {
  const m = /^Truncation detected:\s*(.+)$/i.exec(review.contentTierReason || '');
  return m ? m[1].split(/\s*,\s*/).filter(Boolean) : [];
}

/**
 * A truncated review (any tier reason) whose last lines carry the outlet's end-of-review line and that ends
 * cleanly (not mid-sentence). The one end-marker test: shortCompleteMarker and the BRO-9489 branches
 * (TRUNCATED_OTHER, GARBAGE_PAGE garbage_content, URL_WRONG_PAGE + show named) all call it. Pure.
 * @returns {string|null} the marker name, or null
 */
function endMarkerComplete(review) {
  if (!review || review.contentTier !== 'truncated') return null;
  // any truncation signal beyond a page trailer (paywall prompt, mid-article cut) means it really is cut (ship-check)
  const signals = [...(Array.isArray(review.truncationSignals) ? review.truncationSignals : []), ...reasonSignals(review)];
  if (signals.some((x) => !TRAILER_ONLY_SIGNALS.has(x))) return null;
  const raw = String(review.fullText || '').replace(/\s+/g, ' ').trim();
  const text = raw.replace(TAXONOMY_TAIL, '').trim();
  // taxonomy words do not count toward the review's length (ship-check)
  if (text.split(' ').filter(Boolean).length < SHORT_COMPLETE_MIN_WORDS) return null;
  // a "Read more" / "continue reading" prompt at the end is a cut preview, whatever the signals say; checked before
  // and after the taxonomy strip so "Read more. Filed Under: Reviews" cannot hide it (ship-check)
  if (PAYWALL_PROMPT_TAIL_RE.test(raw.slice(-600)) || PAYWALL_PROMPT_TAIL_RE.test(text.slice(-600))) return null;
  // the run-info line is itself a known trailer, so the marker is read on the raw tail; the clean end on either
  const stripped = stripKnownTrailers(text, review.outletId).trim();
  if (!endsLikeASentence(text) && !CLEAN_LISTING_END.test(text) && !(stripped !== text && endsLikeASentence(stripped))) return null;
  const tail = text.slice(-SHORT_COMPLETE_TAIL_CHARS);
  for (const [name, re] of SHORT_COMPLETE_END_MARKERS) if (re.test(tail)) return name;
  return null;
}

/** A "Short text" truncated review that passes endMarkerComplete (BRO-9446 R7). Pure. */
function shortCompleteMarker(review) {
  if (!review || !/^Short text/i.test(review.contentTierReason || '')) return null;
  return endMarkerComplete(review);
}

/**
 * BRO-9489: a URL_WRONG_PAGE or GARBAGE_PAGE row is parked as probably complete only when the text is ABOUT its own
 * show: a genuinely wrong page can end with a run listing too (the other show's). One passing mention is not enough
 * (another show's review that compares it once): the title must be in the opening (headline, first lines) or in
 * both halves of the body. Uses the one identity predicate (textMentionsShowTitle: full, short and numeric titles).
 * Pure; no show title = no.
 */
const OWN_SHOW_HEAD_CHARS = 400;
function namesOwnShow(review, show) {
  const title = show && show.title;
  if (!title) return false;
  const { textMentionsShowTitle } = require('./show-title-variants');
  const text = String(review.fullText || '').replace(/\s+/g, ' ').trim();
  if (textMentionsShowTitle(text.slice(0, OWN_SHOW_HEAD_CHARS), title, { shortMinHits: 1 })) return true;
  const mid = Math.floor(text.length / 2);
  return !!(textMentionsShowTitle(text.slice(0, mid), title, { shortMinHits: 1 }) && textMentionsShowTitle(text.slice(mid), title, { shortMinHits: 1 }));
}

/** A stored HTTP status that says the url's article is gone. */
function isDeadHttpStatus(status) {
  return status === 404 || status === 410;
}

function noUrlSubclass(review, outletInfo) {
  if (outletInfo && outletInfo.accessModel === 'defunct') return 'PRINT_OR_DEFUNCT';
  return hasExcerpt(review) ? 'AGG_REF' : 'BARE';
}

// One validity predicate (gap-terminal.validateTerminal): a stale, unapproved,
// url-changed or recent-show record is not terminal.
function hasTerminalRecord(review, recency = null, closureEligible = null) {
  return require('./gap-terminal').validateTerminal(review, { recency, closureEligible }).valid;
}

/**
 * BRO-9329: the canonical exclusion rules a recovered text can lift, so the row
 * stays an open gap. Every other explainExclusion rule closes the row (EXCLUDED,
 * subclass = the rule name). Decided per rule; a new rule in review-guards is
 * EXCLUDED by default (text-gap-classify.test.mjs parity test).
 *   kind 'text': always text-dependent
 *   kind 'rejection': only when the rejection is about the fetched body
 *     (clear-failure-flags.isTextFetchRejectionReason: a good refetch clears it)
 *   lift(review): a copy with this rule's trigger removed, as a recovered text
 *     would leave it. explainExclusion returns the FIRST rule only, so a
 *     text-dependent rule early in the chain (unverifiableWebSearchRow is an
 *     early gate) would hide a later semantic one (not_a_review, duplicateOf).
 *     canonicalTextGapExclusion lifts it and asks again. A rule with no lift sits
 *     at the tail of the chain, where only text rules follow it.
 */
const TEXT_DEPENDENT_EXCLUSIONS = Object.freeze({
  // legacy web-search row: a real page's text makes it checkable (BRO-5081)
  unverifiableWebSearchRow: { kind: 'text', lift: (r) => ({ ...r, source: 'gap-recovery', sources: undefined }) },
  // a body corroborates (or replaces) the relayed star
  bodylessAggregatorScoreUncorroborated: { kind: 'text', lift: (r) => ({ ...r, scoreProvenance: 'page-parsed' }) },
  // invented url: URL_FIND looks for the real link (BRO-7171)
  fabricatedEntry: { kind: 'text', lift: (r) => ({ ...r, fabricatedEntry: false }) },
  // discovery placeholder awaiting its real page
  scoreStatusToBeCalculated: { kind: 'text', lift: (r) => ({ ...r, scoreStatus: null }) },
  rejectionReason: { kind: 'rejection', lift: liftRejection },
  rejectedByMultipleModels: { kind: 'rejection', lift: liftRejection },
  rejectedAt: { kind: 'rejection', lift: liftRejection },
  registrationWallStub: { kind: 'text' }, // stored body is a sign-up wall
  errorPage: { kind: 'text' }, // stored body is an error page
  wrongContentNoUsableSignal: { kind: 'text' }, // nothing usable stored after a wrong-content clear
  contentTierInvalid: { kind: 'text' }, // stored body is garbage; a real fetch re-tiers it
  fullTextWrongAuthorNoExcerpt: { kind: 'text' }, // stored body is another critic's piece
  noTextOrScoreSignal: { kind: 'text' }, // nothing stored yet: the text is the missing piece
});

function liftRejection(r) {
  return { ...r, rejectionReason: null, rejectedAt: null, rejectedBy: null };
}

/** The rebuild's exclusion rule for this file, or null when it would publish it. */
function canonicalExclusion(review, ctx = {}) {
  return require('./review-guards').explainExclusion(review, ctx.show || null, ctx.filePath || undefined);
}

function keepsOpenForText(rule, review) {
  const entry = TEXT_DEPENDENT_EXCLUSIONS[rule];
  if (!entry) return false;
  if (entry.kind === 'rejection') {
    // BRO-9536: a not_a_review verdict on a never-fetched excerpt judged the fragment; the article's text decides it.
    return require('./clear-failure-flags').isTextFetchRejectionReason(review.rejectionReason) || require('./error-page-verdict').isVoidableVerdictOnly(review); // routing must agree with what accept can clear (no wrongFullText etc. blocking)
  }
  return entry.kind === 'text';
}

/**
 * @returns {{rule:string|null, closes:boolean}} rule: the first canonical rule
 *   (null = the rebuild would publish it). closes: some rule a recovered text
 *   cannot lift applies, and rule is that rule.
 */
function canonicalTextGapExclusion(review, ctx = {}) {
  const first = canonicalExclusion(review, ctx);
  let rule = first;
  let cur = review;
  for (let i = 0; rule && i < 8; i++) {
    if (!keepsOpenForText(rule, cur)) return { rule, closes: true };
    const lift = TEXT_DEPENDENT_EXCLUSIONS[rule].lift;
    if (!lift) break;
    cur = lift(cur);
    const next = canonicalExclusion(cur, ctx);
    if (next === rule) break; // the lift did not clear it (defensive: never loop)
    rule = next;
  }
  return { rule: first, closes: false };
}

/**
 * @param {object} review parsed review-text file
 * @param {object|null} [ffEntry] failed-fetches.json row for this file
 * @param {object} [ctx]
 * @param {object|null} [ctx.outletInfo] outlet-registry entry (accessModel)
 * @param {object|null} [ctx.show] shows.json record (dates)
 * @param {number} [ctx.nowMs] defaults to Date.now()
 * @param {string} [ctx.filePath] the file's path (explainExclusion reads duplicateOf/syndication siblings)
 * @returns {{gapClass:string, subclass:string|null, open:boolean, recency:'recent'|'historic', dateKnown:boolean, incompleteReason:string|null, tier:string|null}}
 */
function classifyTextGap(review, ffEntry = null, ctx = {}) {
  if (!review || typeof review !== 'object') throw new TypeError('classifyTextGap: review object required');
  const nowMs = ctx.nowMs ?? Date.now();
  const { recency, dateKnown } = recencyOf(ctx.show, nowMs);
  // BRO-9446: closure eligibility (run over and settled), apart from recency (age).
  const { phase: runPhase, closureEligible } = require('./show-run-phase').showRunPhase(ctx.show, nowMs);
  let exclusionRule = null;
  const done = (gapClass, subclass = null, incompleteReason = null) => ({
    gapClass, subclass, open: !CLOSED_CLASSES.includes(gapClass), recency, dateKnown, runPhase, closureEligible, incompleteReason,
    tier: review.contentTier || null, exclusionRule,
  });

  // A file whose only exclusions were judged on the saved error page it holds
  // (Gemini "news", LLM "page not found", the BRO-4383 guard reading a 404
  // page) is a dead url: archive + url finding, verdicts voided on accept.
  if (require('./error-page-verdict').isErrorPageVerdictOnly(review) && review.url) {
    if (hasTerminalRecord(review, dateKnown ? recency : null, closureEligible)) return done('TERMINAL', review.textUnrecoverable.reason);
    return done('URL_DEAD', 'saved_error_page', classifyIncompleteReason(review, ffEntry)?.incompleteReason || null);
  }
  // Not a gap: the rebuild never publishes it. One predicate (review-guards
  // explainExclusion, the rebuild's own rule chain), never a hand-kept list
  // (BRO-9329: the old inline list of six flags left ~1,200 reviews the site
  // never shows open, retried nightly and put to the owner). A rule a recovered
  // text can lift stays open: TEXT_DEPENDENT_EXCLUSIONS.
  const canon = canonicalTextGapExclusion(review, ctx);
  exclusionRule = canon.rule;
  if (canon.closes) return done('EXCLUDED', exclusionRule);
  // A row the deleted LLM 'web-search' step invented (url 404, no text, its
  // own excerpt). A human found no such review exists, or the flagged row
  // already holds full text (bulk-stamped WE rows, BRO-5858): nothing to find.
  const fabricated = review.fabricatedEntry === true;
  if (fabricated && (require('./legacy-web-search').isUserVerifiedFabrication(review) || review.contentTier === 'complete')) {
    return done('EXCLUDED', 'fabricated');
  }
  // Complete is closed, but a leftover failed-fetches row is surfaced (metric.completeWithFailedFetchRow).
  if (review.contentTier === 'complete') return done('COMPLETE', ffEntry ? 'with_failed_fetch_row' : null);
  if (hasTerminalRecord(review, dateKnown ? recency : null, closureEligible)) return done('TERMINAL', review.textUnrecoverable.reason);
  // The other invented rows name a plausible review (critic + outlet) at a url
  // that never served it: the real link is unknown, so they are NO_URL and go
  // to URL_FIND only (no browser or archive fetch of the invented url). An
  // accepted find clears the flag (gap-acceptance).
  if (fabricated) return done('NO_URL', 'INVENTED_URL', 'fabricated');

  if (isFalseTruncationSuspect(review)) return done('FALSE_TRUNCATION_SUSPECT');

  const r = classifyIncompleteReason(review, ffEntry);
  const reason = r ? r.incompleteReason : null;
  const ffReason = ffEntry ? effectiveFailureReason(ffEntry) : '';

  if (reason === 'url_dead') return done('URL_DEAD', ffReason, reason);
  // The outlet answered 404/410 for THIS url (rediscover-review-urls Phase 2
  // HEAD check, or the gap engine's logged-in browser / free refetch). The
  // field is url-bound: url-change-invariant clears it when the url moves.
  // Without this the engine kept re-fetching dead urls through the
  // subscriber browser (Stage 4: 31 WaPo, 16 WSJ, 12 New Yorker, 5 NYT) and
  // never planned ARCHIVE / url rediscovery for them.
  if (review.url && isDeadHttpStatus(review.httpStatus)) return done('URL_DEAD', `http_${review.httpStatus}`, reason);
  // The stored "text" is the site's not-found page (USA Today "Page Not Found
  // (404)", Newsday "The page you requested is not available"): the url is
  // dead, so archive + url finding, not another fetch of the same page.
  if (review.url && require('./soft-404-body').isSoft404Body(review.fullText)) return done('URL_DEAD', 'saved_error_page', reason);
  // BRO-9489: the BRO-9446 audit found whole reviews in these three classes (a run listing, star rating or
  // ticket line ends them): the end-marker test parks them as probably complete; URL_WRONG_PAGE and GARBAGE_PAGE
  // only when the text is also about its own show (namesOwnShow).
  if (reason === 'url_content_mismatch') {
    const marker = endMarkerComplete(review);
    if (marker && namesOwnShow(review, ctx.show)) return done('FALSE_TRUNCATION_SUSPECT', `end_marker:${marker}`, reason);
    return done('URL_WRONG_PAGE', null, reason);
  }
  if (ffReason === 'garbage_content') {
    if (reason === 'paywall') return done('PAYWALL_PAGE', null, reason);
    const marker = endMarkerComplete(review);
    if (marker && namesOwnShow(review, ctx.show)) return done('FALSE_TRUNCATION_SUSPECT', `end_marker:${marker}`, reason);
    return done('GARBAGE_PAGE', 'garbage_content', reason);
  }
  if (reason === 'no_url' || !review.url) return done('NO_URL', noUrlSubclass(review, ctx.outletInfo), reason);
  // Our own spend or code decision, not evidence about the URL.
  if (reason === 'route_capped' || reason === 'code_error' || isNonEvidenceFailure(ffReason)) {
    return done('DEFERRED', ffReason || reason, reason);
  }
  if (BLOCKED_FETCH_REASONS.has(ffReason)) return done('BLOCKED', ffReason, reason);

  // Text exists: judge it.
  const tier = review.contentTier;
  if (tier === 'invalid') return done('GARBAGE_PAGE', 'invalid_tier', reason);
  if (tier === 'truncated' || tier === 'excerpt' || tier === 'stub') {
    if (tier === 'truncated' && /^Short text/i.test(review.contentTierReason || '')) {
      // BRO-9446 R7: a short review that ends with its outlet's closing line is whole: parked as probably complete.
      const marker = shortCompleteMarker(review);
      if (marker) return done('FALSE_TRUNCATION_SUSPECT', `short_end_marker:${marker}`, reason);
      return done('SHORT_UNVERIFIED', null, reason);
    }
    if (reason === 'paywall' || reason === 'bot_blocked') return done('PAYWALL_TRUNCATED', reason, reason);
    // An excerpt/stub tier holds no fetched body (every such file in the corpus
    // has an empty fullText): the URL has a page nobody has read yet.
    if (tier !== 'truncated') return done('NEVER_FETCHED', reason === 'not_attempted' ? 'never_scraped' : 'no_text_after_fetch', reason);
    const marker = endMarkerComplete(review);
    if (marker) return done('FALSE_TRUNCATION_SUSPECT', `end_marker:${marker}`, reason);
    return done('TRUNCATED_OTHER', tier, reason);
  }

  if (reason === 'not_attempted') return done('NEVER_FETCHED', 'never_scraped', reason);
  return done('UNCLASSIFIED', null, reason);
}

module.exports = {
  shortCompleteMarker,
  endMarkerComplete,
  classifyTextGap,
  canonicalExclusion,
  canonicalTextGapExclusion,
  keepsOpenForText,
  TEXT_DEPENDENT_EXCLUSIONS,
  recencyOf,
  isFalseTruncationSuspect,
  GAP_CLASSES,
  CLOSED_CLASSES,
  RECENT_WINDOW_DAYS,
};
