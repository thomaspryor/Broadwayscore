/**
 * stale-merge-check.js — BRO-3790
 *
 * createOrMergeReviewFile's merge-into-existing path (review-file-writer.js
 * _mergeIntoExisting) only fills fields that are currently blank on the
 * existing file — url is further gated by maybeUpgradeUrl's own "existing
 * content is bad" check, and criticName is never merged at all (it's only
 * used as an identity key, not a mergeable field). A caller that re-ingests
 * against a show+outlet whose file already has a non-blank (but wrong)
 * url/criticName/fullText therefore gets back `action: 'updated'` — the
 * writer DID write something (e.g. a metadata field) — while the exact
 * value the caller was trying to correct silently stays the old one. The
 * caller has no way to tell "my correction landed" from "something
 * unrelated changed" without checking.
 *
 * findStaleMergeFields is that check: it diffs the caller's INTENDED values
 * against what actually landed on disk, so a caller like
 * ingest-review-from-url.js can refuse to report success when a field it
 * explicitly asked to set didn't take.
 */

'use strict';

/**
 * @param {object} intended - fields this write attempted to establish, keyed
 *   by field name. Omit a key entirely (don't pass it as null/undefined) when
 *   the caller has no opinion on it — e.g. criticName was auto-extracted
 *   rather than explicitly supplied, so a mismatch there isn't a correction
 *   that failed to land, just a value nobody asked to change.
 * @param {object} landed - the record actually read back from disk after the
 *   write, e.g. `JSON.parse(fs.readFileSync(result.filepath, 'utf8'))`.
 * @returns {string[]} field names where the intended value did not land.
 */
function findStaleMergeFields(intended, landed) {
  const stale = [];
  for (const key of Object.keys(intended)) {
    if (intended[key] == null) continue;
    if (!landed || landed[key] !== intended[key]) stale.push(key);
  }
  return stale;
}

/**
 * Mirrors review-normalization.js's maybeUpgradeUrl `badContent` gate
 * exactly: true when the pre-existing file actually needed fixing (so
 * checking whether a field like fullText landed is meaningful), false when
 * it was already good (so a fresh re-extraction landing something slightly
 * different — site chrome, rotating ad copy — is not staleness). The
 * writer's own url-upgrade guard already treats "good content, don't touch"
 * as intentional, not a defect; findStaleMergeFields must agree, or a
 * caller re-ingesting a URL that resolves to a page with even trivially
 * different incidental text would see every already-correct file flagged
 * stale.
 *
 * @param {{data: object}|null} preExisting - findExistingReviewFile's return
 *   value, read BEFORE the write this check verifies (or null/undefined
 *   when no matching file existed — a fresh create, always "bad" in the
 *   sense that there's nothing yet to compare against).
 * @returns {boolean}
 */
function isPreExistingContentBad(preExisting) {
  const data = preExisting && preExisting.data;
  if (!data) return true;
  return !data.fullText
    || (data.contentTier != null && data.contentTier !== 'complete')
    || !!data.needsRefetch;
}

/**
 * BRO-7613: stored publishDates come in several shapes ("March 11, 2022",
 * ISO timestamps, YYYY-MM-DD). The same calendar day is not a stale value, so
 * align the landed date to the intended string when both resolve to one day.
 * Returns a shallow copy of `landed`.
 */
function alignLandedPublishDate(intended, landed) {
  if (!landed || !intended || !intended.publishDate || landed.publishDate == null) return landed;
  if (landed.publishDate === intended.publishDate) return landed;
  const { normalizeDate } = require('./date-utils');
  const a = normalizeDate(String(landed.publishDate));
  if (a && a === normalizeDate(String(intended.publishDate))) return { ...landed, publishDate: intended.publishDate };
  return landed;
}

/**
 * BRO-7613: the intended-values map ingest-manual-review.js verifies after a
 * write. Every operator-supplied identity/body field must land or the
 * break-glass tool fails loudly: url, criticName (normalized by the caller),
 * fullText (only when the pre-existing body was bad), and publishDate. The
 * writer only fills a BLANK publishDate, so before BRO-7613 an explicit
 * --publish-date onto a file already carrying a wrong date (a SERP discovery
 * date, 2026-09-02, on a 2022 review) was dropped while the script printed
 * "Updated".
 * @param {{action: string, url?: string|null, fullText?: string|null,
 *   publishDate?: string|null, criticName?: string|null, preExisting?: object|null}} p
 * @returns {object} intended map for findStaleMergeFields ({} for a new file).
 */
