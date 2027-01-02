/**
 * Star-rating reliability classification.
 *
 * Mirrors the LOW_RELIABILITY_EXTRACTION set in scripts/lib/rebuild-helpers.js
 * so write-time anchored-band scoring (Sprint 3, scripts/llm-scoring/ensemble-scorer.ts)
 * uses the same reliability gate as read-time score precedence (rebuild-helpers).
 *
 * **Mirror, not source of truth (yet).** When Sprint 5 cleanup runs, the
 * rebuild-helpers local set should be replaced with `require(this file)` so
 * there's a single definition. Until then, keep both in sync manually — a
 * grep test in the unit suite would catch drift.
 */

'use strict';

const { OUTLET_STAR_AUTHORITATIVE } = require('./score-extractors');

// Star-extraction sources that produce false positives often enough to gate
// against (CSS class names with no schema, ad-hoc text patterns, etc.).
// Reviews extracted via these methods enter Sprint 3's UNANCHORED LLM path —
// the LLM scores prose without a band constraint.
const LOW_RELIABILITY_EXTRACTION = new Set([
  'css-stars', 'star-class', 'css-rating', 'star-rating',
  'text-pattern', 'og-description', 'wp-api-title',
  'numeric-stars', // generic "X/5" pattern — false positives from pagination, dates, URLs
]);

/**
 * @param {object} data - review-text JSON contents (must include scoreSource + outletId)
 * @returns {boolean} true if the originalScore was extracted via a trusted source.
 */
function isHighReliabilityStar(data) {
  if (!data) return false;
  // Outlet on the authoritative list bypasses the low-reliability gate —
  // these outlets have dedicated extractors with verified extraction patterns.
  // NOTE (BRO-4499): this bypass also covers generic text-pattern stars on
  // authoritative outlets. Tightening it flips ~280 files, many of them genuine
  // Time Out ratings, so the junk-star defence lives at READ time instead
  // (isUncorroboratedGenericStar, which needs the LLM score to corroborate).
  if (OUTLET_STAR_AUTHORITATIVE.has(data.outletId)) return true;
  // Otherwise the source string must not be in the low-rel set.
  return !LOW_RELIABILITY_EXTRACTION.has(data.scoreSource);
}

// Free-text regex star labels: no DOM/schema anchor, so pagination, dates and
// gallery counters ("1/5") match as ratings. Subset of LOW_RELIABILITY_EXTRACTION.
const GENERIC_PATTERN_STAR_SOURCES = new Set(['numeric-stars', 'text-pattern']);

// Sources whose star is dropped when the ensemble contradicts it: the generic
// patterns plus wp-api-title, a rating read out of a WordPress post title.
// Theater Life's combined multi-show columns made it grab the wrong show's star
// (card-396). Kept apart from GENERIC_PATTERN_STAR_SOURCES so the adjudication
// prompt does not down-rank wp-api-title stars the ensemble agrees with.
const CORROBORATION_GATED_STAR_SOURCES = new Set([...GENERIC_PATTERN_STAR_SOURCES, 'wp-api-title']);

/**
 * True when the star on this record came from a generic free-text pattern.
 * Checks originalScoreSource as well as scoreSource: a later sentiment pass can
 * overwrite scoreSource ('sentiment-strong-positive') while the star it left
 * behind is still the junk match (the Operation Mincemeat record).
 */
function isGenericPatternStar(data) {
  if (!data) return false;
  return GENERIC_PATTERN_STAR_SOURCES.has(data.originalScoreSource)
    || GENERIC_PATTERN_STAR_SOURCES.has(data.scoreSource);
}

/**
 * A generic-pattern star that the ensemble LLM contradicts across a bucket
 * boundary by more than 25 points is not corroborated by anything: ignore it
 * rather than let it outrank the model read. Same thresholds as the
 * originalScore-llm-conflict check in rebuild-helpers.js getBestScore(). (That check still skips low confidence; this one
 * additionally accepts low confidence when the ensemble was unanimous, BRO-5200.)
 *
 * Live failure (BRO-4499, reader report 2026-10-01): Chicago Tribune / Chris
 * Jones on Operation Mincemeat, a rave ("a lot of fun and very clever to
 * boot", 2 of 3 models Positive), shipped as 40 (then 20) off a numeric-stars
 * "1/5" that nothing else supported.
 *
 * @param {object} data - review-text record
 * @param {number} starScore - the star normalized to 0-100
 * @returns {boolean}
 */
