'use strict';
/**
 * BRO-8600: deterministic structural check for multi-item guides ("25 things to
 * do this week") that an LLM verifier read as a review because the 2-line show
 * blurb sounds opinionated. Pure function; no I/O.
 *
 * Signal: an in-order numbered sequence 1..N (N >= MIN_ITEMS) of item headings
 * ("12. See Foo", also glued to a preceding section label "Music1. See ..."),
 * AND the show title occupies a small share of the text (blurb, not subject).
 *
 * A/B (CLAUDE.md §13; no prompt change, so a corpus scan not a rescore), 2026-12-01 over 74,437
 * review-texts files: 5 flagged, all non-reviews (this Vulture guide, a Sierz list, a TheaterMania
 * Q&A, a Culture Sauce year-end list, a Chicago Stage Screen list); 0 genuine reviews flagged.
 * Kept: Wicked tour review with a 10-song sidebar (1,232 chars/item). Gated by tests/unit/listicle-detector.test.mjs.
 */

const MIN_ITEMS = 8;
const MAX_SHOW_MENTIONS = 4;
// A review with a short numbered sidebar (Wicked tour: 10 song picks in 12k chars) is not a
// guide; in a guide the items ARE the article, so chars per item stay small.
const MAX_CHARS_PER_ITEM = 800;

function _norm(s) {
  return String(s || '').toLowerCase().replace(/[’']/g, "'");
}

/** Longest in-order run 1,2,3,... of "N. Capital" markers; returns the max N reached. */
function countNumberedItems(text) {
  const re = /(\d{1,2})\.\s?(?=[A-Z“"'])/g;
  let next = 1;
  let m;
  while ((m = re.exec(text))) {
    // Ignore decimals / mid-number ("3.5. A") and sentence-final numbers in prose by requiring
    // the char before the digits not to be a digit or period.
    const prev = text[m.index - 1];
    if (prev && /[\d.]/.test(prev)) continue;
    if (Number(m[1]) === next) next++;
  }
  return next - 1;
}

function countMentions(text, titles) {
  const t = _norm(text);
  let n = 0;
  for (const title of titles) {
    const k = _norm(title).trim();
    if (k.length < 3) continue;
    n += t.split(k).length - 1;
  }
  return n;
}

/**
 * @param {string} text
 * @param {{showTitle?: string, akaTitles?: string[]}} [opts]
 * @returns {{isListicle: boolean, items: number, showMentions: number, reason: string}}
 */
function detectListicle(text, opts = {}) {
  const body = String(text || '');
  const items = countNumberedItems(body);
  const titles = [opts.showTitle, ...(opts.akaTitles || [])].filter(Boolean);
  const showMentions = titles.length ? countMentions(body, titles) : 0;
  const charsPerItem = items ? body.length / items : Infinity;
  // No usable title => mention share is unknowable; never flag on item count alone.
  const hasTitle = titles.some(t => String(t).trim().length >= 3);
  const isListicle = hasTitle && items >= MIN_ITEMS && showMentions <= MAX_SHOW_MENTIONS && charsPerItem <= MAX_CHARS_PER_ITEM;
  return {
    isListicle,
    items,
    showMentions,
    reason: isListicle
      ? `${items} sequentially numbered items with ${showMentions} mention(s) of the show: multi-item guide, not a review`
      : '',
  };
}

module.exports = { detectListicle, countNumberedItems, MIN_ITEMS, MAX_SHOW_MENTIONS, MAX_CHARS_PER_ITEM };
