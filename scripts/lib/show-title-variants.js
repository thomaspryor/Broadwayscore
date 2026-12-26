'use strict';

/**
 * Punctuation-insensitive show-title matching, shared by every "does this text
 * mention the show?" check.
 *
 * Why this exists: the show-mention checks used to match the shows.json title
 * literally. shows.json says "Dog Man - The Musical" while every review writes
 * "Dog Man: The Musical" (or just "Dog Man"); "Oh, Mary!" is written "Oh Mary!";
 * outlets use curly apostrophes and en/em dashes. A literal match counted 0
 * mentions, so real reviews were nulled to stubs as url_content_mismatch
 * (validateContentMentionsShow), flagged showNotMentioned by the weekly
 * backfill (validateShowMentioned), and never auto-cleared by the rebuild.
 *
 * The fix: normalize the title and the text the SAME way (fold curly quotes,
 * dashes, diacritics; turn separator punctuation into spaces), then match
 * variants at word boundaries. Three callers use it:
 *   - scripts/lib/content-quality.js validateShowMentioned (Check 1)
 *   - scripts/lib/content-quality.js validateContentMentionsShow
 *   - scripts/rebuild-all-reviews.js showNotMentioned auto-clear
 */

const { foldDiacritics } = require('./title-match');

// Words that never make a pre-separator prefix distinctive on their own.
// Mirrors content-quality.js GENERIC_ID_WORDS (kept here to avoid a circular
// require) plus articles/stopwords.
const GENERIC_PREFIX_WORDS = new Set([
  'the', 'a', 'an', 'and', 'of', 'or', 'to', 'in', 'on', 'for', 'with', 'from',
  'broadway', 'west', 'end', 'off', 'tour', 'touring', 'national', 'regional',
  'revival', 'transfer', 'return', 'returns', 'encore', 'encores', 'musical',
  'woman', 'women', 'man', 'men', 'girl', 'girls', 'boy', 'boys', 'love',
  'life', 'lives', 'living', 'time', 'times', 'world', 'house', 'home',
  'among', 'family', 'friend', 'friends', 'mother', 'father', 'brother',
  'sister', 'people', 'night', 'nights', 'day', 'days', 'years', 'year',
  'moment', 'moments', 'thing', 'things', 'place', 'places', 'name', 'names',
  'part', 'parts', 'live', 'show', 'play', 'concert', 'new',
  // Determiners/numerals/common adjectives: "One Day – The Musical" must not
  // yield "one day" (matches "Just For One Day", "one day he…").
  'one', 'two', 'three', 'four', 'five', 'first', 'last', 'just', 'all', 'this',
  'that', 'my', 'your', 'our', 'his', 'her', 'their', 'its', 'we', 'you', 'i',
  'it', 'is', 'be', 'no', 'not', 'good', 'great', 'little', 'big', 'old', 'best',
  'more', 'most', 'other', 'another', 'some', 'every', 'what', 'who', 'how',
  // Dates appear in every article byline ("Published August 5") — a month or
  // weekday prefix ("August: Osage County" → "august") would count bylines as
  // show mentions.
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
]);

/**
 * Normalize text (or a title) for mention matching. Apply to BOTH sides.
 *  - diacritics folded ("Misérables" → "miserables")
 *  - curly/modifier apostrophes → "'", curly double quotes dropped
 *  - en/em dashes and spaced hyphens are separators; intra-word hyphens kept
 *    ("Spider-Man" stays one token)
 *  - separator punctuation (: , ! ? . ; " / ( ) [ ] …) → space
 *  - "&" → " and "
 *  - lowercased, whitespace collapsed (incl. NBSP)
 * @param {string} s
 * @returns {string}
 */
