/**
 * scorable-text.js — canonical "which text would the LLM actually score?" selector.
 *
 * WHY THIS EXISTS (2026-08-02, Notion 3ad637c5-416f-81d0 / task #652):
 * scripts/llm-scoring/index.ts had this logic as a private closure
 * (`getScorableText`). llm-ensemble-score.yml's cascade gate had its OWN
 * hand-rolled, much looser idea of "has scoreable text" inlined as `node -e`:
 *
 *   const hasText = r.fullText && r.fullText.length > 100;
 *
 * That divergence is what starved the cascade. The gate counted 147 unscored
 * reviews; the scorer's real selection chain could only ever act on 1 of them.
 * Because the gate is a STRICT cascade (`UNSCORED == 0` before phases 2/3/4
 * may run), a residue the scorer can never consume pinned the counter above
 * zero forever and Phase 4 (emergency retry) never fired once — 38 reviews sat
 * flagged singleModelEmergency with a retry count of zero.
 *
 * The fix is the standing project rule: one predicate, imported by both sides
 * (memory/feedback_includability_predicates_must_be_canonical.md). index.ts
 * calls selectScorableText() and layers its telemetry on top; the counter CLI
 * calls the same function.
 */

const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { assessTextQuality, qualityOptsFor } = require('./content-quality');

/**
 * Excerpt-bundle floor. MUST equal the `minTextLength` the scorer runs with
 * (scripts/llm-scoring/index.ts sets 50). A higher default here silently
 * excludes 50-99 char excerpt bundles the scorer WOULD score — the counter
 * would hide them and advance the cascade past real work, which is the exact
 * bug this module exists to prevent (Codex verification pass, task #652).
 */
const DEFAULT_MIN_TEXT_LENGTH = 50;

/**
 * Pick the text the LLM would be handed for this review, mirroring the scorer.
 *
 * fullText wins unless content-quality rejects it (garbage, or high-confidence
 * suspicious), in which case we fall through to the deduped excerpt bundle —
 * exactly the order llm-scoring/index.ts uses.
 *
 * @param {Object} data - review-text record
 * @param {Object} [options]
 * @param {string} [options.showTitle] - show title, for content-quality's show-mention check
 * @param {number} [options.minTextLength] - excerpt-bundle floor (default 100)
 * @param {(info: {quality: string, confidence: string, issues: string[]}) => void} [options.onFullTextRejected]
 *   called when fullText exists but content-quality rejected it (telemetry hook
 *   for index.ts's garbageSkips ledger)
 * @returns {{ text: string, isExcerpt: boolean } | null} null when nothing is scoreable
 */
function selectScorableText(record, options) {
  const data = require('./legacy-web-search').withoutInventedText(record);
  // BRO-8264: do not pay the ensemble to reject an explicitly locked teaser.
  // The locked body is skipped, but independent excerpts can still be scored.
  const walled = require('./paywall-detector').isPaywalledText(data);
  const opts = options || {};
  const minTextLength = opts.minTextLength != null ? opts.minTextLength : DEFAULT_MIN_TEXT_LENGTH;

  if (!walled && data && data.fullText && data.fullText.length >= 100) {
    // BRO-9639: score the text the quality check judged: page script/CSS cut out, never fed to the scorer.
    const fullText = require('./script-residue').stripScriptResidue(data.fullText);
    const quality = assessTextQuality(fullText, data.showId, opts.showTitle, qualityOptsFor(data));
    const rejected =
      quality.quality === 'garbage' ||
      (quality.quality === 'suspicious' && quality.confidence === 'high');
    if (!rejected) {
      return { text: fullText, isExcerpt: false };
    }
    // BRO-4430: text stored before a site-chrome pattern existed (the Tru
    // London Theatre review kept its booking calendar and "Latest News" list)
    // is rejected as multi-show garbage for the chrome alone. Retry once on
    // the stripped text; a text that passed above is never changed.
    const { stripTrailingJunk } = require('./text-cleaning');
    const stripped = stripTrailingJunk(data.fullText);
    if (stripped && stripped !== data.fullText && stripped.length >= 100) {
      const q2 = assessTextQuality(stripped, data.showId, opts.showTitle, qualityOptsFor(data));
      const rejected2 = q2.quality === 'garbage' || (q2.quality === 'suspicious' && q2.confidence === 'high');
      if (!rejected2) return { text: stripped, isExcerpt: false };
    }
    if (typeof opts.onFullTextRejected === 'function') {
      opts.onFullTextRejected(quality);
    }
    // fall through to excerpts
  }

  const excerpts = [];
  for (const field of EXCERPT_FIELDS) {
    const val = data && data[field];
    if (val && !excerpts.includes(val)) excerpts.push(val);
  }
  if (excerpts.length > 0) {
    const combined = excerpts.join('\n\n');
    if (combined.length >= minTextLength) {
      return { text: combined, isExcerpt: true };
    }
  }

  return null;
}