function isUncorroboratedGenericStar(data, starScore) {
  const gated = data && (CORROBORATION_GATED_STAR_SOURCES.has(data.originalScoreSource)
    || CORROBORATION_GATED_STAR_SOURCES.has(data.scoreSource));
  if (!gated || !Number.isFinite(starScore)) return false;
  const llm = data.llmScore && data.llmScore.score;
  const conf = data.llmScore && data.llmScore.confidence;
  // A low-confidence read (truncated tier) still corroborates the drop when the
  // whole ensemble agreed (BRO-5200: death-becomes-her-tour-2026 hercampus,
  // junk 2/5 vs 85/85/90 unanimous Rave, llmScore.confidence 'low').
  const unanimous = data.ensembleData && data.ensembleData.ensembleSource === 'ensemble-unanimous';
  if (!llm || (conf === 'low' && !unanimous) || Math.abs(starScore - llm) <= 25) return false;
  const bucket = (x) => (x >= 70 ? 'positive' : x <= 40 ? 'negative' : 'mixed');
  return bucket(starScore) !== bucket(llm);
}

// How far a star-sided adjudication may sit from the record's own trusted star
// before its stated basis is considered false. A star step is 20 points and a
// star band ~10 wide, so 12 tolerates in-band placement only.
const STAR_SIDED_TOLERANCE = 12;

/**
 * True when an adjudication says it sided with the star but the record's own
 * trusted star says something else (BRO-4499 cousins: a-dolls-house-part-2
 * Theater Life, record 4/5 = 80, adjudicated 40 on an invented "2/5").
 * Only trusted stars count (a low-reliability or generic-pattern star is the
 * other guard's job), and the adjudicated score must sit in a different bucket.
 */
function adjudicationContradictsRecordStar(data) {
  if (!adjudicationSidedWithStars(data)) return false;
  const star = data.originalScoreNormalized;
  const adj = data.adjudicatedScore;
  if (typeof star !== 'number' || typeof adj !== 'number' || !(star > 0)) return false;
  const src = data.originalScoreSource || data.scoreSource;
  if (src && LOW_RELIABILITY_EXTRACTION.has(src)) return false;
  if (Math.abs(adj - star) <= STAR_SIDED_TOLERANCE) return false;
  const bucket = (x) => (x >= 70 ? 'positive' : x <= 40 ? 'negative' : 'mixed');
  return bucket(adj) !== bucket(star);
}

/**
 * True when an adjudication says it sided with the star but the record holds no
 * star at all now: no originalScore / normalized value / aggregatorStars /
 * starRating / originalRating / previousOriginalScore. The star it relied on was
 * invented by the adjudicator (BRO-4287 "invented a 2/5 stars") or was cleared
 * later as a false extraction, so the verdict has no basis left. Live:
 * take-me-out-2022 Theater Life, adjudicated 40 "sided with originalScore" with
 * every model at 82-87 and no rating anywhere on the record.
 */
function adjudicationStarBasisGone(data) {
  if (!adjudicationSidedWithStars(data)) return false;
  const has = (v) => v !== null && v !== undefined && v !== '' && v !== 0;
  // Older clearing runs nulled originalScore but left originalScoreNormalized behind.
  const cleared = data.originalScoreCleared === true;
  return !(has(data.originalScore) || (has(data.originalScoreNormalized) && !cleared) || has(data.aggregatorStars)
    || has(data.starRating) || has(data.originalRating)
    // previousOriginalScore is the audit copy a clearing script leaves behind
    // (fix-p0-score-corruption.js); on a record flagged originalScoreCleared the
    // star was judged false, so it is no basis (BRO-4596).
    || (has(data.previousOriginalScore) && data.originalScoreCleared !== true));
}

