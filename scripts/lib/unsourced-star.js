'use strict';
/**
 * unsourced-star.js (BRO-10359): a stored rating with no record of where it came from is checked against the review's
 * own page.
 *
 * Until spring 2026 collectors stored ratings without originalScoreSource, some of them an aggregator's own number
 * ("60" for a review Time Out gave 4 stars) or a misread archive page ("1/5" for War Horse). The score is written inside
 * the star's band, so it agrees with the wrong star and star-score-mismatch.js never sees it: on 2026-12-30, 22 of 180
 * such Time Out numbers were a star off. Every rating stored since carries its source, so this list only gets shorter.
 *
 * A letter grade from an outlet that never gives letters (falseLetterGrade) is not a rating at all, whatever its source
 * says: the page's own star replaces it, and when the page shows none it is cleared.
 *
 * When the page is gone or shows no star, the models are asked whether the critic could have given this rating to this
 * text (settle-star-doubts.js reads needsVote below).
 */
const STAMP = 'unsourcedStarCheck';
const RETRY_MS = 30 * 86400000;
/** "3/5" and "60" are the same rating; half a star of five is 10 points. */
const SAME_WITHIN = 5;

const blank = (v) => v == null || String(v).trim() === '';
/** The rating the record goes by: originalScore, or the older originalRating when that is empty. */
const rating = (d) => (blank(d.originalScore) ? d.originalRating : d.originalScore);
/** The stored letter nobody gave, unless the review's own page was seen to print it. */
const falseLetter = (d) => {
  const letter = require('./star-reliability').falseLetterGrade(d);
  return letter && d[STAMP] && d[STAMP].result === 'confirmed' && d[STAMP].rating === letter ? null : letter;
};

/** PURE. The star the stored text prints beside a letter nobody gave, or undefined (for a page that can't be opened). */
const starInText = (d, show) => (falseLetter(d) && d.fullText && require('./score-extractors').extractScore('', d.fullText, d.outletId, show && show.title)) || undefined;

/** PURE. Is this a rating nobody can account for, on a page we could read? */
function isUnsourced(d, now = Date.now()) {
  if (!d || d._locked === true || d.humanReviewScore != null) return false;
  // Only a letter verdict (letter: true) makes a letter wait: the star check before BRO-10359 stamped letters "unread" too.
  if (falseLetter(d)) return !(d[STAMP] && d[STAMP].letter && d[STAMP].rating === String(rating(d)) && now - Date.parse(d[STAMP].at) < RETRY_MS);
  if (blank(d.originalScore) || !blank(d.originalScoreSource)) return false;
  if (!/^https?:/.test(d.url || '')) return false;
  const s = d[STAMP];
  return !(s && s.rating === String(d.originalScore) && now - Date.parse(s.at) < RETRY_MS);
}

/** PURE. Its page was tried and shows no star, for the rating stored now. */
function readWithoutLuck(d) {
  const s = d && d[STAMP];
  return !!s && s.result === 'unread' && s.rating === String(d.originalScore) && blank(d.originalScoreSource);
}

/** PURE. Nothing but the text is left to judge this rating by, and no vote has settled it yet. */
const needsVote = (d) => readWithoutLuck(d) && !falseLetter(d) && d._locked !== true && d.humanReviewScore == null && !!d.fullText && !require('./star-doubt-settlement').starDoubtSettled(d);

/**
 * PURE. How likely this rating is wrong, 0 to 100, so the most doubtful one is voted on first: its distance from the
 * readings taken before the score was bound to it. Without one, a pan or a rave outranks a middling star.
 */
function doubt(d) {
  const stored = require('./score-parsers').parseOriginalScore(d.originalScore, d.outletId);
  if (!Number.isFinite(stored)) return 0;
  const earlier = [d.previousLlmScore, d.bwwScore != null && d.bwwScore !== '' ? Number(d.bwwScore) * 10 : null].filter(Number.isFinite);
  return earlier.length ? Math.max(...earlier.map((s) => Math.abs(s - stored))) : Math.abs(stored - 65) / 3;
}

