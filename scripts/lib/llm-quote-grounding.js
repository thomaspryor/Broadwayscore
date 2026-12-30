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

// Share of the phrase's telling words (4+ letters) that must sit close
// together in one source. The misses real phrases have are scan typos.
const MIN_WORD_SHARE = 0.75;
const MIN_TELLING_WORDS = 3;
// "Close together": a stretch this many times the phrase's length (two
// interleaved columns double it).
const WINDOW_FACTOR = 4;
// Words this long may also match inside words a scan glued or split.
const LONG_WORD = 7;
// How many words before a word a "not" still applies to it ("not quite the triumph").
const NEGATION_REACH = 3;

const fold = (s) => foldDiacritics(String(s)).toLowerCase().replace(/['`\u00b4\u2018\u2019\u201b\u02bc]/g, '');
const wordsOf = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
// After fold(), "isn't" is "isnt".
const NEGATION_RE = /^(?:not|no|never|cannot|(?:is|are|was|were|do|does|did|has|have|had|ca|wo|would|could|should|might|must|need|ai)nt)$/;
const GLUED_NEGATION_RE = /(?:not|never)$/;
const isNegation = (w) => NEGATION_RE.test(w);

/**
 * Are the quote's words, in order, in this text? Compared as one run of
 * letters and digits, so quote marks, dashes, spacing, line-break hyphens and
 * glued words never decide it. An ellipsis or a [bracketed insertion] may skip
 * words, but not a "not" right before the words it resumes on.
 */
function quoteInOrder(quote, text) {
  const parts = String(quote).split(/(?:\.\s*){3,}|\u2026|\[[^\]]*\]/).map((p) => wordsOf(p)).filter((p) => p.length);
  if (!parts.length) return false;
  const words = wordsOf(text);
  const hay = words.join('');
  let from = 0;
  for (const part of parts) {
    const run = part.join('');
    let at = hay.indexOf(run, from);
    while (at !== -1 && from > 0 && skipsNegation(words, from, at)) at = hay.indexOf(run, at + 1);
    if (at === -1) return false;
    from = at + run.length;
  }
  return true;
}

/** Does the skipped part of the text (character offsets from..to in the joined words) end on a negation? */
function skipsNegation(words, from, to) {
  const skipped = [];
  let pos = 0;
  for (const w of words) {
    if (pos >= to) break;
    if (pos >= from) skipped.push(w);
    pos += w.length;
  }
  return skipped.slice(-NEGATION_REACH).some(isNegation);
}

const isTelling = (w) => w.length >= 4 && !isNegation(w);

/** Is the word at `i` under a "not": one within NEGATION_REACH words before it, or further back with only small words between? */
function isNegatedAt(words, i) {
  for (let j = i - 1, onlySmall = true; j >= 0 && (onlySmall || i - j <= NEGATION_REACH); j--) {
    if (isNegation(words[j])) return true;
    if (isTelling(words[j])) onlySmall = false;
  }
  return false;
}

/**
 * Best share (0-1) of the quote's telling words found in one stretch of the
 * text. 0 for a stretch where a matched word is negated in one and not in the
 * other. Judged word by word, not by counting: in a scan the neighbouring
 * column brings its own "not"s.
 */
function wordShareNearby(quote, text) {
  const words = wordsOf(quote);
  const telling = new Map(); // word -> the negation states it has in the quote
  words.forEach((w, i) => { if (isTelling(w)) telling.set(w, (telling.get(w) || new Set()).add(isNegatedAt(words, i))); });
  if (telling.size < MIN_TELLING_WORDS) return 0;
  const hay = wordsOf(text);
  const size = words.length * WINDOW_FACTOR;
  const step = Math.max(1, Math.floor(words.length / 3));
  let best = 0;
  for (let i = 0; i === 0 || i < hay.length; i += step) {
    best = Math.max(best, stretchShare(telling, hay, i, Math.min(hay.length, i + size)));
    if (best === 1) break;
  }
  return best;
}

// Negation is read from the whole text, so a "not" just before the stretch still counts.
function stretchShare(telling, hay, start, end) {
  let joined = null;
  let found = 0;
  for (const [word, states] of telling) {
    const at = [];
    for (let i = start; i < end; i++) if (hay[i] === word) at.push(isNegatedAt(hay, i));
    if (!at.length && word.length >= LONG_WORD) {
      // Scan glue ("magnificentand") or a line-break split ("magni ficent"), never the word's own opposite ("unimpressive").
      const inside = new RegExp(`(?<!un|in|im|ir|il|dis|non)${word}`, 'u');
      for (let i = start; i < end; i++) {
        if (inside.test(hay[i])) at.push(GLUED_NEGATION_RE.test(hay[i].slice(0, hay[i].indexOf(word))) || isNegatedAt(hay, i));
      }
      if (!at.length) {
        joined ??= hay.slice(start, end).join('');
        if (inside.test(joined)) { found++; continue; }
      }
    }
    if (!at.length) {
      // Just outside the stretch with the opposite "not" is a reversal too, not merely a missing word.
      const near = [];
      const margin = end - start;
      for (let i = Math.max(0, start - margin); i < Math.min(hay.length, end + margin); i++) if (hay[i] === word) near.push(isNegatedAt(hay, i));
      if (near.length && ![...states].every((s) => near.includes(s))) return 0;
      continue;
    }
    if (![...states].every((s) => at.includes(s))) return 0;
    found++;
  }
  return found / telling.size;
}

// Newsday and Chicago Tribune hide the subscriber part of a page by moving
// every letter one place on ("uif qmbz" is "the play"). The scorer reads
// through it, so its phrase is real although the stored body looks like noise.
const SHIFTED_TEXT_RE = /\b(?:uif|boe|xjui)\b/i;
const unshiftLetters = (s) => s.replace(/[a-z]/gi, (c) => (c === 'a' ? 'z' : c === 'A' ? 'Z' : String.fromCharCode(c.charCodeAt(0) - 1)));

/**
 * Is the stored body unsafe to cut a sentence from: a Theatre Record print
 * scan never replaced by a page fetch, or a letter-shifted subscriber body?
 * Judged by where the text came from. A scan that reads across two columns has
 * ordinary words and punctuation, so no text pattern tells it from clean prose.
 */
function isScrambledBody(data) {
  if (!data || typeof data.fullText !== 'string' || !data.fullText) return false;
  if (SHIFTED_TEXT_RE.test(data.fullText)) return true;
  return Boolean(data.source === 'theatre-record' || data.theatreRecordUrl) && !data.fetchMethod && !data.sourceMethod;
}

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

module.exports = { isLlmQuoteGrounded, isScrambledBody, wordShareNearby, QUOTE_SOURCE_FIELDS, MIN_WORD_SHARE };
