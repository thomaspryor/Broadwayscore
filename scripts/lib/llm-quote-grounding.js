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
const { fixMojibake, cleanExcerpt } = require('./rebuild-helpers');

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
// After fold(), "isn't" is "isnt". "nt" alone is a scan's "is n't".
const NEGATION_RE = /^(?:not|no|nor|neither|never|hardly|without|cannot|nt|(?:is|are|was|were|do|does|did|has|have|had|ca|wo|would|could|should|might|must|need|ai)nt)$/;
const GLUED_NEGATION_RE = /(?:not|never|neither|hardly|without)$/;
const isNegation = (w) => NEGATION_RE.test(w);
const isTelling = (w) => w.length >= 4 && !isNegation(w);

// Where a "not" stops reaching: a sentence end, a blank line, or a comma, colon, dash or bracket ("doesn't succeed, Baker's flair is ...").
const CLAUSE_END_RE = /(?<=[.!?]["'\u2019\u201d)]*)\s+|\n\s*\n|\.{3}|\u2026|[,;:()\u2013\u2014]|\s--?\s/;
// "not, alas, a triumph" and "not - or not yet - a triumph" are one clause all the same.
const NEGATED_ASIDE_RE = /\b(not|never|hardly|[a-z]+n['\u2019]t)\s*[,(\u2013\u2014-]\s*((?:[\p{L}'\u2019]+\s+){0,3}[\p{L}'\u2019]+)\s*[,)\u2013\u2014-]/giu;

// "There is no doubt that it is a triumph" does not deny the triumph.
const AFFIRMING_NO_RE = /\bno (doubt(?:ing)?|question|denying|wonder)\b/gi;

/** The text's words, the set of indexes that open a clause, and each word's offset in the joined letters. */
function readText(text) {
  const words = [];
  const opens = new Set();
  const offsets = [];
  let pos = 0;
  for (const clause of String(text).replace(AFFIRMING_NO_RE, '$1').replace(NEGATED_ASIDE_RE, '$1 $2 ').split(CLAUSE_END_RE)) {
    opens.add(words.length);
    for (const w of wordsOf(clause)) { offsets.push(pos); words.push(w); pos += w.length; }
  }
  return { words, opens, offsets, joined: words.join('') };
}

/** Is there a negation at `j`, whole or split in two by a scan ("n ot")? */
function negationAt(words, j) {
  return isNegation(words[j]) || (j > 0 && words[j].length < 4 && words[j - 1].length < 4 && /^(?:not|never)$/.test(words[j - 1] + words[j]));
}

/** Is the word at `i` under a "not" in its own clause: one within NEGATION_REACH words before it, or further back with only small words between? */
function isNegatedAt({ words, opens }, i) {
  for (let j = i, onlySmall = true; j > 0 && !opens.has(j) && (onlySmall || i - j < NEGATION_REACH);) {
    j--;
    if (negationAt(words, j)) return true;
    if (isTelling(words[j])) onlySmall = false;
  }
  return false;
}

/**
 * Are the quote's words, in order, in this text? Compared as one run of
 * letters and digits, so quote marks, dashes, spacing, line-break hyphens and
 * glued words never decide it. Each run starts on a word of the text and never
 * right after a "not" it leaves out. An ellipsis or a [bracketed insertion]
 * may skip words.
 */
function quoteInOrder(quote, source) {
  const parts = String(quote).split(/(?:\.\s*){3,}|\u2026|\[[^\]]*\]/).map((p) => wordsOf(p).join('')).filter(Boolean);
  if (!parts.length) return false;
  const wordAt = new Map(source.offsets.map((offset, i) => [offset, i]));
  let from = 0;
  for (const run of parts) {
    let at = source.joined.indexOf(run, from);
    while (at !== -1 && (!wordAt.has(at) || isNegatedAt(source, wordAt.get(at)))) at = source.joined.indexOf(run, at + 1);
    if (at === -1) return false;
    from = at + run.length;
  }
  return true;
}

/**
 * Best share (0-1) of the quote's telling words found in one stretch of the
 * text. 0 for a stretch where a matched word is negated in one and not in the
 * other. Judged word by word, not by counting: in a scan the neighbouring
 * column brings its own "not"s.
 */
function wordShareNearby(quote, text) {
  return shareIn(quote, readText(text));
}

function shareIn(quote, source) {
  const read = readText(quote);
  const { words } = read;
  const telling = new Map(); // word -> the negation states it has in the quote
  words.forEach((w, i) => { if (isTelling(w)) telling.set(w, (telling.get(w) || new Set()).add(isNegatedAt(read, i))); });
  if (telling.size < MIN_TELLING_WORDS) return 0;
  const hay = source.words;
  const size = words.length * WINDOW_FACTOR;
  const step = Math.max(1, Math.floor(words.length / 3));
  let best = 0;
  for (let i = 0; i === 0 || i < hay.length; i += step) {
    best = Math.max(best, stretchShare(telling, source, i, Math.min(hay.length, i + size)));
    if (best === 1) break;
  }
  return best;
}

// Negation is read from the whole text, so a "not" just before the stretch still counts.
function stretchShare(telling, source, start, end) {
  const { words: hay, joined, offsets } = source;
  let found = 0;
  for (const [word, states] of telling) {
    const at = [];
    for (let i = start; i < end; i++) if (hay[i] === word) at.push(isNegatedAt(source, i));
    if (!at.length && word.length >= LONG_WORD) {
      // Scan glue ("magnificentand") or a line-break split ("magni ficent"), never the word's own opposite ("unimpressive").
      const inside = new RegExp(`(?<!un|in|im|ir|il|dis|non)${word}`, 'u');
      for (let i = start; i < end; i++) {
        if (inside.test(hay[i])) at.push(GLUED_NEGATION_RE.test(hay[i].slice(0, hay[i].indexOf(word))) || isNegatedAt(source, i));
      }
      if (!at.length) {
        const letters = joined.slice(offsets[start], end < hay.length ? offsets[end] : undefined);
        const m = inside.exec(letters);
        // Split across words: judge it at the word its first letters are in.
        if (m) at.push(isNegatedAt(source, offsets.findLastIndex((o) => o <= offsets[start] + m.index)));
      }
    }
    if (!at.length) {
      // Just outside the stretch with the opposite "not" is a reversal too, not merely a missing word.
      const near = [];
      const margin = end - start;
      for (let i = Math.max(0, start - margin); i < Math.min(hay.length, end + margin); i++) if (hay[i] === word) near.push(isNegatedAt(source, i));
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
// "boe" ("and") is also a surname, so it only counts next to another marker.
const SHIFTED_TEXT_RE = /\b(?:uif|xjui|boe\s+(?:pg|jt|gps|uibu)|(?:pg|jt|gps|uibu)\s+boe)\b/i;
const isShiftedText = (t) => SHIFTED_TEXT_RE.test(t);
const unshiftLetters = (s) => s.replace(/[a-z]/gi, (c) => (c === 'a' ? 'z' : c === 'A' ? 'Z' : String.fromCharCode(c.charCodeAt(0) - 1)));

// A shift can begin mid-sentence before its first marker. Only complete
// sentences before that sentence are candidates for readable raw evidence.
// Decoded evidence is checked separately, never joined to the raw opening.
function groundedInShiftedBody(quote, body) {
  if (isShiftedText(quote)) return false;
  const text = fixMojibake(decodeHtmlEntities(body));
  const marker = SHIFTED_TEXT_RE.exec(text);
  if (!marker) return false;
  const before = text.slice(0, marker.index);
  const boundaries = [...before.matchAll(/[.!?]["'\u2019\u201d)]*\s+|\n\s*\n/g)];
  const last = boundaries.at(-1);
  const opening = last ? before.slice(0, last.index + last[0].length) : '';
  return [unshiftLetters(text), opening].some((source) => quoteInOrder(quote, readText(source)));
}

/**
 * Is the stored body unsafe to cut a sentence from: a letter-shifted
 * subscriber body, or a Theatre Record print scan? A scan read across two
 * columns has ordinary words and punctuation, so it is told by its lines: they
 * break every 30-60 characters as in print, or not at all. The record's stamps
 * do not settle it. textFetchedAt is also set when the scan itself is
 * extracted, and archivePath is a saved page whose text may never have
 * replaced the scan. fetchMethod / sourceMethod do mean a page was read.
 */
const PRINT_LINE_CHARS = 70;
function isScrambledBody(data) {
  if (!data || typeof data.fullText !== 'string' || !data.fullText) return false;
  if (isShiftedText(data.fullText)) return true;
  if (data.source !== 'theatre-record' && !data.theatreRecordUrl) return false;
  if (data.fetchMethod || data.sourceMethod) return false;
  const lines = data.fullText.split('\n').map((l) => l.trim().length).filter(Boolean).sort((a, b) => a - b);
  return lines.length < 4 || lines[lines.length >> 1] < PRINT_LINE_CHARS;
}

/**
 * May this scoring-model phrase be published as the critic's words?
 *
 * @param {string} quote  cleaned keyPhrase / keyQuote
 * @param {object} data   review-texts record
 * @param {object} options  verbatimOnly forbids the scan word-share tolerance
 * @returns {boolean} false when no text on the record supports it (or it has no text)
 */
function isLlmQuoteGrounded(quote, data, { verbatimOnly = false } = {}) {
  if (typeof quote !== 'string' || !quote.trim() || !data) return false;
  // A verbatim copy of a letter-shifted body is still unreadable (BRO-10348).
  if (isShiftedText(quote)) return false;
  const sources = QUOTE_SOURCE_FIELDS.map((f) => data[f]).filter((t) => typeof t === 'string' && t.trim())
    .map((t) => fixMojibake(decodeHtmlEntities(t)));
  sources.push(...sources.filter((t) => isShiftedText(t)).map(unshiftLetters));
  const read = sources.map(readText);
  return read.some((t) => quoteInOrder(quote, t)) || (!verbatimOnly && read.some((t) => shareIn(quote, t) >= MIN_WORD_SHARE));
}

/**
 * BRO-10348: shared publication decision for every model quote, including
 * llmPullQuote. An unsupported candidate never enters the deferred queue.
 * A clean source sentence may replace a paraphrase, but a scrambled body
 * must neither supply that sentence nor become the raw fallback.
 */
function groundLlmQuote(quote, data, contiguitySource = null) {
  const cleaned = cleanExcerpt(quote);
  const shiftedBody = isShiftedText(data.fullText || '');
  // A model can copy a corrupt stretch without any of the body's telltale
  // markers. Use only exact decoded evidence or the readable opening, plus
  // independent excerpts, so corrupt raw words cannot ground themselves.
  const grounded = !!cleaned && (isLlmQuoteGrounded(cleaned, shiftedBody ? { ...data, fullText: null } : data,
    { verbatimOnly: shiftedBody }) || (shiftedBody && groundedInShiftedBody(cleaned, data.fullText)));
  const blockBody = shiftedBody || (!!cleaned && !grounded && isScrambledBody(data));
  if (!cleaned || grounded) return { quote: cleaned, blockBody };
  const { snapToSourceSpan, startsWithPageChrome } = require('./pull-quote-guards');
  const span = !blockBody && !isShiftedText(cleaned) && contiguitySource && snapToSourceSpan(cleaned, contiguitySource);
  return { quote: span && !startsWithPageChrome(span) ? span : null, blockBody };
}

module.exports = { isLlmQuoteGrounded, isScrambledBody, isShiftedText, groundLlmQuote, wordShareNearby, QUOTE_SOURCE_FIELDS, MIN_WORD_SHARE };
