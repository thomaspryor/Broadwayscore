'use strict';
/**
 * full-run-star.js (BRO-10359): "★★★" on a page shows three stars and says nothing about the scale. Read as "3/3 stars"
 * it is a perfect score: the Sun-Times's three stars (of four) for the Miss Saigon tour published as 100, and four stars
 * from London Living Large (of five) as 93. The star readers were fixed one by one since May 2026; this is the one check
 * every save goes through, whichever reader, model or round-up produced the string.
 */
const FULL_RUN_RE = /^\s*([1-4](?:\.5)?)\s*(?:\/|out of)\s*([1-4](?:\.5)?)\s*(?:stars?)?\s*$/i;
/** These took the scale off the page itself: two agreeing models or a person, structured data, a printed "4/4". */
const SCALE_READ_SOURCES = new Set(['page-rating-vote', 'manual-verified', 'json-ld', 'numeric-stars', 'word-stars', 'text-footer-corrected']);

/** The stored text prints this very rating with its scale: "four stars out of four", or stars followed by "/4". */
function printsScale(d, n) {
  if (!Number.isInteger(n)) return false; // nobody rates out of 2.5
  const num = `(?:${n}|${{ 1: 'one', 2: 'two', 3: 'three', 4: 'four' }[n]})`;
  const text = ['fullText', 'excerpt', ...require('./excerpt-fields').EXCERPT_FIELDS].map((k) => (d && d[k]) || '').join('\n');
  // The stars must stand beside the scale: "three out of four sisters", "a 3/4 thrust stage" and "4/4 time" are prose.
  return new RegExp(`(?:\\b${num}[\\s-]+stars?|(?<![*★⭐])[*★⭐]{${n}})[\\s(]*(?:out\\s+of|/)\\s*${num}\\b(?!/)|${num}\\s+out\\s+of\\s+${num}\\s+stars?\\b`, 'i').test(text);
}

/**
 * PURE. The rating `raw` really is, when it is a full run of stars taken for a perfect score; else null.
 * @param {object} d the record  @param {*} raw the stored rating  @param {{source?: string, starScale?: number|null}} [o]
 */
function fullRunCorrection(d, raw, { source = null, starScale } = {}) {
  const m = typeof raw === 'string' ? raw.match(FULL_RUN_RE) : null;
  if (!m || m[1] !== m[2]) return null;
  const n = Number(m[1]);
  // The outlet's key printed under this very review beats its scale today (Bloomberg gave four stars until 2012, BRO-8350).
  const { starKeyScale, keyText } = require('./printed-star-scale');
  const key = starKeyScale(keyText(d));
  const scale = key && key >= n ? key : starScale !== undefined ? starScale : require('./score-parsers').getStarScaleForOutlet(d && d.outletId);
  if (scale === n || SCALE_READ_SOURCES.has(source) || (!scale && printsScale(d, n))) return null; // a registered scale beats the prose
  const max = scale && scale > n && scale <= 5 ? scale : 5;
  return `${m[1]}/${max} stars`;
}

const STAR_FIELDS = ['originalScore', 'originalRating', 'starRating', 'aggregatorStars'];

/**
 * Corrects the star fields of a record in place. Returns [{ field, from, to }]. `readDisk` returns the stored copy: a
 * writer that brings the same false run back over a row already put right must not buy a second scoring.
 */
function correctFullRuns(d, { readDisk = null } = {}) {
  if (!d || d._locked === true || !STAR_FIELDS.some((f) => typeof d[f] === 'string' && FULL_RUN_RE.test(d[f]))) return [];
  const { detectBandFromReviewFile, invalidateStarSidedAdjudication } = require('./star-reliability');
  const bandOf = () => JSON.stringify((detectBandFromReviewFile(d) || {}).band || null);
  const before = bandOf();
  const fixes = [];
  for (const field of STAR_FIELDS) {
    // originalScoreSource describes the outlet's own rating, never the stars a round-up relayed.
    const to = fullRunCorrection(d, d[field], { source: field === 'aggregatorStars' ? null : d.originalScoreSource });
    if (to) { fixes.push({ field, from: d[field], to }); d[field] = to; }
  }
  if (fixes.some((f) => f.field === 'originalScore')) {
    d.originalScoreCorrectedFrom = fixes.find((f) => f.field === 'originalScore').from;
    d.originalScoreNormalized = require('./score-parsers').parseOriginalScore(d.originalScore, d.outletId);
  }
  // Older rows kept the false 100 of a relayed star here, with no rating of the outlet's own.
  const relayed = fixes.find((f) => f.field === 'aggregatorStars');
  if (relayed && !d.originalScore && d.originalScoreNormalized === 100) d.originalScoreNormalized = null;
  // Correcting a round-up's copy beside a rating of the outlet's own moves no band, so no score is asked again.
  if (!fixes.length || bandOf() === before) return fixes;
  const disk = readDisk && readDisk();
  if (disk && fixes.every((f) => disk[f.field] === f.to)) return fixes;
  const why = `${fixes[0].from} was a full run of stars, not the scale; now ${fixes[0].to} (BRO-10359)`;
  invalidateStarSidedAdjudication(d, why, { anySide: true });
  // A score read inside the false band goes with it.
  require('./rescore-flagging').queueRescoreForClearedRating(d, why);
  return fixes;
}

module.exports = { fullRunCorrection, correctFullRuns, SCALE_READ_SOURCES };
