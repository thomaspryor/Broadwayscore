'use strict';
/**
 * page-critic-mismatch.js (BRO-10066): is the page at a review's url somebody else's review?
 *
 * Theatre Record files carry a print review's text and no url; the url is searched for later. When two papers share
 * a site (Daily and Sunday Express, The Times and Sunday Times) the search can return the sister paper's review, and
 * the star read off that page then replaced this critic's score: Neil Norman's mixed Kite Runner showed 100 because
 * the page was Michael Arditti's 5/5. Three Sunday Times reviews carried a Times critic's 4/5 the same way.
 *
 * Refuse only when BOTH hold, since a missing star is cheap and a wrong refusal is not noticed:
 *  - the page's structured data names one or more people, and none of them is the credited critic;
 *  - the stored text is not the page's text (a wrongly credited file whose text IS the page keeps its star).
 */
const { sameCritic, isPlaceholderName } = require('./printed-byline-conflict');
const { isPlausiblePersonName } = require('./byline-recovery');
const { extractAuthorSignals } = require('./byline-evidence');

// Desk accounts ("Culture Staff", "Daily Express newspaper") say nothing about who wrote the review.
const DESK_RE = /\b(?:staff|newspaper|desk|team|editors?|reporters?|correspondents?|news|online|critics?|express|times|mail|standard|guardian|telegraph)\b/i;
const SAME_TEXT_MIN = 0.6;

const letters = (s) => String(s || '').normalize('NFD').replace(/[^A-Za-z]/g, '').toLowerCase();

/** People named as author in the page's JSON-LD. */
function pageAuthors(html) {
  return extractAuthorSignals(html).filter((s) => s.startsWith('jsonld: ')).map((s) => s.slice(8).trim())
    .filter((n) => !DESK_RE.test(n) && isPlausiblePersonName(n));
}

/**
 * Share of the page's words (4+ letters) that the stored text also has; 0 when either is empty. A stored text that is
 * a cut of a longer page is measured on its own words instead. Two critics on one show share 0.28 of the shorter
 * text on average and 0.47 at the 99th percentile (31,364 pairs, Dec 2026), so 0.6 separates them.
 */
function sharedWordShare(pageText, storedText) {
  const words = (t) => new Set(String(t || '').toLowerCase().match(/[a-z]{4,}/g) || []);
  const page = words(pageText);
  const stored = words(storedText);
  if (!page.size || !stored.size) return 0;
  let n = 0;
  for (const w of page) if (stored.has(w)) n++;
  return n / (stored.size >= 40 ? Math.min(page.size, stored.size) : page.size);
}

/**
 * @param {{criticName?: string, fullText?: string}} data the review record
 * @param {string} html the page fetched from its url
 * @param {string} [pageText] the article text read from that page ('' when walled); read here when omitted
 */
function pageIsAnotherCriticsReview(data, html, pageText) {
  const critic = data && data.criticName;
  if (isPlaceholderName(critic) || !html) return false;
  const authors = pageAuthors(html);
  // "MarkShenton": a byline scraped without its space is the same person.
  if (!authors.length || authors.some((a) => sameCritic(a, critic) || letters(a) === letters(critic))) return false;
  // A one-word credit ("Letts") is too weak to contradict anyone.
  if (!/\S\s+\S/.test(String(critic).trim()) && !/[a-z][A-Z]/.test(critic)) return false;
  const text = pageText != null ? pageText : require('./article-extractor').extractArticleTextFromUrl(html, data.url || '', critic);
  return sharedWordShare(text, data.fullText) < SAME_TEXT_MIN;
}

module.exports = { pageIsAnotherCriticsReview, pageAuthors, sharedWordShare };
