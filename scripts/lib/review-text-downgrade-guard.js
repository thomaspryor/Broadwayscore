'use strict';
/**
 * review-text-downgrade-guard.js (BRO-8646): refuse to replace a stored review
 * body with a shorter text that drops real review prose, at the write
 * chokepoints (safeWriteReview and persistReviewSnapshot both call
 * applyTextDowngradeGuard).
 *
 * The 90-day scan of the review-texts history (2026-12-01) found 1,088 commits
 * where a 1500+ char fullText fell below half its length. Most were deliberate
 * (multi-show trims, joint-split parents, approved fixes) or a cleaner
 * extraction that dropped page chrome (share bars, consent banners, newsletter
 * boxes, a doubled body). The real losses were re-fetches that kept only the
 * lede: Vulture/Holdren (15037 -> 2005), Telegraph (3152 -> 1387), NYT
 * (6531 -> 2518), and a scorer that saved its multi-show trim over Theatre
 * Record pages before BRO-5294. Length alone cannot tell those apart, so the
 * rule is: a same-url write may not remove review PROSE (sentences of running
 * text that are not site boilerplate) the new text does not also contain.
 *
 * Gap-recovered texts keep the stricter recoveredTextDowngrade rule
 * (gap-reopen-cause.js, BRO-8632): any shrink below 90% is refused.
 *
 * Allowed without question: a different url (url-change-invariant owns that),
 * a stored text already judged wrong (needsRefetch, wrongArticle,
 * contentVerification invalid, invalid tier), a write that newly records a
 * deliberate trim marker (deliberateTrimMarker), and a write that names its
 * reason in the transient `_allowTextShrink` field (forced refetch, approved
 * fix). That reason is stamped as `fullTextShrunk` so a later scan can tell a
 * named shrink from a silent one.
 * All functions are pure.
 */
const { judgedWrongPage, recoveredTextDowngrade, isRecoveredText, deliberateTrimMarker } = require('./recovered-text-rules');

// Below this the stored body is too short for the shrink to be a lost review.
const MIN_PROTECTED_CHARS = 1000;
// Shrinks smaller than this are routine re-extraction noise.
const MAX_FREE_SHRINK_RATIO = 0.75;
// Removed prose below this many characters is a caption, a bio, a pull quote.
const MIN_LOST_PROSE_CHARS = 400;
const MIN_LOST_PROSE_SHARE = 0.25; // of the prose the old body had
const MIN_SENTENCE_WORDS = 8;

// Site chrome that reads like a sentence: consent notices, paywall and
// newsletter prompts, share bars, affiliate disclosures, author boxes.
const BOILERPLATE_RE = /\b(cookies?|consent|privacy|partners|advertis\w*|subscri\w+|newsletter|sign up|log ?in|register|membership|bookmark|terms of (use|service)|rights reserved|javascript|browser|personal data|your device|commission|affiliate|opens in new window|share (this|on)|click here|get tickets|book now|manage preferences|sale|email alerts?|follow us|whatsapp|unsubscribe|caret|icon|where to sit|box office|performance schedule|reader reviews?|write a review|you might also like|related (articles|stories)|view all|trailer|read more|all rights)\b/i;
// Listing rows (venue (8/05-8/29) ...) and Title-Case runs are page furniture.
const LISTING_RE = /\(\d{1,2}\/\d{1,2}\s*-\s*\d{1,2}\/\d{1,2}\)/;
const MAX_CAPITALISED_SHARE = 0.45;

const TEXT_FIELDS = ['contentVerification', 'archivePath', 'fullText', 'contentTier', 'contentTierReason', 'textQuality', 'textStatus', 'textWordCount', 'wordCount', 'isFullReview', 'fetchMethod', 'sourceMethod', 'textFetchedAt', 'incompleteReason', 'incompleteDetail', 'truncationSignals'];

function len(t) { return typeof t === 'string' ? t.trim().length : 0; }
// Accents folded first so "Òran Mór" and "Oran Mor" compare equal.
function norm(t) { return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/-\s*\n\s*/g, '').replace(/[^a-z]+/g, ''); }

