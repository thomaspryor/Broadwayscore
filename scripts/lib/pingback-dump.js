'use strict';
/**
 * pingback-dump.js (BRO-9281 follow-up, 2026-12-14): is a stored review body a list of WordPress comment/pingback
 * snippets ("<post title> […] <excerpt> […]") instead of the article?
 *
 * Found on the 14 held reviews the model vote split on: five Front Mezz Junkies files (The Crucible, War Paint,
 * Heisenberg, The Front Page, Noises Off) store only the blog's pingback list, never the review. The models then
 * disagreed because there is nothing to judge. A vote on such a body is wasted: it is held as "bad text" until a fresh
 * fetch stores a new body (the verdict is bound to the body, so a new body re-opens the question).
 *
 * Shape: many "[…]" markers, at least one per 1,000 characters, and no run of text between two markers long enough
 * to be an article (a real review followed by a pingback list keeps its long run and is NOT a dump).
 * Corpus dry run (2026-12-14, 76,048 bodies): 28 bodies carry 6+ markers at that density; 13 have no long run.
 * Pure: no fs, no process.
 */
const MARKER_RE = /\[(?:…|\.\.\.)\]/g;
const MIN_MARKERS = 6;
const MIN_MARKERS_PER_1K = 1;
const ARTICLE_RUN_CHARS = 1500;

/**
 * @param {string} text  the stored fullText
 * @returns {{dump:boolean, markers:number, longestRun:number}}
 */
function pingbackDump(text) {
  const t = typeof text === 'string' ? text : '';
  const parts = t.split(MARKER_RE);
  const markers = parts.length - 1;
  const longestRun = parts.reduce((m, p) => Math.max(m, p.trim().length), 0);
  const dense = t.length > 0 && markers / (t.length / 1000) >= MIN_MARKERS_PER_1K;
  return { dump: markers >= MIN_MARKERS && dense && longestRun < ARTICLE_RUN_CHARS, markers, longestRun };
}

module.exports = { pingbackDump, MIN_MARKERS, MIN_MARKERS_PER_1K, ARTICLE_RUN_CHARS };