const STAR_SIDE_RE = /^(originalScore|stars?|aggregatorStars|original rating|rating|aggregator)$/i;
const TEXT_SIDE_RE = /^(llm|text|model)$/i;
const NOTE_STAR_SIDE_RE = new RegExp(`^Auto-adjudicated \\([^)]*sided with ${STAR_SIDE_RE.source.slice(1, -1)}\\)`, 'i');
const DECISIVE = '(?:definitive|decisive|authoritative|conclusive)';
const STAR_DECISIVE_RE = new RegExp(`\\b(?:star )?rating (?:is|was|remains) ${DECISIVE}\\b`, 'i');
const FRACTION_DECISIVE_RE = new RegExp(`\\b\\d+(?:\\.\\d+)?\\s*/\\s*\\d+\\s*(?:stars?)?(?: rating)?,? (?:is|was|remains) ${DECISIVE}\\b`, 'i');

/**
 * True when an auto-adjudication says it sided with the star rating. Reads the
 * structured sidedWith on the last adjudicationHistory entry first, and falls
 * back to the note wording ('sided with originalScore' / 'sided with stars').
 */
function adjudicationSidedWithStars(data) {
  if (!data) return false;
  const hist = Array.isArray(data.adjudicationHistory) ? data.adjudicationHistory : [];
  const last = hist.length ? hist[hist.length - 1] : null;
  const side = last && typeof last.sidedWith === 'string' ? last.sidedWith.trim() : null;
  if (side && STAR_SIDE_RE.test(side)) return true;
  // The structured value is the adjudicator's own classification: an LLM-side
  // verdict is never star-based, whatever the note text says.
  if (side && TEXT_SIDE_RE.test(side)) return false;
  const note = data.adjudicationNote || '';
  if (NOTE_STAR_SIDE_RE.test(note)) return true;
  if (/sided with llm\)/i.test(note)) return false;
  // sidedWith is free-form model output: Diana (Time Out) says 'thumbs' while
  // its reasoning rests on "The 1/5 star rating is definitive". Fallback for
  // verdicts classed thumbs/neither/missing; a durable fix is a structured
  // star-reliance flag written by the adjudicator (BRO-4596 follow-up).
  return STAR_DECISIVE_RE.test(note) || FRACTION_DECISIVE_RE.test(note);
}

/**
 * Upstream half of the adjudication-basis guard (BRO-4596). The read-time
 * guards above ignore a star-sided adjudication whose star is gone, but a star
 * cleared by a script leaves previousOriginalScore behind, which the basis
 * check counts as a star, so the dependent adjudicatedScore kept publishing.
 * Scripts that DISCARD a record's star call this right after (relocations to aggregatorStars do not: that star can still be the basis).
 *
 * Drops adjudicatedScore only when the adjudication sided with the star (one
 * that sided with the models stays valid), keeps the dropped value in
 * adjudicatedScoreInvalidated for audit, and adds a history entry.
 * Mutates `data`; returns true when something was dropped.
 *
 * @param {object} data - review-text record, star already cleared by the caller
 * @param {string} reason - why the star was cleared (stored for audit)
 * @param {{anySide?: boolean}} [opts] - anySide: drop it whichever side it took
 *   (a human corrected the star, so the comparison the verdict judged is void)
 * @returns {boolean}
 */
function invalidateStarSidedAdjudication(data, reason, { anySide = false } = {}) {
  if (!data || typeof data.adjudicatedScore !== 'number') return false;
  if (!anySide && !adjudicationSidedWithStars(data)) return false;
  const at = new Date().toISOString();
  data.adjudicatedScoreInvalidated = {
    score: data.adjudicatedScore,
    reason: reason || 'star cleared',
    note: data.adjudicationNote || null,
    at,
  };
  data.adjudicatedScore = null;
  data.adjudicationNote = null;
  data.adjudicationHistory = [
    ...(Array.isArray(data.adjudicationHistory) ? data.adjudicationHistory : []),
    { timestamp: at, invalidated: true, reason: data.adjudicatedScoreInvalidated.reason },
  ];
  return true;
}

/**
 * Detect a star or letter-grade band from a review-text file.
 *
 * Returns:
 *   { band: ScoreBand-shape, starsRaw: string, kind: 'star'|'letter-grade', highReliability: boolean }
 * or null when no band could be extracted (no star/grade in any field).
 *
 * Caller decides whether to USE the band based on highReliability + their
 * own policy. Sprint 3 policy: high-rel → anchored (V6 with band);
 * low-rel → unanchored (V6 prompt, no band).
 *
 * @param {object} data - review-text JSON contents
 */
// How far the prose may move a printed percentage rating (80% -> 75-85).
const PERCENT_BAND_HALF_WIDTH = 5;

