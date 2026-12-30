/**
 * BRO-10340: is a scoring-model phrase something the critic actually wrote?
 *
 * llmScore.keyPhrases / keyQuote come from the scorer's JSON answer, not from
 * a verbatim-checked extraction, so the model can write its own sentence
 * ("Tracy Letts and Amy Morton bring a raw, lived-in authenticity ..." on
 * EW's 2012 Virginia Woolf item, which says no such thing). The contiguity
 * layer in selectBestExcerpt only judges against a "trusted" body; on a
 * truncated, short or missing body the model's sentence shipped as the
 * critic's quote. This check needs no trusted body: any text the record holds
 * from the review (body or an aggregator's excerpt) counts as evidence, and a
 * phrase found in none of them is never published.
 *
 * Deliberately loose about HOW the words appear. Old print scans interleave
 * two columns, so the scorer's clean sentence is nowhere verbatim although
 * every word of it is there. In the 2026-12-30 corpus run a verbatim-only rule
 * changed 387 quotes, 303 of them phrases whose every telling word is on file,
 * often for scrambled scan text. Exact wording on a clean body stays the
 * contiguity layer's job.
 *
 * Pure (CLAUDE.md §15).
 */
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { decodeHtmlEntities } = require('./text-cleaning');
const { foldDiacritics } = require('./title-match');
const { fixMojibake } = require('./rebuild-helpers');

// Every record field that holds words from the review itself. Never the
// model's own output (llmScore.*), which would let a phrase ground itself.
const QUOTE_SOURCE_FIELDS = Object.freeze(['fullText', ...EXCERPT_FIELDS, 'outletStandfirst']);

// Share of the phrase's telling words that must sit close together in one
// source. Corpus, 2026-12-30: real phrases score 0.75-1.0 (the misses are scan
// typos), the scorer's inventions and other critics' reviews of the same show
// almost all score under 0.7.
const MIN_WORD_SHARE = 0.75;
const MIN_TELLING_WORDS = 3;
// "Close together": a stretch this many times the phrase's length (two
// interleaved columns double it).
const WINDOW_FACTOR = 4;

const fold = (s) => foldDiacritics(String(s)).toLowerCase().replace(/['\u2018\u2019\u201b]/g, '');
const wordsOf = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// Letters and digits only: quote marks, dashes, spacing, line-break hyphens,
// words a scan glued together and closing punctuation never decide it.
const squash = (s) => wordsOf(s).join('');

/** Are the quote's words, in order, in this text? An ellipsis or a [bracketed insertion] may skip words. */
function quoteInOrder(quote, text) {
  const parts = String(quote).split(/(?:\.\s*){3,}|\u2026|\[[^\]]*\]/).map(squash).filter(Boolean);
  if (!parts.length) return false;
  const hay = squash(text);
  let from = 0;
  for (const part of parts) {
    const at = hay.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}

/** Best share (0-1) of the quote's telling words found in one stretch of the text. */
function wordShareNearby(quote, text) {
  const words = wordsOf(quote);
  const telling = [...new Set(words.filter((w) => w.length >= 4 || w === 'not' || w === 'no'))];
  if (telling.length < MIN_TELLING_WORDS) return 0;
  const hay = wordsOf(text);
  const size = words.length * WINDOW_FACTOR;
  const step = Math.max(1, Math.floor(words.length / 3));
  let best = 0;
  for (let i = 0; i === 0 || i < hay.length; i += step) {
    const stretch = hay.slice(i, i + size).join('');
    best = Math.max(best, telling.filter((w) => stretch.includes(w)).length / telling.length);
    if (best === 1) break;
  }
  return best;
}

// Newsday and Chicago Tribune hide the subscriber part of a page by moving
// every letter one place on ("uif qmbz" is "the play"). The scorer reads
// through it, so its phrase is real although the stored body looks like noise.
const SHIFTED_TEXT_RE = /\b(?:uif|boe|xjui)\b/i;
const unshiftLetters = (s) => s.replace(/[a-z]/gi, (c) => (c === 'a' ? 'z' : c === 'A' ? 'Z' : String.fromCharCode(c.charCodeAt(0) - 1)));

/**
 * May this scoring-model phrase be published as the critic's words?
 *
 * @param {string} quote  cleaned keyPhrase / keyQuote
 * @param {object} data   review-texts record
 * @returns {boolean} false when no text on the record supports it (or it has no text)
 */
function isLlmQuoteGrounded(quote, data) {
  if (typeof quote !== 'string' || !quote.trim() || !data) return false;
  const sources = QUOTE_SOURCE_FIELDS.map((f) => data[f]).filter((t) => typeof t === 'string' && t.trim())
    .map((t) => fixMojibake(decodeHtmlEntities(t)));
  sources.push(...sources.filter((t) => SHIFTED_TEXT_RE.test(t)).map(unshiftLetters));
  return sources.some((t) => quoteInOrder(quote, t))
    || sources.some((t) => wordShareNearby(quote, t) >= MIN_WORD_SHARE);
}

module.exports = { isLlmQuoteGrounded, wordShareNearby, QUOTE_SOURCE_FIELDS, MIN_WORD_SHARE };
