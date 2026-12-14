/**
 * Theatre Record extractor wrong-show guards, extracted per CLAUDE.md rule 15
 * so they're require()-able from a test instead of only exercised live.
 *
 * Card #1227: the title-mention-count guard rejected 6 real T1/T2 reviews of
 * "Barcelona" (barcelona-west-end-2024) — a single-word, common-word title
 * whose prose mostly says "the play"/"the production" rather than repeating
 * the city name, so it never cleared the 2-mention floor the guard demands
 * for short titles. A Sunday Times column reviewing both Barcelona and the
 * film Dr Strangelove also tripped the film/TV regex on the OTHER show's
 * blurb. All 6 were independently confirmed as real Barcelona reviews by the
 * WET roundup (westendtheatre.com/261097) — corroboration these guards never
 * checked before rejecting.
 */

const { normalizeOutlet, normalizeCritic, editionGroupKey } = require('./review-normalization');
const { foldDiacritics } = require('./title-match');
const { titleMatchWords, wordPattern } = require('./title-word-match');

const LONG_WORD_STOPWORDS = ['the', 'and', 'for', 'from', 'with'];
const CORE_WORD_STOPWORDS = ['the', 'and', 'for', 'from', 'with', 'a', 'an', 'at', 'in', 'on', 'of', 'to'];

// Same signals as the extractor's original inline film/TV guard.
const FILM_TV_PATTERNS = [/\b(?:in cinemas|on screen|film adaptation|movie version|streaming on)\b/i];

function computeMentionCounts(show, fullText) {
  const reviewLower = foldDiacritics(fullText || '').toLowerCase();
  // Join-aware words (BRO-3399): the old strip glued "Spider-Man" into
  // "spiderman", which never matched prose that keeps the hyphen. A word's
  // joins are optional separators, so no short fragment ("man") is created.
  const title = foldDiacritics(show.title || '');
  const allWords = titleMatchWords(title, { minLength: 0, stopwords: [] });
  const showWords = titleMatchWords(title, { minLength: 3, stopwords: LONG_WORD_STOPWORDS });
  const coreWords = titleMatchWords(title, { minLength: 1, stopwords: CORE_WORD_STOPWORDS });
  const count = (src) => (reviewLower.match(new RegExp(`\\b${src}\\b`, 'gi')) || []).length;

  const titleMentions = allWords.length > 0 ? count(allWords.map(wordPattern).join('\\s+')) : 0;
  const wordMentions = showWords.length > 0
    ? Math.max(...showWords.map(w => count(wordPattern(w))))
    : 0;
  const coreMentions = coreWords.length > 0
    ? Math.max(...coreWords.map(w => count(wordPattern(w))))
    : 0;

  // BRO-9310: a title that repeats a word ("Love, Love, Love") counted any
  // "love" as a title mention. Count only the whole title, punctuation ignored.
  // coreWords has no length floor, so "Go, Go, Go" is caught as well.
  if (new Set(coreWords).size === 1 && coreWords.length > 1) {
    const norm = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const phrase = norm(title);
    const n = phrase ? (` ${norm(reviewLower)} `.match(new RegExp(`(?<= )${phrase}(?= )`, 'g')) || []).length : 0;
    return { mentions: n, minMentions: 1, showWords, coreWords };
  }
  const mentions = Math.max(titleMentions, wordMentions, coreMentions);
  // Single-word or very short titles need 2+ mentions (common words cause false positives).
  // Multi-word titles with distinctive words need only 1.
  const minMentions = new Set(showWords).size >= 2 ? 1 : 2;
  return { mentions, minMentions, showWords, coreWords };
}