const LETTER_GRADE_BANDS = {
  'A+': [95, 100], 'A':  [89, 94], 'A-': [83, 88],
  'B+': [77, 82],  'B':  [71, 76], 'B-': [65, 70],
  'C+': [59, 64],  'C':  [53, 58], 'C-': [47, 52],
  'D+': [41, 46],  'D':  [35, 40], 'D-': [29, 34],
  'F':  [0,  28],
};

// Outlets that print a letter grade on every review (EW's "Grade: B+", Culture Sauce's "Grade: B–"). Any other outlet's
// letter is believed only when its own text prints it (BRO-4840: Bloomberg, NYTG and HuffPost "D"/"A" came from
// extractors reading "grade-A spoilsport" or a stray capital, and pinned a band the critic never gave).
const LETTER_GRADE_OUTLETS = new Set(['ew', 'culturesauce']);
const normGrade = (g) => String(g).trim().replace(/[\u2013\u2014\u2212]/g, '-').toUpperCase();

/**
 * Grades the article text prints: "Grade: B+", "GRADE B+", "Rating: A-", "a B+ rating", "an A rating". The letter is case-sensitive, so "grade-A
 * spoilsport" never matches; without a colon a bare letter must end its phrase, so "a Grade A rollercoaster" doesn't either.
 */
function printedLetterGrades(data) {
  const text = String((data && (data.fullText || data.excerpt)) || '');
  const printed = /\b(?:(?:[Gg]rade|GRADE|[Rr]ating|RATING)\s*:\s*\**\s*([A-DF][+\-\u2013\u2212]?)(?![A-Za-z])|(?:[Gg]rade|GRADE)\s+\**\s*([A-DF](?:[+\-\u2013\u2212](?![A-Za-z])|(?![A-Za-z+\-\u2013\u2212]|[ \t]+[A-Za-z]))))/g;
  const before = /\b(A[+\-\u2013\u2212]|[B-DF][+\-\u2013\u2212]?|(?<=\b[Aa]n\s+)A)\s+(?:[Gg]rade|GRADE|[Rr]ating|RATING)\b/g;
  return [...text.matchAll(printed), ...text.matchAll(before)].map(m => normGrade(m[1] || m[2]));
}

/** Ratings read off the outlet's own page by two agreeing models, or by a person. */
const PAGE_READ_SOURCES = new Set(['page-rating-vote', 'manual-verified']);

const gradesInLetters = (outletId) => LETTER_GRADE_OUTLETS.has(outletId) || require('./score-parsers').LETTER_GRADE_OUTLETS.has(outletId);

/**
 * PURE. Is this letter praise instead of a mark? Only the two shapes seen (BRO-10441): "for effort" (NY1's 'solid "A" for
 * effort' on The Prom) and a quote that is nothing but the letter and one capitalised noun (HuffPost's "A+ Revival"
 * headline). "a B+ overall", "B+ The production is lively" and "A Beautiful Noise gets an A." stay marks.
 */
function gradeIsPraise(evidence, grade) {
  const e = String(evidence || '').replace(/[\u2013\u2014\u2212]/g, '-').trim();
  const letter = normGrade(grade).replace('+', '\\+');
  const quote = '["\'\u201c\u201d\u2018\u2019]*';
  return new RegExp(`(?:^|[^A-Za-z])${letter}${quote}\\s+for\\s+effort\\b`, 'i').test(e)
    || new RegExp(`^${quote}${letter}${quote}[ \\t]+(?!(?:Grade|Rating|Score|Review|Verdict|Overall)\\b)[A-Z][a-z]+\\W*$`).test(e);
}

/** Was this stored letter read off the page (by the models or a person), as a mark? */
const gradeReadOffPage = (data, grade) => PAGE_READ_SOURCES.has(data.originalScoreSource)
  && !(data.originalScoreSource === 'page-rating-vote' && !gradesInLetters(data.outletId)
    && gradeIsPraise(data.pageRatingCheck && data.pageRatingCheck.evidence, grade));

/**
 * PURE. The stored letter grade the critic never gave, or null: the outlet doesn't grade in letters, the text doesn't
 * print this one, and nobody read it off the page (BRO-10359: Time Out "D+", New York Theatre Guide "D" and 78 more,
 * most of them a drop cap or "a grade A cast". The score had been written inside the letter's band, so Moulin Rouge's
 * amNY rave stood at 37).
 */