/**
 * PURE. `found` is what the outlet's own star reader took off the page (published-star-capture.js), null when it shows
 * none, undefined when the page could not be opened.
 */
function decide(d, found) {
  // A reader known for false hits (a number in the page's css or script) proves nothing either way.
  if (found && require('./star-reliability').LOW_RELIABILITY_EXTRACTION.has(found.source)) found = null;
  const letter = falseLetter(d);
  const { normGrade } = require('./star-reliability');
  if (letter && found && normGrade(found.originalScore) === normGrade(letter)) return { result: 'confirmed', found };
  const printed = letter ? [...new Set(require('./star-reliability').printedLetterGrades(d))] : [];
  // CBS and BS on Arts print "Grade: B+" and "Rating: A-", stored as B and A: the text itself has the right one.
  if (printed.length === 1) return { result: 'corrected', found: { originalScore: printed[0], source: 'letter-grade' } };
  if (letter && found && !/^[A-F]/.test(String(found.originalScore))) return { result: 'corrected', found };
  // Without the page, only a complete text proves that no grade is printed.
  if (letter) return found === undefined && !(d.fullText && d.contentTier === 'complete') ? { result: 'unread' } : { result: 'cleared' };
  if (!found) return { result: 'unread' };
  const stored = require('./score-parsers').parseOriginalScore(d.originalScore, d.outletId);
  if (!Number.isFinite(stored)) return { result: 'unread' };
  return Math.abs(stored - found.normalizedScore) <= SAME_WITHIN ? { result: 'confirmed', found } : { result: 'corrected', found };
}

/** Mutates and returns `d`. An unread page changes nothing but the date it was tried. */
function apply(d, v, now = Date.now()) {
  const at = new Date(now).toISOString();
  const from = rating(d);
  const letterStamp = falseLetter(d) ? { letter: true } : {};
  if (v.result === 'cleared') {
    const why = `${d.outletId} gives no letter grades and neither the text nor the page prints ${from} (BRO-10359)`;
    require('./verified-original-score').applyVerifiedOriginalScore(d, null, why);
    // It queues the re-score only for a rating held in originalScore; one held in originalRating bound the score too.
    require('./rescore-flagging').queueRescoreForClearedRating(d, why);
    d.originalScoreCorrectedFrom = from;
  }
  if (v.result === 'confirmed') d.originalScoreSource = v.found.source;
  if (v.result === 'corrected') {
    const why = `the page prints ${v.found.originalScore} (${v.found.source}); the stored ${from} had no source`;
    const { applyVerifiedOriginalScore } = require('./verified-original-score');
    // A letter does not parse as a score for an outlet outside the letter-grade list, so it is stored as printed.
    const letter = /^[A-F]/.test(String(v.found.originalScore));
    const r = applyVerifiedOriginalScore(d, letter ? null : v.found.originalScore, why);
    if (letter) Object.assign(d, { originalScore: v.found.originalScore, originalScoreCleared: false, originalScoreClearedReason: null });
    if (!r.ok) return Object.assign(d, { [STAMP]: { result: 'refused', reason: r.reason, rating: String(from), ...letterStamp, at } });
    // Read by code, not by a person: a later, better read of the page may still replace it.
    d.originalScoreSource = v.found.source;
    d.scoreSource = v.found.source;
    require('./rescore-flagging').markRescoreNeeded(d, 'unsourced-star-corrected', at, { requeue: true });
  }
  d[STAMP] = { result: v.result, ...(v.result === 'corrected' || v.result === 'cleared' ? { from: String(from) } : {}), rating: String(rating(d)), ...letterStamp, at };
  return d;
}

module.exports = { STAMP, RETRY_MS, starInText, isUnsourced, readWithoutLuck, needsVote, doubt, decide, apply };