const CENSORED_F_WORD_RE = /\b(mother)?f[*‐‑‒–—―−\-#@!]{1,4}(c?k(?:ers?|ing|in|ed|s)?|ers?|ing|in|ed)\b/gi;
// Asterisk-only censors of two more words that show titles carry ("Meat Suit,
// or the s**tshow of motherhood", "Is That A C*ck In Your Pocket"). No trailing
// \b: the word can open a compound (s**tshow). Dashes are left out: an
// initial and a dashed word ("S—T", "C—K") is ordinary text (BRO-5261).
const CENSORED_OTHER_WORDS = [
  // Not after another '*': Markdown bold ("**s**tar") is not a censor.
  [/(?<!\*)\b(?:s\*{2,3}t|sh\*{1,2}t)/gi, 'shit'],
  [/(?<!\*)\b(?:c\*{1,2}ck|c\*{2,3}k)/gi, 'cock'],
];

function normalizeForMention(s) {
  if (!s) return '';
  return foldDiacritics(String(s))
    // Censored profanity reads as the full word on both sides: THR titles its
    // review "The Motherf—ker With the Hat" and counted 0 mentions of "The
    // Motherfucker with the Hat" (BRO-5222), while shows.json itself carries
    // "What's the F**king Point?".
    .replace(CENSORED_F_WORD_RE, (m, mother, rest) => `${mother || ''}fuck${rest.replace(/^c?k/i, '')}`)
    .replace(CENSORED_OTHER_WORDS[0][0], CENSORED_OTHER_WORDS[0][1])
    .replace(CENSORED_OTHER_WORDS[1][0], CENSORED_OTHER_WORDS[1][1])
    .replace(/[‘’‚‛ʼ＇`´]/g, "'")
    .replace(/[“”„‟"]/g, ' ')
    .replace(/[‐‑]/g, '-')
    .replace(/[‒–—―−]/g, ' ')
    .replace(/ /g, ' ')
    .replace(/&/g, ' and ')
    .toLowerCase()
    // Hyphen that is not joining two word characters is a separator.
    .replace(/(^|[^a-z0-9])-+|-+(?=[^a-z0-9]|$)/g, '$1 ')
    // Quote marks used as quotes (not in-word apostrophes) are separators.
    .replace(/(^|[^a-z0-9])'+|'+(?=[^a-z0-9]|$)/g, (m, p1) => (p1 !== undefined ? `${p1} ` : ' '))
    .replace(/[:;,!?.\/\\()\[\]{}…*|<>~^_+=#@$%]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Curated short names, normalized: Map<title without leading "the", string[]>.
 * Data lives in show-short-names.json (BRO-4584: a Phantom tour review that
 * says only "Phantom" was flagged showNotMentioned and never scored).
 */
function loadShortNames(raw) {
  const map = new Map();
  for (const [title, shorts] of Object.entries((raw && raw.shortNames) || {})) {
    const key = normalizeForMention(title).replace(/^the /, '');
    const vals = (Array.isArray(shorts) ? shorts : []).map(normalizeForMention).filter(Boolean);
    if (key && vals.length) map.set(key, [...new Set([...(map.get(key) || []), ...vals])]);
  }
  return map;
}
const SHORT_NAMES_RAW = require('./show-short-names.json');
const SHORT_NAMES = loadShortNames(SHORT_NAMES_RAW);
const PROPER_NOUN_TITLES = new Set((SHORT_NAMES_RAW.properNounTitles || []).map((t) => t.toLowerCase()));

// Separators that split a title from its subtitle. A comma also counts when
// the prefix is multi-word ("Kiss Me, Kate" does NOT produce "kiss me" as a
// standalone variant — see prefix rules below).
const SUBTITLE_SPLIT_RE = /\s*:\s*|\s+[-–—]\s+|\s*[–—]\s*/;
// City Center's "Encores!" (and "Encores! Off-Center") series name prefixed to
// the show title in shows.json ("Encores! La Cage Aux Folles").
const SERIES_PREFIX_RE = /^\s*(?:(?:new york\s+)?city center(?:'s|’s)?\s+)?encores!?(?:\s+off[\s-]center)?\s*[:\-–—]?\s+(?=\S)/i;

function isGenericPhrase(normPhrase) {
  const words = normPhrase.split(' ').filter(Boolean);
  return words.length === 0 || words.every((w) => GENERIC_PREFIX_WORDS.has(w));
}

/**
 * Build the normalized title variants a text may use to mention the show.
 * Returns de-duplicated, mention-normalized strings (longest first):
 *   - the full title
 *   - the full title without a leading "the"
 *   - the pre-subtitle part ("Dog Man - The Musical" → "dog man",
 *     "Dolly: A True Original Musical" → "dolly") when ≥5 chars and not made
 *     only of generic words
 *   - the pre-comma part, same rule ("Beaches, A New Musical" → "beaches").
 *     Comma prefixes are only added when the text after the comma starts a
 *     subtitle-like phrase ("a …", "the …", "or …", "an …") — "Hello, Dolly!"
 *     and "Kiss Me, Kate" keep only their full title so "hello"/"kiss me" never
 *     count as a mention on their own.
 * @param {string} title
 * @param {{ includePrefix?: boolean }} [opts]
 * @returns {string[]}
 */
function buildShowTitleVariants(title, opts = {}) {
  const includePrefix = opts.includePrefix !== false;
  const out = new Set();
  if (!title || typeof title !== 'string') return [];
  const full = normalizeForMention(title);
  if (full) out.add(full);
  const noThe = full.replace(/^the /, '');
  if (noThe && noThe !== full) out.add(noThe);
  // A presenting-series prefix is not part of the show's name: reviews of
  // "Encores! The Wild Party" call it "The Wild Party" (BRO-6744: the
  // Interested Bystander Jesa / Wild Party post was dropped as the other
  // show's review because its Wild Party section never said "Encores").
  const series = foldDiacritics(title).match(SERIES_PREFIX_RE);
  if (series) {
    const rest = normalizeForMention(title.slice(series[0].length));
    const restNoThe = rest.replace(/^the /, '');
    if (restNoThe.length >= 5 && !isGenericPhrase(restNoThe)) {
      out.add(rest);
      out.add(restNoThe);
    }
  }

  if (includePrefix) {
    const addPrefix = (raw) => {
      // The pre-colon part of "Encores! Off-Center: Assassins" is the series.
      if (`${raw} x`.replace(SERIES_PREFIX_RE, '') === 'x') return;
      const p = normalizeForMention(raw);
      const pNoThe = p.replace(/^the /, '');
      if (pNoThe.length >= 5 && !isGenericPhrase(pNoThe) && pNoThe !== noThe) {
        out.add(p);
        if (pNoThe !== p) out.add(pNoThe);
      }
    };
    const folded = foldDiacritics(title).replace(/ /g, ' ');
    const parts = folded.split(SUBTITLE_SPLIT_RE);
    if (parts.length > 1 && parts[0].trim()) addPrefix(parts[0]);
    const commaIdx = folded.indexOf(',');
    if (commaIdx > 0) {
      const after = folded.slice(commaIdx + 1).trim().toLowerCase();
      if (/^(a|an|the|or)\s/.test(after)) addPrefix(folded.slice(0, commaIdx));
    }
    // Curated short names (show-short-names.json): "Phantom" for The Phantom
    // of the Opera, "Les Miz". Looked up by every title form built so far, so
    // a subtitled title ("Harry Potter and the Cursed Child: Both Parts")
    // still finds its base title's entry. Deliberately no generic rule (first
    // word, trailing "The Musical"): those made "ghost" and "motown" variants.
    for (const v of [...out]) {
      const shorts = SHORT_NAMES.get(v.replace(/^the /, ''));
      if (shorts) for (const s of shorts) out.add(s);
    }
  }
  return [...out].filter(Boolean).sort((a, b) => b.length - a.length);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function variantRegex(variant, flags = 'g') {
  return new RegExp(`(?<![a-z0-9])${escapeRegExp(variant)}(?![a-z0-9])`, flags);
}

/**
 * Count occurrences of a normalized variant in normalized text, at word
 * boundaries ("dog man" does not match "hotdog manager"; "joe turner" does
 * match "joe turner's").
 * @param {string} normText - output of normalizeForMention
 * @param {string} variant - output of buildShowTitleVariants
 */
function countVariant(normText, variant) {
  if (!normText || !variant) return 0;
  const m = normText.match(variantRegex(variant, 'g'));
  return m ? m.length : 0;
}

/**
 * Match spans ([start, end) offsets into normText) of a normalized variant.
 * @param {string} normText
 * @param {string} variant
 * @returns {Array<[number, number]>}
 */
function findVariantSpans(normText, variant) {
  const spans = [];
  if (!normText || !variant) return spans;
  const re = variantRegex(variant, 'g');
  let m;
  while ((m = re.exec(normText)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
    if (m[0].length === 0) re.lastIndex++;
  }
  return spans;
}

/**
 * Does `text` mention `title` under any variant?
 * @param {string} text - raw text
 * @param {string} title - raw shows.json title
 * @param {{ minVariantLength?: number, includePrefix?: boolean }} [opts]
 * @returns {string|null} the first matched variant, or null
 */
function textMentionsTitle(text, title, opts = {}) {
  const minLen = opts.minVariantLength != null ? opts.minVariantLength : 4;
  const normText = normalizeForMention(text);
  if (!normText) return null;
  for (const v of buildShowTitleVariants(title, opts)) {
    if (v.length < minLen) continue;
    if (variantRegex(v, '').test(normText)) return v;
  }
  return null;
}

/**
 * Mention check for the curated 2-3 letter titles (show-short-names.json
 * properNounTitles), which textMentionsTitle's 4-char minimum skips. Counts the
 * title written as a proper noun ("Tru" or "TRU", case-sensitive, whole word);
 * lowercase prose never counts. Titles not on the list return null.
 * opts.allowUncurated: also count 2-3 letter alphabetic titles not on the list
 * (only for callers with other corroborating evidence; see joint-combined-copy).
 * @returns {string|null} the lowercased title when it appears >= minHits times
 */
function textMentionsShortTitle(text, title, minHits = 2, opts = {}) {
  const t = (title || '').trim().replace(/[.!?]+$/, '');
  if (!text || !t) return null;
  if (!PROPER_NOUN_TITLES.has(t.toLowerCase())) {
    // opts.allowUncurated (BRO-7077): callers that already hold independent
    // evidence (e.g. joint-combined-copy's shared URL + combinedWith link) may
    // count any short alphabetic title. Digits ("13", "44") match dates and
    // a single letter matches initials, so those stay excluded.
    if (!opts.allowUncurated || !/^[A-Za-z]{2,3}$/.test(t)) return null;
  }
  const cap = t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${cap}|${t.toUpperCase()})(?![A-Za-z0-9])`, 'g');
  return (text.match(re) || []).length >= minHits ? t.toLowerCase() : null;
}

/**
 * A 1-3 digit title ("44", "13") printed AS a title: quoted (“44”, "13,",
 * ‘44’) or followed by "The Musical" after an optional colon or dash
 * ("44 The Musical", "44—The Musical", "13: The Musical"). A bare number is
 * never counted (dates, ages, counts), which is why textMentionsShortTitle
 * excludes digits. Before this every stored review of 44-off-broadway-2025
 * (8) and 13-2008 (6) failed validateShowMentioned, and the gap engine
 * refused the logged-in WaPo read of "44" as show_not_mentioned (BRO-8092).
 * Returns the title or null. Pure.
 */
function numericTitleHits(text, title) {
  const t = String(title || '').trim().replace(/[.!?]+$/, '');
  if (!text || typeof text !== 'string' || !/^\d{1,3}$/.test(t)) return { quoted: 0, musical: 0 };
  // A count noun after the number ("‘44’ years old", "13 times") is never the title.
  const COUNT_NOUN = '(?:times?|years?|months?|weeks?|days?|hours?|minutes?|songs?|numbers?|performances?|previews?|actors?|kids|teens?|people|shows?|seasons?|nominations?|awards?|tonys?|million|billion|percent|-)';
  const quoted = new RegExp(`(?<![0-9'’])[“"‘']${t}(?![0-9])[,.:;!?]?[”"’'](?!\\s*${COUNT_NOUN})`, 'gi');
  // Capitalised "Musical" only: "13 the musical director" is not the title.
  // One optional whitespace run per side of the dash (two adjacent \s* went quadratic, review).
  const musical = new RegExp(`(?<![A-Za-z0-9$£€.,/:#])${t}\\s*(?:[:–—-]\\s*)?(?:The|THE|the) (?:Musical|MUSICAL)\\b`, 'g');
  // The title right after the word "musical" (BRO-8100, TheaterMania), two narrow forms only
  // (review: a loose follow-set let "the musical 13, which ran" and "Musical 44 Hours" in):
  //  - italics stripped: "a musical, 44 , which" (a space BEFORE the punctuation is the
  //    trace of a removed <em>; prose writes "13, which");
  //  - a title-case headline: "Obama Musical 44 Is Big", "Musical 44 Review".
  const stripped = new RegExp(`\\b[Mm]usical,?\\s+${t} [,.;:!?](?![0-9])`, 'g');
  const headline = new RegExp(`\\bMusical ${t} (?:Is|Was|Has|Review|Reviewed|Opens|Returns|Arrives|Lands|Takes|Gets|Makes|Brings|Delivers|Misses|Falls)\\b`, 'g');
  return {
    quoted: (text.match(quoted) || []).length,
    musical: (text.match(musical) || []).length + (text.match(stripped) || []).length + (text.match(headline) || []).length,
  };
}

/** How many times a 1-3 digit title is printed as a title (quoted or "N The Musical"). Pure. */
function countNumericTitleMentions(text, title) {
  const h = numericTitleHits(text, title);
  // One quoted number can be an age or a score: quoted counts only from 2 hits.
  return h.musical + (h.quoted >= 2 ? h.quoted : 0);
}

/**
 * A 1-3 digit title ("44", "13") printed AS a title: "N The Musical" once
 * (after an optional colon or dash: "44—The Musical", "13: The Musical"), or
 * quoted twice (“13,” ... “13”): one quoted number can be an age or a score.
 * A bare number is never counted (dates, ages, counts), which is why
 * textMentionsShortTitle excludes digits. Before this every stored review of
 * 44-off-broadway-2025 (8) and 13-2008 (6) failed validateShowMentioned, and
 * the gap engine refused the logged-in WaPo read of "44" as
 * show_not_mentioned (BRO-8092). Returns the title or null. Pure.
 */
function textMentionsNumericTitle(text, title) {
  const h = numericTitleHits(text, title);
  return h.musical >= 1 || h.quoted >= 2 ? String(title).trim().replace(/[.!?]+$/, '') : null;
}

/** Is the title a bare 1-3 digit number ("44", "13")? Pure. */
function isNumericTitle(title) {
  return /^\d{1,3}$/.test(String(title || '').trim().replace(/[.!?]+$/, ''));
}

/**
 * ONE title-mention predicate for every identity gate (BRO-8100): full-title
 * variants, curated short titles, and numeric titles printed as titles. Gates
 * must call this instead of composing textMentionsTitle/textMentionsShortTitle.
 * opts.shortMinHits (default 2) and opts.allowUncurated pass to the short check.
 * Returns the matched variant or null. Pure.
 */
function textMentionsShowTitle(text, title, opts = {}) {
  return textMentionsTitle(text, title, opts)
    || textMentionsShortTitle(text, title, opts.shortMinHits != null ? opts.shortMinHits : 2, opts)
    || textMentionsNumericTitle(text, title)
    || null;
}


/**
 * Fetch-time "does this text name the show" check for the text collectors
 * (collect-review-texts validateReviewText, -v2 validateText). Their legacy
 * rule passes when any 4+ letter word of the show-id slug appears, so a
 * numeric title ("13-2008" -> no words) failed every fetch with "Show title
 * not found in text" (BRO-8100). Keeps the legacy rule and also accepts the
 * real title through textMentionsShowTitle. Pure apart from the lazy
 * shows-title lookup when no title is passed.
 */
function collectorTextNamesShow(text, showId, title) {
  const textLower = String(text || '').toLowerCase();
  // Market words in the id ("44-off-broadway-2025") name no show: "broadway" is in
  // every theatre article (Codex review, BRO-8100).
  const MARKET = new Set(['broadway', 'west', 'london', 'york', 'regional', 'tour', 'revival']);
  const showWords = String(showId || '').replace(/-\d{4}$/, '').replace(/-/g, ' ').toLowerCase();
  if (showWords.split(' ').some((w) => w.length > 3 && !MARKET.has(w) && textLower.includes(w))) return true;
  let t = title;
  if (!t) { try { t = require('./known-show-titles').showTitleForId(showId); } catch (_) { t = ''; } }
  return !!(t && textMentionsShowTitle(text, t));
}

module.exports = {
  collectorTextNamesShow,
  numericTitleHits,
  isNumericTitle,
  textMentionsShowTitle,
  textMentionsNumericTitle,
  countNumericTitleMentions,
  normalizeForMention,
  buildShowTitleVariants,
  countVariant,
  findVariantSpans,
  textMentionsTitle,
  textMentionsShortTitle,
  loadShortNames,
  GENERIC_PREFIX_WORDS,
};