function falseLetterGrade(data) {
  if (!data) return null;
  // The rating in use: a star in originalScore stands, whatever letter an older field still holds.
  const letter = data.originalScore == null || data.originalScore === '' ? data.originalRating : data.originalScore;
  if (typeof letter !== 'string' || !/^[A-DF][+\-\u2013\u2014\u2212]?$/.test(letter.trim()) || gradeReadOffPage(data, letter)) return null;
  if (gradesInLetters(data.outletId)) return null;
  return printedLetterGrades(data).includes(normGrade(letter)) ? null : letter;
}

/** The text prints the star fraction ("2.5 out of 5 stars", "4/5") or ends on the letter grade ("C+ (Tickets:") that the record stores. */
function ratingPrintedInText(data) {
  const text = String((data && (data.fullText || data.excerpt)) || '');
  if (!text) return false;
  const det = detectBandFromReviewFile(data);
  if (!det) return false;
  if (det.kind === 'letter-grade') {
    const g = normGrade(det.starsRaw);
    return printedLetterGrades(data).includes(g)
      || new RegExp('(?:^|\\s)' + g.replace('+', '\\+').replace('-', '[-\\u2013\\u2212]') + '\\s*\\((?:Tickets|Running)').test(text);
  }
  const m = String(det.starsRaw).match(/(\d+(?:\.\d+)?)\s*(?:\/|out of)\s*(\d+)/i);
  if (!m) return false;
  const n = m[1].replace('.', '\\.');
  // Needs star context: a bare "4/5" is also a date or a page counter.
  return new RegExp('\\b' + n + '\\s*out of\\s*' + m[2] + '\\b|\\b' + n + '\\s*/\\s*' + m[2] + '\\s*stars?\\b', 'i').test(text);
}

/**
 * Does an auto-adjudication that disagrees with the critic's rating still STAND (BRO-4839: a reasoned text dispute of
 * a rating, "sided with llm / thumbs / neither", is not a self-contradiction)? Not when the article prints that very
 * rating itself (BRO-4840: Digital Journal prints "2.5 out of 5 stars", EW ends "C+ (Tickets:", yet both were
 * adjudicated down to 25 and 48): the rating is then verifiably the critic's own and the star rule binds.
 */
function adjudicationStandsAgainstRating(data) {
  const note = (data && data.adjudicationNote) || '';
  return /^Auto-adjudicated/i.test(note) && !adjudicationSidedWithStars(data) && !ratingPrintedInText(data);
}

/**
 * Is this letter grade the outlet's own rating? A grade-printing outlet is believed unless its text prints a
 * different grade (multi-grade reviews and stale extractions). Page-read grades and grades from known
 * letter-grade outlets are trusted when the text contains no conflicting grade.
 */
function letterGradeCredible(data, grade) {
  const printed = printedLetterGrades(data);
  const g = normGrade(grade);
  if (printed.includes(g)) return true;
  if (printed.length) return false;
  return gradeReadOffPage(data, g) || gradesInLetters(data.outletId);
}