/**
 * BRO-10439: the length the body gate really judges. The gate reads the text AFTER cleaning
 * (getBestTextForScoring drops share buttons and page footers), but the exemptions below read the stored
 * length. A 1,055-char page cleaned to 996 was too long for an exemption and too short for the gate, so
 * nothing could ever score it (Elektra / New York Notebook). Longer pages than CLEANED_BAND_MAX_CHARS keep
 * their stored length: a page that loses half of itself to cleaning is page furniture, not a short review.
 * @param {Object} data review-text record
 * @returns {number}
 */
const CLEANED_BAND_MAX_CHARS = 2000;
function gatedBodyLength(data) {
  const stored = data && typeof data.fullText === 'string' ? data.fullText.trim().length : 0;
  if (stored < BODY_GATE_CHARS || stored >= CLEANED_BAND_MAX_CHARS) return stored;
  // lazy: text-quality loads content-quality, which this file's callers may still be loading
  const best = require('./text-quality').getBestTextForScoring(data);
  return best.type === 'fullText' && best.text ? best.text.trim().length : stored;
}

/**
 * True for a Theatre Record capsule review: TR-sourced fullText in the
 * 100–999 char band. TR text is verbatim verified review content, and short
 * TR entries are complete print capsules (Mail on Sunday / Sunday Telegraph),
 * structurally equivalent to the curated aggregator excerpts that are exempt
 * from score-input-validator.js's 1000-char body gate. Without this predicate
 * they are permanently unscoreable: too long (≥100) to fall through to the
 * excerpt path above, too short (<1000) for the fullText gate, and
 * EXCERPT_FIELDS has no theatre-record entry (2026-08-10, Notion
 * 3b8637c5-416f-81e9 / trainspotting daily-mail--georgina-brown).
 *
 * Scoped to source === 'theatre-record' ONLY — generalizing to all short
 * fullText would reopen the gate the validator exists for: partial scrapes
 * of long reviews must stay blocked.
 *
 * @param {Object} data - review-text record
 * @returns {boolean}
 */
function isCapsuleReview(data) {
  return !!(
    data &&
    data.source === 'theatre-record' &&
    typeof data.fullText === 'string' &&
    data.fullText.length >= 100 &&
    gatedBodyLength(data) < BODY_GATE_CHARS
  );
}

/**
 * BRO-4430: when selectScorableText returned the chrome-stripped form of the
 * stored fullText (a prefix of it), that is the text to quality-check and
 * score. Returns it, or null when the selection is the raw fullText or an
 * excerpt (callers keep fullText as is).
 * @param {object} data   review record
 * @param {string|null} selectedText  selectScorableText(...).text
 * @returns {string|null}
 */
function strippedFullTextSelection(data, selectedText) {
  const full = data && data.fullText;
  if (!full || !selectedText || selectedText === full) return null;
  if (selectedText.length >= full.length) return null;
  if (full.startsWith(selectedText) || full.trim().startsWith(selectedText)) return selectedText;
  // BRO-9639: a mid-text script cut is not a prefix; accept the exact cleaned form.
  return require('./script-residue').stripScriptResidue(full) === selectedText ? selectedText : null;
}

/**
 * BRO-9452: a New Yorker "Goings On About Town" capsule. The whole printed review
 * is often 900-999 chars, so ones a few chars longer scored and these never could.
 * Needs the 'complete' tier: a cut-off article is isShortPartialReview's case.
 * @param {Object} data review-text record
 * @returns {boolean}
 */
