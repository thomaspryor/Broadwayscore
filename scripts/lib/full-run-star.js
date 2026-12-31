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

/** The scale is printed somewhere in what we store: "out of four", or stars followed by "/4". */
function printsScale(d, n) {
  const word = { 1: 'one', 2: 'two', 3: 'three', 4: 'four' }[n];
  const text = ['fullText', 'excerpt', 'bwwExcerpt', 'dtliExcerpt', 'showScoreExcerpt', 'playbillVerdictExcerpt'].map((k) => (d && d[k]) || '').join('\n');
  return new RegExp(`(?:\\bout\\s+of\\s+(?:${n}|${word})\\b|[*★⭐½\\d]\\s*/\\s*${n}(?![\\d/.]))`, 'i').test(text);
}

/**
 * PURE. The rating `raw` really is, when it is a full run of stars taken for a perfect score; else null.
 * @param {object} d the record  @param {*} raw the stored rating  @param {{source?: string, starScale?: number|null}} [o]
 */
function fullRunCorrection(d, raw, { source = null, starScale } = {}) {
  const m = typeof raw === 'string' ? raw.match(FULL_RUN_RE) : null;
  if (!m || m[1] !== m[2]) return null;
  const n = Number(m[1]);
  const scale = starScale !== undefined ? starScale : require('./score-parsers').getStarScaleForOutlet(d && d.outletId);
  if (scale === n || SCALE_READ_SOURCES.has(source) || printsScale(d, n)) return null;
  const max = scale && scale > n && scale <= 5 ? scale : 5;
  return `${m[1]}/${max} stars`;
}

/** Corrects the star fields of a record in place. Returns [{ field, from, to }]. */
function correctFullRuns(d) {
  if (!d || d._locked === true) return [];
  const fixes = [];
  for (const field of ['originalScore', 'originalRating', 'starRating', 'aggregatorStars']) {
    // originalScoreSource describes the outlet's own rating, never the stars a round-up relayed.
    const to = fullRunCorrection(d, d[field], { source: field === 'aggregatorStars' ? null : d.originalScoreSource });
    if (to) { fixes.push({ field, from: d[field], to }); d[field] = to; }
  }
  // The rating in use: correcting a round-up's copy beside a rating of the outlet's own changes no score.
  const inUse = d.originalScore != null && d.originalScore !== '' ? 'originalScore' : null;
  if (!fixes.length || (inUse && !fixes.some((f) => f.field === inUse))) return fixes;
  if (fixes.some((f) => f.field === 'originalScore')) {
    d.originalScoreCorrectedFrom = fixes.find((f) => f.field === 'originalScore').from;
    d.originalScoreNormalized = require('./score-parsers').parseOriginalScore(d.originalScore, d.outletId);
  }
  const why = `${fixes[0].from} was a full run of stars, not the scale; now ${fixes[0].to} (BRO-10359)`;
  require('./star-reliability').invalidateStarSidedAdjudication(d, why, { anySide: true });
  // A score read inside the false band goes with it.
  require('./rescore-flagging').queueRescoreForClearedRating(d, why);
  return fixes;
}

module.exports = { fullRunCorrection, correctFullRuns, SCALE_READ_SOURCES };
