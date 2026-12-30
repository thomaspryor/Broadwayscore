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
 * When the page is gone or shows no star, the models are asked whether the critic could have given this rating to this
 * text (settle-star-doubts.js reads needsVote below).
 */
const STAMP = 'unsourcedStarCheck';
const RETRY_MS = 30 * 86400000;
/** "3/5" and "60" are the same rating; half a star of five is 10 points. */
const SAME_WITHIN = 5;

const blank = (v) => v == null || String(v).trim() === '';

/** PURE. Is this a rating nobody can account for, on a page we could read? */
function isUnsourced(d, now = Date.now()) {
  if (!d || blank(d.originalScore) || !blank(d.originalScoreSource) || d._locked === true || d.humanReviewScore != null) return false;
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
const needsVote = (d) => readWithoutLuck(d) && d._locked !== true && d.humanReviewScore == null && !!d.fullText && !require('./star-doubt-settlement').starDoubtSettled(d);

/** PURE. `found` is what the outlet's own star reader took off the page (published-star-capture.js), or null. */
function decide(d, found) {
  // A reader known for false hits (a number in the page's css or script) proves nothing either way.
  if (!found || require('./star-reliability').LOW_RELIABILITY_EXTRACTION.has(found.source)) return { result: 'unread' };
  const stored = require('./score-parsers').parseOriginalScore(d.originalScore, d.outletId);
  if (!Number.isFinite(stored)) return { result: 'unread' };
  return Math.abs(stored - found.normalizedScore) <= SAME_WITHIN ? { result: 'confirmed', found } : { result: 'corrected', found };
}

/** Mutates and returns `d`. An unread page changes nothing but the date it was tried. */
function apply(d, v, now = Date.now()) {
  const at = new Date(now).toISOString();
  const from = d.originalScore;
  if (v.result === 'confirmed') d.originalScoreSource = v.found.source;
  if (v.result === 'corrected') {
    const why = `the page prints ${v.found.originalScore} (${v.found.source}); the stored ${from} had no source`;
    const r = require('./verified-original-score').applyVerifiedOriginalScore(d, v.found.originalScore, why);
    if (!r.ok) return Object.assign(d, { [STAMP]: { result: 'refused', reason: r.reason, rating: String(from), at } });
    // Read by code, not by a person: a later, better read of the page may still replace it.
    d.originalScoreSource = v.found.source;
    d.scoreSource = v.found.source;
    require('./rescore-flagging').markRescoreNeeded(d, 'unsourced-star-corrected', at, { requeue: true });
  }
  d[STAMP] = { result: v.result, ...(v.result === 'corrected' ? { from: String(from) } : {}), rating: String(d.originalScore), at };
  return d;
}

module.exports = { STAMP, RETRY_MS, isUnsourced, readWithoutLuck, needsVote, decide, apply };