function detectBandFromReviewFile(data) {
  if (!data) return null;

  // Try star/grade fields in priority order. starRating + originalRating are
  // primary-source extractions; aggregatorStars is relayed (lower trust).
  // Some outlets (NY Post /4, EW letter grades) store the raw rating in
  // originalScore as a STRING (e.g. "1/4 stars", "C-") rather than as a
  // numeric 0-100. detectBandFromReviewFile needs to check that string form
  // as a fallback — otherwise high-rel ratings get silently skipped and the
  // anchored-mode path won't fire on real pilot data.
  const candidates = [
    { value: data.starRating, source: 'starRating' },
    { value: data.originalRating, source: 'originalRating' },
    // originalScore as a STRING is the raw rating ("3/5 stars", "C-", "80%").
    // As a NUMBER it is that rating already converted to 0-100 (older
    // extractors stored Guardian/Stage/WhatsOnStage/Time Out stars this way);
    // it is still the outlet's rating, and getBestScore serves it, so it
    // needs a band too (BRO-4838: 103 such reviews were served flat).
    // Checked BEFORE aggregatorStars: this is the outlet's own extraction
    // (dedicated extractor, json-ld, unicode-stars, …) — aggregatorStars is
    // a third-party relay (BRO-866: NYSR "Data" review had originalScore
    // "5/5 stars" from unicode-stars but aggregatorStars "4/5 stars" from
    // Show Score, and the old order let the relay win the anchoring band).
    { value: typeof data.originalScore === 'string' ? data.originalScore
      : (typeof data.originalScore === 'number' && Number.isFinite(data.originalScore) ? String(data.originalScore) : null),
      source: 'originalScore' },
    { value: data.aggregatorStars, source: 'aggregatorStars' },
  ];

  for (const { value, source } of candidates) {
    if (value === null || value === undefined || value === '') continue;
    const raw = String(value);

    // Numeric star pattern: "4/5", "3.5/4", "4 out of 5"
    const num = raw.match(/(\d+(?:\.\d+)?)\s*(?:\/|out of)\s*(\d+)/i);
    // A rating already on the 0-100 scale: "80%" (The Reviews Hub prints its
    // rating as a percentage) or, in originalScore only, a bare "60" left by
    // older normalizers. Without this none of them got a band, so 246 reviews
    // were never scored within their rating's band and the site served the
    // flat rating instead (BRO-4838: Affluenza, The Reviews Hub "80%").
    // A bare one-digit value is skipped: "4" may mean 4 of 5.
    // Only when getBestScore's own published-rating test accepts the value: a
    // bare number can also be a relayed Show-Score value or a stray normalized
    // field (an NYT review carries originalScore 82; the Times prints no
    // rating), and those must not pin a band.
    let pct = num ? null
      : (raw.match(/^\s*(\d{1,3}(?:\.\d+)?)\s*%\s*$/)
        || (source === 'originalScore' ? raw.match(/^\s*(\d{2,3}(?:\.\d+)?)\s*$/) : null));
    if (pct && source === 'originalScore') {
      // Lazy: rebuild-helpers requires this module at load time.
      const { publishedRatingEvidence } = require('./rebuild-helpers');
      if (!publishedRatingEvidence(data.originalScore, data)) pct = null;
    }
    // A letter grade an older extractor stored as its 0-100 value (EW "A" as
    // 90) keeps the grade's own band, not a star band (90 would be 91-100).
    if (pct && source === 'originalScore'
      && (data.scoreSource === 'letter-grade' || data.originalScoreSource === 'letter-grade')) {
      const v = parseFloat(pct[1]);
      const grade = Object.keys(LETTER_GRADE_BANDS).find(g => v >= LETTER_GRADE_BANDS[g][0] && v <= LETTER_GRADE_BANDS[g][1]);
      if (grade) {
        const [floor, ceiling] = LETTER_GRADE_BANDS[grade];
        return { band: { fraction: -1, floor, ceiling }, starsRaw: raw, kind: 'letter-grade', highReliability: isHighReliabilityStar(data) && letterGradeCredible(data, grade) };
      }
      pct = null;
    }
    if (num || pct) {
      const stars = parseFloat(num ? num[1] : pct[1]);
      const max = num ? parseFloat(num[2]) : 100;
      // BRO-7080: "0/N stars" is only ever the unicode extractor reading a run
      // of empty ☆ glyphs (the numeric paths need a rating of 1+). It is not
      // a verdict, so it gets no band: three published reviews were pinned to
      // 0-30 by it. Already-stored values need this, not just the extractor fix.
      if (num && stars === 0 && /star/i.test(raw)) continue;
      if (Number.isFinite(stars) && Number.isFinite(max) && stars >= 0 && max > 0 && stars <= max) {
        const fraction = stars / max;
        let band;
        // A printed percentage is already a score: honor it, letting the prose
        // move it at most PERCENT_BAND_HALF_WIDTH either way (owner decision
        // 2026-10-07). A star-sized band would throw that precision away (an
        // 80% could land anywhere in 71-90; a 70% could not land at 70).
        if (pct && /%/.test(raw)) band = { floor: Math.max(0, Math.round(stars) - PERCENT_BAND_HALF_WIDTH), ceiling: Math.min(100, Math.round(stars) + PERCENT_BAND_HALF_WIDTH) };
        else if (fraction >= 0.9) band = { floor: 91, ceiling: 100 };
        else if (fraction >= 0.7) band = { floor: 71, ceiling: 90 };
        else if (fraction >= 0.5) band = { floor: 51, ceiling: 70 };
        else if (fraction >= 0.3) band = { floor: 31, ceiling: 50 };
        else band = { floor: 0, ceiling: 30 };
        return {
          band: { fraction, floor: band.floor, ceiling: band.ceiling },
          starsRaw: raw,
          kind: 'star',
          // BRO-4499: a generic-pattern star the existing LLM read contradicts
          // must not pin a rescore to its band (Mincemeat's junk "1/5" -> 0-30).
          highReliability: isHighReliabilityStar(data)
            && !isUncorroboratedGenericStar(data, fraction * 100),
        };
      }
    }

    // Letter grade: longest-alternation first (`A-` doesn't truncate to `A`).
    const lg = raw.replace(/[\u2013\u2014\u2212]/g, '-').match(/(A\+|A-|B\+|B-|C\+|C-|D\+|D-|A|B|C|D|F)(?:\b|$)/);
    if (lg) {
      const grade = lg[1].toUpperCase();
      const range = LETTER_GRADE_BANDS[grade];
      if (range) {
        // fraction:-1 is a sentinel meaning "letter grade, no percentage available".
        // buildAnchoredBandBlock in config.ts handles this by omitting the percentage clause.
        return {
          band: { fraction: -1, floor: range[0], ceiling: range[1] },
          starsRaw: raw,
          kind: 'letter-grade',
          highReliability: isHighReliabilityStar(data) && letterGradeCredible(data, grade),
        };
      }
    }
  }

  return null;
}