// The title written as a proper name (exact casing or ALL CAPS, the way TR
// and papers print headlines) inside the review's opening. Critics name the
// show once up top and then say "the play"; column contamination from a
// neighbouring review never sits in THIS review's opening lines. Proper-name
// casing keeps generic prose ("the children were...") from counting, and
// titles under 6 chars (Cats, Sting) keep the 2-mention floor.
// 2026-09-24: daily TR run dropped real reviews of Golden Boy (Daily Mail,
// Times, Spectator), Avenue Q, Beetlejuice, The Children this way, because a
// 3-letter word ("Boy", "Q") left them on the single-word 2-mention floor.
const OPENING_CHARS = 400;
// Single-word titles ("Company", "Chicago") are ordinary words in a review's
// opening ("Royal Shakespeare Company", "Chicago-born"), so they only count
// when set apart: ALL CAPS or in quotes. Multi-word titles may also match in
// exact title case. A match followed by "-" or "'s" never counts. Punctuation
// and diacritics are ignored on both sides ("Oh, Mary!" vs "Oh Mary!").
function hasProperNameTitleInOpening(show, fullText) {
  const title = foldDiacritics(String(show.title || '')).trim();
  if (title.replace(/[^a-z0-9]/gi, '').length < 6) return false;
  const opening = foldDiacritics(String(fullText || '').slice(0, OPENING_CHARS));
  const words = title.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const pattern = (w) => w.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^A-Za-z0-9]{1,3}');
  const edge = '(?<![A-Za-z0-9])';
  const end = "(?![A-Za-z0-9]|-|['’][sS]\\b)";
  const caps = new RegExp(`${edge}${pattern(words.map((w) => w.toUpperCase()))}${end}`);
  if (caps.test(opening)) return true;
  if (words.length >= 2) return new RegExp(`${edge}${pattern(words)}${end}`).test(opening);
  return new RegExp(`(?<![A-Za-z0-9])["'‘“]${pattern(words)}[,.]?["'’”]`).test(opening);
}

function checkWrongShowMentionGuard(show, fullText) {
  const { mentions, minMentions } = computeMentionCounts(show, fullText);
  if (mentions < minMentions && mentions >= 1 && hasProperNameTitleInOpening(show, fullText)) {
    return { fails: false, reason: null, mentions, minMentions, openingProperName: true };
  }
  if (mentions < minMentions) {
    return { fails: true, reason: `wrong-show (only ${mentions} title mention(s) in review)`, mentions, minMentions };
  }
  return { fails: false, reason: null, mentions, minMentions };
}

function checkFilmTvGuard(fullText) {
  for (const pat of FILM_TV_PATTERNS) {
    if (pat.test(fullText || '')) {
      return { fails: true, reason: `film/TV review (${pat.source.slice(0, 40)})`, pattern: pat };
    }
  }
  return { fails: false, reason: null, pattern: null };
}

// True when an independent aggregator roundup already lists this exact
// critic+outlet reviewing this show. Corroboration overrides the in-text
// heuristics above — they're prone to false positives on common-word titles
// and multi-show columns, but a roundup row is an independent confirmation.
//
// WET's table-format roundups (tried first in wet-roundup-discover.js) never
// resolve a critic name — every row comes back critic:'Unknown'. Requiring a
// critic match there would make corroboration a permanent no-op for any show
// whose roundup happens to be table-format, so an outlet match alone is
// accepted when the ROUNDUP row's critic is unresolvable (each row is already
// title-scoped to this show by discoverWetRoundupRows). The review's OWN
// critic must still resolve — relaxing that side too would let any
// unattributed/misfiled review from a reviewed outlet corroborate on outlet
// alone, which is a materially weaker claim.
function isCorroboratedByRoundup(outlet, critic, roundupRows) {
  if (!Array.isArray(roundupRows) || roundupRows.length === 0) return false;
  const criticId = normalizeCritic(critic);
  if (criticId === 'unknown') return false;
  // BRO-6287: Theatre Record labels the parent ("Daily Mail") for a split
  // child's byline while a roundup lists the child ("Mail on Sunday"); compare
  // edition families, the critic check below still pins the individual.
  const outletId = normalizeOutlet(outlet);
  const familyKey = editionGroupKey(outletId);
  return roundupRows.some(row => {
    const rowOutletId = normalizeOutlet(row.outlet);
    if (editionGroupKey(rowOutletId) !== familyKey) return false;
    const rowCriticId = normalizeCritic(row.critic);
    if (rowCriticId === criticId) return true;
    // An unattributed roundup row only vouches for the exact outlet; across
    // sibling editions it would clear any byline.
    return rowCriticId === 'unknown' && rowOutletId === outletId;
  });
}

module.exports = {
  computeMentionCounts,
  checkWrongShowMentionGuard,
  checkFilmTvGuard,
  isCorroboratedByRoundup,
};