function isNewYorkerListingCapsule(data) {
  if (!data || data.outletId !== 'newyorker' || typeof data.fullText !== 'string') return false;
  if (data.contentTier !== 'complete' || !/\/goings-on-about-town\//.test(data.url || '')) return false;
  const len = gatedBodyLength(data);
  if (len < MIN_SHORT_PARTIAL_CHARS || len >= BODY_GATE_CHARS) return false;
  return !(data.wrongShow || data.wrongProduction || data.isNonReview || data.isRoundupArticle || data.rejectionReason);
}

// BRO-5227: shortest stored partial text worth handing to the scorer. Below
// this the stored text is a page shell (byline block, cookie banner), not
// a piece of the article.
const MIN_SHORT_PARTIAL_CHARS = 300;
const BODY_GATE_CHARS = 1000; // score-input-validator.js's body_too_short floor

/**
 * BRO-5227: a partial copy of a review (300-999 chars of fullText) with no
 * other way to be scored. The owner's call (2026-10-13): a rough score from
 * the part we have beats leaving the review off the site.
 *
 * This reopens, for partials, the gate isCapsuleReview's comment says to keep
 * closed. The scoreability check in the scoring prompt is what keeps it safe:
 * a hand test of 13 current partials against the live V5 prompt (gpt-4o)
 * rejected every listing, casting note, menu tie-in, login wall and
 * off-topic page, refused the ledes cut off before any verdict
 * ("truncated_text"), and scored the two with a verdict (Heated Rivalry 76,
 * Franz & Marie First Night 20). Scores from these are always low confidence
 * (input-builder.ts), so getBestScore takes them as llmScore-lowconf.
 *
 * Files a classifier or a scorer already called non-review, wrong show or
 * wrong production stay out. A junk page that slips through costs one scoring
 * call: the ensemble's rejection sets rejectionReason, which ends the
 * exemption, and BRO-5047's fingerprint stops a retry on the same text.
 * @param {Object} data review-text record
 * @returns {boolean}
 */
function isShortPartialReview(data) {
  if (!data || typeof data.fullText !== 'string') return false;
  // Only text the tier classifier itself called a partial copy of an article
  // (all 20 unscored cases on open shows on 2026-10-13; ~245 files across the
  // whole corpus, ~90 of them unscored). An untiered or 'complete' short text
  // is something else (a page shell, a contact form) and keeps the gate.
  if (data.contentTier !== 'truncated') return false;
  if (data.wrongShow || data.wrongProduction || data.isNonReview || data.rejectionReason) return false;
  const len = gatedBodyLength(data);
  return len >= MIN_SHORT_PARTIAL_CHARS && len < BODY_GATE_CHARS && !isCapsuleReview(data);
}

/**
 * BRO-6996: one show's section of a multi-show column (copy-multishow-section.js,
 * multi-show-review-fanout). It is short by construction: Ben West's Musical
 * Theatre Report column gives In the Heights a 375-char capsule and The Heart
 * 846, and both were refused as body_too_short, leaving the review off the
 * site. The text is the verbatim section the splitter cut for this show, not a
 * page shell, so the 1000-char floor does not apply. The 300-char floor and
 * the same exclusion flags as isShortPartialReview still hold. A 'complete'
 * tier is required: the splitter writes that tier for a section it trusts.
 * @param {Object} data review-text record
 * @returns {boolean}
 */
function isMultiShowSectionReview(data) {
  if (!data || typeof data.fullText !== 'string') return false;
  if (data.multiShowSplitChild !== true && data.multiShowSplitParent !== true) return false;
  const len = gatedBodyLength(data);
  if (len < MIN_SHORT_PARTIAL_CHARS || len >= BODY_GATE_CHARS) return false;
  if (data.contentTier !== 'complete') return false;
  // A parent whose whole article came back on a re-ingest (multi-show-review-fanout
  // allows +200 chars of drift) is not a trimmed section any more.
  if (data.multiShowSplitChild !== true && typeof data.multiShowSplitTextLength === 'number'
      && len > data.multiShowSplitTextLength + 200) return false;
  return !(data.wrongShow || data.wrongProduction || data.isNonReview || data.isRoundupArticle || data.rejectionReason);
}

/**
 * BRO-9108: a multi-review column row (flagged by multishow-rescore-flag.js) whose
 * stored body is the whole page. The scorer trims it to the target show's section
 * (column-section-extract.js, which has its own 150-word floor), and that section
 * can be under the 1000-char body gate: the-imaginary-invalid-2026's Washington
 * Post capsule is 967 chars and failed input_validation_failed:body_too_short on
 * its rescore. The exemption is keyed on the flag's own reason prefix, so only a
 * row the flagger accepted (complete tier, 1500+ chars, scored before, no
 * exclusion flags) gets it. Two views of one row: the scorer's trimmed row (multiShowTrim set,
 * fullText is the section) and the stored row (whole page); both must answer alike. Keep the prefix equal to RESCORE_REASON's start
 * (tests/unit/bro-9108-multishow-column-body-gate.test.mjs pins it).
 * @param {Object} data review-text record
 * @returns {boolean}
 */
const MULTISHOW_COLUMN_REASON_PREFIX = 'multi-show column';
function isMultiShowColumnReview(data) {
  if (!data || typeof data.fullText !== 'string') return false;
  if (typeof data.rescoreReason !== 'string' || !data.rescoreReason.startsWith(MULTISHOW_COLUMN_REASON_PREFIX)) return false;
  if (data.contentTier !== 'complete') return false;
  if (data.wrongShow || data.wrongProduction || data.isNonReview || data.isRoundupArticle || data.rejectionReason) return false;
  const len = data.fullText.trim().length;
  // The scorer's row: index.ts applyMultiShowTrim already swapped fullText for the section and
  // recorded the page length in multiShowTrim. The section keeps the 300-char floor of the other
  // short-text exemptions; the page it came from must be the 1500+ page the flagger accepted.
  const trim = data.multiShowTrim;
  if (trim && typeof trim.originalLength === 'number' && typeof data.__preTrimFullText === 'string') {
    // Sibling predicates only exempt text under the gate; a 1000+ section never needs it, and
    // exempting it would flip the validator into excerpt mode for nothing.
    return data.__preTrimFullText.trim().length >= 1500 && len >= MIN_SHORT_PARTIAL_CHARS && len < 1000;
  }
  // The stored row (rescore-lifecycle.js isBlockedFromRescore): still the whole page.
  return len >= 1500;
}

/**
 * BRO-10439: a short review stored whole (tier 'complete', 300-999 chars). Until now only named kinds of these
 * could be scored, so any other outlet's short notice (Oh, Mary! tour / Boston Globe, 928 chars) was refused for
 * good. Two checks tell a short review from a show blurb. First the tier classifier is asked again, now: for a short
 * text its 'complete' needs 150+ words, a proper ending and opinion language, and a stored tier can be stale
 * (a tier a person pinned with manualContentTier is kept). Then the scoring prompt's scoreability check reads it. On the stored files of
 * this shape it has rejected all 13 blurbs and news items it saw as not_a_review, and rejectionReason then ends the
 * exemption, so a blurb costs one call and never gets a score.
 *
 * Kept out: files already judged not to be a review of this show, and hand-copied quotes (source
 * 'manual-excerpt'), which are a sentence or two of a longer review and carry a score a person set.
 * Scores from these are low confidence, like a partial's: a teaser that ends on a full stop is tiered 'complete' too.
 * @param {Object} data review-text record
 * @returns {boolean}
 */
function isShortCompleteReview(data) {
  if (!data || typeof data.fullText !== 'string' || data.contentTier !== 'complete') return false;
  if (data.source === 'manual-excerpt') return false;
  // A publisher's locked teaser can end on a full stop and be tiered 'complete'.
  if (require('./paywall-detector').isPaywalledText(data)) return false;
  if (data.wrongShow || data.wrongProduction || data.isNonReview || data.isRoundupArticle || data.rejectionReason) return false;
  // Kinds with their own rule above keep it, including its confidence.
  if (isCapsuleReview(data) || isNewYorkerListingCapsule(data) || isMultiShowSectionReview(data) || isMultiShowColumnReview(data)) return false;
  // A multi-show split parent/child its own rule refused (the whole joint article came back) is not one show's review.
  if (data.multiShowSplitChild === true || data.multiShowSplitParent === true) return false;
  // The scorer's trim cut this section out of a longer page; trim-multi-show.ts owns whether it is enough.
  // (__preTrimFullText alone also marks a page that only lost its footer, BRO-4430: still the whole review.)
  if (data.multiShowTrim && typeof data.__preTrimFullText === 'string') return false;
  const len = gatedBodyLength(data);
  if (len < MIN_SHORT_PARTIAL_CHARS || len >= BODY_GATE_CHARS) return false;
  return require('./content-quality').classifyContentTier(data).contentTier === 'complete';
}

/**
 * The one answer to "does score-input-validator.js's body_too_short gate
 * apply to this file?". The scorer call sites (scorer.ts, ensemble-scorer.ts)
 * and rescore-lifecycle.js's isBlockedFromRescore must agree, or a file is
 * blocked on one side and re-dispatched on the other (BRO-2985).
 * @param {Object} data review-text record
 * @returns {boolean}
 */
function isExemptFromBodyLengthGate(data) {
  return isCapsuleReview(data) || isNewYorkerListingCapsule(data) || isShortPartialReview(data) || isMultiShowSectionReview(data) || isMultiShowColumnReview(data)
    || isShortCompleteReview(data);
}

/**
 * BRO-10439: what the scorer's body gate says about the stored row TODAY. The scorer itself can judge less text
 * (it trims multi-show pages first), so `ok` here is not a promise that it will accept. `fingerprint` names the
 * cleaned text AND this answer: it changes when a cleaner change or a new exemption changes what the gate says, and
 * stays the same while the scorer and this view merely disagree, so a stamp carrying it is retried once, never looped.
 * A page on a URL that is never a review is not ok: a theatre's "in reviews" page is short once its menu is cleaned off.
 * @param {Object} data review-text record
 * @returns {{ ok: boolean, fingerprint: string }}
 */
function currentTextGateVerdict(data) {
  const best = require('./text-quality').getBestTextForScoring(data || {});
  const text = best.text || '';
  const isExcerpt = best.type === 'excerpt' || isExemptFromBodyLengthGate(data);
  const ok = require('./score-input-validator').validateScoreableText(text, null, { isExcerpt }).ok
    && !(data && data.url && require('./non-review-url-patterns').namedNonReviewReason(data.url));
  return { ok, fingerprint: require('crypto').createHash('sha1').update(`${ok}|${text}`).digest('hex') };
}

/**
 * BRO-5227: scoreStatus 'TO_BE_CALCULATED' is a placeholder written when a
 * review had nothing to score (mark-uncalculated-reviews.js,
 * score-all-unscored.js). Two ways it stops holding:
 *
 * isToBeCalculatedScored: the file now has a real score: an LLM score, a
 * published rating, or a star rating relayed by an aggregator for an outlet
 * that publishes stars. The marker no longer keeps it off the site
 * (rebuild-helpers getBestScore) and clear-failure-flags.js may clear it.
 * A relayed rating only counts on a London show: every star relay is a UK
 * aggregator, and on a US show it rates the London production
 * (harry-potter-2021/independent--unknown.json: StageDoor's 5/5 for the
 * Palace Theatre run). Callers without the show (clear-failure-flags) pass
 * no category, so a relay alone never clears the marker there.
 *
 * isStaleToBeCalculated: that, OR the file has text the scorer will take.
 * Text alone only lets the file reach the scorer (review-guards
 * explainExclusion, which isScoreable() delegates to); getBestScore keeps
 * honouring the marker until a score exists, because these files often carry
 * a placeholder bucket/assignedScore (Mixed 50/55, no source) that must never
 * reach the site.
 * @param {Object} data review-text record
 * @returns {boolean}
 */
const LONDON_CATEGORIES = new Set(['west-end', 'off-west-end']);

/**
 * @param {Object} data review-text record
 * @param {string} [showCategory] the show's shows.json category
 * @returns {boolean}
 */
function isToBeCalculatedScored(data, showCategory) {
  if (!data || data.scoreStatus !== 'TO_BE_CALCULATED') return false;
  if (data.llmScore && typeof data.llmScore.score === 'number') return true;
  if (data.originalScore) return true;
  if (!data.aggregatorStars || !LONDON_CATEGORIES.has(showCategory)) return false;
  // lazy: score-extractors is heavy and requires several guard modules
  const { KNOWN_STAR_OUTLETS } = require('./score-extractors');
  return KNOWN_STAR_OUTLETS.has(data.outletId);
}

/**
 * @param {Object} data review-text record
 * @param {string} [showCategory] the show's shows.json category
 * @returns {boolean}
 */
function isStaleToBeCalculated(data, showCategory) {
  if (!data || data.scoreStatus !== 'TO_BE_CALCULATED') return false;
  if (isToBeCalculatedScored(data, showCategory)) return true;
  if (typeof data.fullText === 'string' && data.fullText.trim().length >= BODY_GATE_CHARS) return true;
  return isExemptFromBodyLengthGate(data);
}

module.exports = {
  strippedFullTextSelection, selectScorableText, isCapsuleReview, DEFAULT_MIN_TEXT_LENGTH,
  gatedBodyLength, isShortCompleteReview, currentTextGateVerdict,
  isShortPartialReview, isMultiShowSectionReview, isMultiShowColumnReview, isExemptFromBodyLengthGate, isToBeCalculatedScored, isStaleToBeCalculated, BODY_GATE_CHARS, MIN_SHORT_PARTIAL_CHARS };