/**
 * Decide whether a review should be scored via the V6 anchored-bands path.
 *
 * Rollout policy (Phase B):
 *   - Markets in ANCHORED_MARKETS (src/config/scoring.ts) → always anchored.
 *     2026-05-17: West End + Off-West-End.
 *     2026-07-20: Broadway + Off-Broadway added (NYC rollout).
 *   - All other markets → anchored only when ANCHORED_BANDS_PILOT=1 env flag.
 *
 * Deny-list safety (per memory/feedback_shows_json_category_at_schedule.md):
 *   - category === null / undefined / '' → REFUSED even with envFlag, because
 *     shows.json drift around schedule-time has left categories null in the
 *     past and we don't want a new show with null category to silently pick
 *     up anchored scoring.
 *
 * @param {{category: string|null|undefined, envFlag: boolean}} opts
 * @returns {boolean} true → use anchored V6 path
 */
// Module-level (not function-local) so tests/unit/anchored-markets-consistency.test.mjs
// can assert this mirror stays in sync with src/config/scoring.ts's
// ANCHORED_MARKETS instead of drifting silently (the same drift class
// tier-config-consistency.test.ts already guards for TIER_WEIGHTS).
// This module has zero TS-side imports by design — src/config/scoring.ts
// ANCHORED_MARKETS is the human-edited source of truth; we mirror it here.
// 2026-07-20: broadway + off-broadway added (NYC rollout).
const ANCHORED_MARKETS = new Set(['west-end', 'off-west-end', 'broadway', 'off-broadway']);

function shouldUseAnchoredMode({ category, envFlag }) {
  // Deny-list: missing category never auto-anchors, regardless of envFlag.
  if (category === null || category === undefined || category === '') {
    return false;
  }

  if (ANCHORED_MARKETS.has(category)) {
    return true;
  }

  // Outside ANCHORED_MARKETS, fall through to env flag.
  return envFlag === true;
}

module.exports = {
  gradeIsPraise,
  gradesInLetters,
  LOW_RELIABILITY_EXTRACTION,
  ANCHORED_MARKETS,
  GENERIC_PATTERN_STAR_SOURCES,
  isHighReliabilityStar,
  letterGradeCredible,
  falseLetterGrade,
  normGrade,
  ratingPrintedInText,
  adjudicationStandsAgainstRating,
  printedLetterGrades,
  isGenericPatternStar,
  isUncorroboratedGenericStar,
  adjudicationSidedWithStars,
  adjudicationContradictsRecordStar,
  adjudicationStarBasisGone,
  invalidateStarSidedAdjudication,
  detectBandFromReviewFile,
  shouldUseAnchoredMode,
};