/** Sentences of running review text (not boilerplate), as {text, key}. */
function proseSentences(text) {
  const out = [];
  const parts = String(text || '').replace(/\s*\|\s*/g, '\n').split(/(?<=[.!?…]["”’)]?)\s+|\n{2,}/);
  for (const raw of parts) {
    const s = raw.replace(/\s+/g, ' ').trim();
    const words = s.split(' ').filter((w) => /[a-z]/i.test(w));
    if (words.length < MIN_SENTENCE_WORDS) continue;
    if (!/[a-z]/.test(s) || BOILERPLATE_RE.test(s) || LISTING_RE.test(s)) continue;
    if (words.filter((w) => /^["“‘(]?[A-Z]/.test(w)).length > words.length * MAX_CAPITALISED_SHARE) continue;
    const lower = (s.match(/[a-z]/g) || []).length;
    if (lower < s.replace(/[^a-z]/gi, '').length * 0.6) continue; // nav rows, headline caps
    const key = norm(s);
    if (key.length >= 30) out.push({ text: s, key });
  }
  return out;
}

/**
 * Review prose in `oldText` that `newText` no longer contains.
 * @returns {{lostChars:number, oldProseChars:number, lostSample:string|null}}
 */
function lostProse(oldText, newText) {
  const sents = proseSentences(oldText);
  const hay = norm(newText);
  const seen = new Set();
  let lostChars = 0; let oldProseChars = 0; let lostSample = null;
  for (const s of sents) {
    if (seen.has(s.key)) continue; // a doubled body is not twice the prose
    seen.add(s.key);
    oldProseChars += s.text.length;
    if (!hay.includes(s.key)) { lostChars += s.text.length; if (!lostSample) lostSample = s.text.slice(0, 120); }
  }
  return { lostChars, oldProseChars, lostSample };
}

function sameUrl(existing, incoming) {
  // Only two real, different urls make a different article: a missing url on
  // either side is the same record (a lede-only re-fetch that also fills a
  // missing url must not slip through as "url changed").
  if (!existing.url || !incoming.url) return true;
  try { return !require('./url-change-invariant').urlCanonicallyChanged(existing.url, incoming.url); } catch { return existing.url === incoming.url; }
}

function storedTextJudgedWrong(existing) {
  if (existing.needsRefetch === true || existing.wrongArticle === true || existing.contentTier === 'invalid') return true;
  return judgedWrongPage(existing.contentVerification); // BRO-8841: truncation-only verdicts do not unlock a shrink
}

// Fields a deliberate text cut sets: gap-reopen-cause's trim markers plus the
// repair stamps (page-bleed trim BRO-4977, junk-body replacement, an approved
// fix recreating a deleted file, a named shrink).
const TRIM_MARKERS = ['multiShowSplitParent', 'multiShowSplitChild', 'multiShowSplitTextLength', 'multiShowSplitSectionHash', 'multiShowSplitProcessed', 'multiShowSectionIsolatedAt', 'multiShowTrim', 'multiShowHeldTrim', 'fullTextTrimmed', 'columnSectionIsolated', 'pageBleedRepair', 'junkBodyReplacedAt', '_recreatedAfterDelete', 'fullTextShrunk'];

/** A trim marker the incoming write sets or changes (the trim is the point of the write). */
function newTrimMarker(existing, incoming) {
  for (const m of TRIM_MARKERS) {
    if (incoming[m] == null || incoming[m] === false) continue;
    if (JSON.stringify(incoming[m]) !== JSON.stringify(existing[m])) return m;
  }
  const col = (r) => (r.textRecoveryProvenance || {}).columnSectionIsolated;
  if (deliberateTrimMarker(incoming) === 'textRecoveryProvenance.columnSectionIsolated' && JSON.stringify(col(incoming)) !== JSON.stringify(col(existing))) return 'textRecoveryProvenance.columnSectionIsolated';
  return null;
}

// A shorter body the classifier calls complete, replacing one it did not, is
// the clean article replacing a page dump.
const PARTIAL_TIERS = new Set(['truncated', 'excerpt', 'stub', 'invalid']);

/**
 * Should replacing existing.fullText with incoming.fullText be refused?
 * @param {object} existing record on disk
 * @param {object} incoming record about to be written
 * @param {{reason?:string}} [opts] reason: explicit permission to shrink
 * @returns {{block:boolean, reason:string|null, allowedBy?:string}}
 */
function textDowngrade(existing, incoming, opts = {}) {
  const none = { block: false, reason: null };
  if (!existing || !incoming || typeof incoming.fullText !== 'string') return none;
  const have = len(existing.fullText);
  const got = len(incoming.fullText);
  if (have === 0 || got >= have) return none;
  if (got === 0) return none; // empty writes: the PROTECTED_FIELDS preserve loop owns them
  const explicit = opts.reason || incoming._allowTextShrink;
  if (explicit) return { ...none, allowedBy: `reason: ${explicit}` };
  if (!sameUrl(existing, incoming)) return { ...none, allowedBy: 'url changed' };
  if (storedTextJudgedWrong(existing)) return { ...none, allowedBy: 'stored text judged wrong' };
  const marker = newTrimMarker(existing, incoming);
  if (marker) return { ...none, allowedBy: `trim marker ${marker}` };
  // A split parent whose whole article regrew under its split marker, cut back
  // to the section length the split recorded (BRO-8292 re-trims).
  const splitLen = Number(incoming.multiShowSplitTextLength);
  if (splitLen > 0 && Math.abs(incoming.fullText.length - splitLen) <= splitLen * 0.1) return { ...none, allowedBy: 're-trim to recorded split section' };
  if (isRecoveredText(existing)) {
    const g = recoveredTextDowngrade(existing, incoming.fullText);
    return g.skip ? { block: true, reason: g.reason } : none;
  }
  // Not for recovered texts (above) and not for a drop below 30%: a teaser the
  // classifier calls complete must not authorise itself.
  if (incoming.contentTier === 'complete' && PARTIAL_TIERS.has(existing.contentTier) && got >= have * 0.3) return { ...none, allowedBy: `tier ${existing.contentTier} -> complete` };
  if (have < MIN_PROTECTED_CHARS || got >= have * MAX_FREE_SHRINK_RATIO) return none;
  const lp = lostProse(existing.fullText, incoming.fullText);
  if (lp.lostChars >= MIN_LOST_PROSE_CHARS && lp.lostChars >= lp.oldProseChars * MIN_LOST_PROSE_SHARE) {
    return {
      block: true,
      reason: `shorter text (${have}ch -> ${got}ch) drops ${lp.lostChars}ch of review prose the stored text has ("${lp.lostSample}...") (BRO-8646)`,
    };
  }
  return none;
}

/**
 * Apply the guard to a record about to be written. On a refusal the stored
 * text and the fields that describe it are put back on `incoming` (the rest of
 * the write goes through); on a named shrink the reason is stamped. The
 * transient `_allowTextShrink` field is always removed. Mutates `incoming`.
 * @returns {{block:boolean, reason:string|null, allowedBy?:string}}
 */
function applyTextDowngradeGuard(existing, incoming, opts = {}) {
  if (!incoming || typeof incoming !== 'object') return { block: false, reason: null };
  const verdict = textDowngrade(existing, incoming, opts);
  const explicit = opts.reason || incoming._allowTextShrink;
  delete incoming._allowTextShrink;
  if (verdict.block) {
    for (const f of TEXT_FIELDS) {
      if (existing[f] === undefined) delete incoming[f];
      else incoming[f] = existing[f];
    }
  } else if (explicit && verdict.allowedBy && existing && len(existing.fullText) > len(incoming.fullText)) {
    incoming.fullTextShrunk = { from: len(existing.fullText), to: len(incoming.fullText), reason: String(explicit), at: new Date().toISOString() };
  }
  return verdict;
}

/**
 * 2026-12-03: an archive/refetch copy no longer than a stored text that is not
 * judged wrong gains nothing. Writing it anyway left 8 recover-wayback-reviews
 * pending_push rows that never landed (a later writer put the longer text back).
 * @returns {boolean} true when the write should be skipped
 */
function notAnUpgrade(existing, incomingLen, incomingTier = null) {
  if (!existing || typeof existing.fullText !== 'string') return false;
  const have = len(existing.fullText);
  if (!(have > 0 && Number(incomingLen) <= have) || storedTextJudgedWrong(existing)) return false;
  // Same exception textDowngrade makes: a complete copy may replace a partial stored text (>= 30% of it).
  if (incomingTier === 'complete' && PARTIAL_TIERS.has(existing.contentTier) && Number(incomingLen) >= have * 0.3) return false;
  return true;
}

module.exports = { notAnUpgrade, TRIM_MARKERS, textDowngrade, applyTextDowngradeGuard, lostProse, proseSentences, TEXT_FIELDS, MIN_PROTECTED_CHARS, MIN_LOST_PROSE_CHARS };