function buildManualIngestIntended({ action, url, fullText, publishDate, criticName, preExisting }) {
  const intended = {};
  if (action === 'new') return intended;
  if (url) intended.url = url;
  if (fullText && isPreExistingContentBad(preExisting)) intended.fullText = fullText;
  if (publishDate) intended.publishDate = publishDate;
  if (criticName) intended.criticName = criticName;
  return intended;
}

/**
 * BRO-3791: the post-write verification every bulk caller shares. Builds the
 * intended-values map for an `action: 'updated'` write (url always; fullText
 * only when the pre-existing file actually needed fixing) and diffs it against
 * what landed. Returns the stale field names ([] = the write took).
 * @param {{preExisting: object|null, url: string|null, fullText: string|null, landed: object}} p
 */
function findStaleFieldsAfterUpdate({ preExisting, url, fullText, landed }) {
  const intended = {};
  if (url) intended.url = url;
  if (fullText && isPreExistingContentBad(preExisting)) intended.fullText = fullText;
  return findStaleMergeFields(intended, landed);
}

function _words(text) {
  const { foldDiacritics } = require('./title-match');
  return foldDiacritics(String(text || '').toLowerCase()).replace(/[\u2018\u2019']/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

function _shingles(words, n) {
  const out = new Set();
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
  return out;
}

// Longest stored body still treated as a teaser (a standfirst or meta description).
const TEASER_MAX_WORDS = 60;

/**
 * BRO-4431: true when `incomingText` is a longer copy of the SAME article as
 * the file's stored body, and that stored body is not a complete one. The
 * writer's merge only fills blank fields, so a truncated body (a paywall cut,
 * a 105-word e-edition fetch) was never replaced by a later fuller fetch of
 * the same page: the Golden Boy Daily Mail submission (issue 908) failed on
 * exactly that. Same article = at least half of the stored body's 5-word
 * shingles appear in the incoming text, or the stored body's first 15 words
 * do (a stub that is one lede sentence plus sign-up boilerplate), so a
 * different page that merely shares the url never replaces it.
 * @param {object} existing  record on disk
 * @param {string} incomingText
 * @returns {boolean}
 */
function isSameArticleBodyUpgrade(existing, incomingText, opts = {}) {
  if (!existing || typeof incomingText !== 'string') return false;
  const before = typeof existing.fullText === 'string' ? existing.fullText : '';
  if (!before) return false; // blank bodies already fill through the merge
  if (existing.manualContentTier || existing._locked === true) return false;
  // A split parent holds one section of the article; a re-ingest bringing
  // the whole article back lets the fan-out re-plan (re-trim, or undo a
  // wrong split). The lede test below applies to it, or at the same url the shingle test.
  // opts.multiShowWhole (BRO-6744): the caller found the incoming text is a
  // multi-show article the fan-out can split, so a good stored body that is
  // one show's half of it (a Vulture double cut off before the second
  // review) is treated like a split parent.
  // A whole-article take of a good stored body must pass BOTH tests below:
  // the stored opening AND most of the stored body appear in the incoming
  // text, so a later roundup that quotes the lede never replaces it.
  const multiShowWhole = existing.multiShowSplitParent !== true && opts.multiShowWhole === true;
  const splitParent = existing.multiShowSplitParent === true;
  if (!splitParent && !multiShowWhole && !isPreExistingContentBad({ data: existing })) return false;
  const next = incomingText.trim();
  if (next.length < before.length + 200 || next.length < before.length * 1.25) return false;
  const oldWords = _words(before);
  const newWords = _words(next);
  // BRO-7131: a teaser-sized stored body (a fetcher that got only the page
  // shell keeps the meta description / standfirst, which sits outside the
  // article body, so neither the lede nor the shingle test below can ever
  // find it) is replaced by a fetch of the SAME url. Without this, one
  // shell fetch blocked every later full-text recovery of that review
  // (Bachtrack Medea: a 35-word standfirst refused the full article).
  // The caller must have proved the url is the same article (opts.sameUrl);
  // the writer's tier check still requires the incoming body to classify
  // better than the stored one.
  if (opts.sameUrl === true && !splitParent && !multiShowWhole
      && oldWords.length <= TEASER_MAX_WORDS && newWords.length >= oldWords.length * 4) return true;
  // The stored stub's opening (a lede captured before a paywall/sign-up
  // wall) found in the incoming text is the same article.
  if (oldWords.length >= 15) {
    const lede = oldWords.slice(0, 15).join(' ');
    const ledeFound = (' ' + newWords.join(' ') + ' ').includes(' ' + lede + ' ');
    if (ledeFound && !multiShowWhole) return true;
    if (!ledeFound && multiShowWhole) return false;
  } else if (multiShowWhole) return false;
  // BRO-10427: a split half stored with a photo gallery's captions glued on top never has its
  // opening in a clean fetch, so the same url may prove itself by the stored section's own words.
  if (splitParent && opts.sameUrl !== true) return false;
  const oldShingles = _shingles(oldWords, 5);
  if (oldShingles.size < 8) return false;
  const newShingles = _shingles(newWords, 5);
  let shared = 0;
  for (const s of oldShingles) if (newShingles.has(s)) shared++;
  return shared / oldShingles.size >= (multiShowWhole ? 0.8 : 0.5);
}

// BRO-10322: how much of a rejected body must reappear in the fresh fetch, and
// how much longer (in words) the fetch must be.
const REJECTED_BODY_MIN_KEPT = 0.5;
const REJECTED_BODY_MIN_GROWTH = 1.1;
const REJECTED_BODY_MIN_CHARS = 1000;

/**
 * BRO-10322: true when the scoring models rejected the stored body as
 * garbage_text and `incomingText` is a fuller, clean copy of the same article.
 * isPreExistingContentBad calls such a file good, because contentTier only
 * measures length and shape: page one of a two-page Times review padded with
 * subscription prompts is `complete`. So the clean whole article fetched for a
 * reader's submission was dropped and the rejection kept the review off the site.
 * The caller must have proved both texts come from the same url. At least half
 * of the stored 5-word shingles must reappear and the text must grow by a tenth.
 * Growth makes it one-way: a refetch of the same junk, a cut copy with a new
 * promo tail, or two copies alternating can never void the verdict in a loop.
 * A verdict any person has touched is never overruled.
 * @param {object} existing  record on disk
 * @param {string} incomingText
 * @returns {boolean}
 */
function isRejectedBodyUpgrade(existing, incomingText) {
  if (!existing || existing.rejectionReason !== 'garbage_text') return false;
  if (existing._locked === true || existing.manualContentTier || existing.multiShowSplitParent === true) return false;
  if (!require('./stale-automated-text-verdict').isAutomatedRejecter(existing.rejectedBy)) return false;
  if (require('./contradicted-flag-basis').hasHumanAssertedFlag(existing)) return false;
  const next = typeof incomingText === 'string' ? incomingText.trim() : '';
  if (next.length < REJECTED_BODY_MIN_CHARS) return false;
  const oldWords = _words(existing.fullText);
  const newWords = _words(next);
  if (newWords.length < oldWords.length * REJECTED_BODY_MIN_GROWTH) return false;
  const oldShingles = _shingles(oldWords, 5);
  const newShingles = _shingles(newWords, 5);
  if (oldShingles.size < 8) return false;
  let shared = 0;
  for (const s of oldShingles) if (newShingles.has(s)) shared++;
  if (shared / oldShingles.size < REJECTED_BODY_MIN_KEPT) return false;
  return !require('./junk-body').junkBodyReason(next)
    && !require('./content-quality').isGarbageContent(next).isGarbage;
}

// BRO-10439: how much of a good body must reappear, and how many times longer the fetch must be, before it is taken.
const FULLER_COPY_MIN_KEPT = 0.85;
const FULLER_COPY_MIN_GROWTH = 1.15;
const FULLER_COPY_MIN_NEW_PROSE = 0.6; // of the added text, in full sentences: teaser headlines and site links are not

/**
 * BRO-10439: true when a stored body that classifies `complete` is really a cut copy of the article just fetched. The old
 * reader stopped at a teaser card or photo in the middle of a page, and what it kept ended on a full stop, so it reads as
 * complete: the San Francisco Chronicle on Mean Girls and The Cook, and the Berkshire Eagle on Summer, 1976, were scored
 * without their verdicts. The caller must have proved both texts come from the same url and that the new one classifies
 * complete, and must queue a rescore. Growth makes it one-way. A file a person has ruled on is left alone.
 * @param {object} existing  record on disk
 * @param {string} incomingText
 * @returns {boolean}
 */
function isFullerCopyOfCompleteBody(existing, incomingText) {
  if (!existing || existing.contentTier !== 'complete' || existing.needsRefetch) return false;
  if (existing.rejectionReason || existing.rejectedAt || existing.rejectedBy) return false;
  if (existing._locked === true || existing.manualContentTier || existing.duplicateOf) return false;
  // One show's part of a shared article is meant to be shorter than the page.
  if (Object.keys(existing).some((k) => /^multiShow/.test(k) && existing[k])) return false;
  if (require('./contradicted-flag-basis').hasHumanAssertedFlag(existing)) return false;
  const next = typeof incomingText === 'string' ? incomingText.trim() : '';
  if (next.length < REJECTED_BODY_MIN_CHARS) return false;
  const oldWords = _words(existing.fullText);
  const newWords = _words(next);
  if (newWords.length < oldWords.length * FULLER_COPY_MIN_GROWTH) return false;
  const oldShingles = _shingles(oldWords, 5);
  const newShingles = _shingles(newWords, 5);
  if (oldShingles.size < 8) return false;
  let shared = 0;
  for (const s of oldShingles) if (newShingles.has(s)) shared++;
  if (shared / oldShingles.size < FULLER_COPY_MIN_KEPT) return false;
  let added = 0;
  let prose = 0;
  for (const unit of next.split(/(?<=[.!?]["'”’)]*)\s+|\n+/)) {
    const own = [..._shingles(_words(unit), 5)];
    if (own.length && own.filter((s) => oldShingles.has(s)).length * 2 >= own.length) continue;
    added += unit.length;
    if (/[.!?]["'”’)]*$/.test(unit.trim()) && unit.length <= 500) prose += unit.length;
  }
  if (!added || prose / added < FULLER_COPY_MIN_NEW_PROSE) return false;
  return !require('./junk-body').junkBodyReason(next)
    && !require('./content-quality').isGarbageContent(next).isGarbage;
}

// BRO-10453: longest body still treated as a page shell, and how many times longer the article must be.
const REJECTED_SHELL_MAX_WORDS = 200;
const REJECTED_SHELL_MIN_GROWTH = 4;

/**
 * BRO-10453: true when the scoring models rejected a short stored body as not_a_review and `incomingText` is a clean body
 * at least four times longer. Captions, a byline and a copyright footer run past TEASER_MAX_WORDS, so a page whose article
 * the extractor could not see was kept over every later full fetch (reader submission #1023: 121 words). Such a body holds
 * no review to lose. The caller must have proved both texts come from the same url and that the new one classifies
 * complete; the scorer then judges the new body afresh. One-way: the replacement is itself too long to be a shell.
 * @param {object} existing  record on disk
 * @param {string} incomingText
 * @returns {boolean}
 */
function isRejectedShellUpgrade(existing, incomingText) {
  if (!existing || existing.rejectionReason !== 'not_a_review') return false;
  if (existing._locked === true || existing.manualContentTier || existing.multiShowSplitParent === true) return false;
  if (existing.isNotReview === true || existing.isNonReview === true) return false;
  if (!require('./stale-automated-text-verdict').isAutomatedRejecter(existing.rejectedBy)) return false;
  if (require('./contradicted-flag-basis').hasHumanAssertedFlag(existing)) return false;
  const next = typeof incomingText === 'string' ? incomingText.trim() : '';
  if (next.length < REJECTED_BODY_MIN_CHARS) return false;
  const oldWords = _words(existing.fullText).length;
  const newWords = _words(next).length;
  if (!oldWords || oldWords > REJECTED_SHELL_MAX_WORDS) return false;
  if (newWords <= REJECTED_SHELL_MAX_WORDS || newWords < oldWords * REJECTED_SHELL_MIN_GROWTH) return false;
  return !require('./junk-body').junkBodyReason(next)
    && !require('./content-quality').isGarbageContent(next).isGarbage;
}

module.exports = { isFullerCopyOfCompleteBody, isRejectedBodyUpgrade, isRejectedShellUpgrade, findStaleMergeFields, findStaleFieldsAfterUpdate, buildManualIngestIntended, alignLandedPublishDate, isPreExistingContentBad, isSameArticleBodyUpgrade, TEASER_MAX_WORDS, REJECTED_SHELL_MAX_WORDS };
