/**
 * Post-extraction byline cleanup (Lost Boys 2026-04-26 Issue #11).
 *
 * Three real failures from one opening night:
 *   - Variety: "Frank Rizzo" arrived as "Frank Rizzo\n\nPlus Icon" — an SVG
 *     button token adjacent to the byline got captured into the name. Strip
 *     trailing social/share/page-chrome tokens.
 *   - NY Sun: "ELYSA GARDNER" rendered all-caps in the source page; pipeline
 *     stored that literally. Title-case names that are entirely upper-case.
 *   - Cititour case ("Brian Scott Lipton" truncated to "Scott Lipton") is an
 *     under-capture upstream of this helper — the regex itself doesn't see
 *     "Brian", so this normalizer can't recover it. Fixed via filename
 *     rename + manual criticName edit.
 *
 * Extracted out of src/lib/admin-ingest-detect.ts so the rule can be tested
 * via `require()` per CLAUDE.md rule 15 (TS+server-only files can't be
 * imported from a node test runner).
 *
 * @param {string} raw - The byline capture from a regex match group.
 * @returns {string} - Normalized critic name.
 */
function normalizeBylineCapture(raw) {
  if (!raw) return raw;
  let cleaned = String(raw).trim();

  // Strip trailing social / share / page-chrome tokens that may fall inside
  // the capture group when the byline is followed by an SVG button or link
  // list. Tokens are matched as exact words (case-insensitive). Anchor on
  // optional separators (newlines, em-dash, middle-dot, pipe) so we don't
  // trim part of a real name.
  const trailingChrome = /\s*(?:\n|—|–|·|\|)?\s*(?:Plus\s*Icon|Share|Copy\s*Link|Twitter|Facebook|Email|Print|Comments?|Save)\b.*$/i;
  cleaned = cleaned.replace(trailingChrome, '').trim();
  // A run-dates line glued onto the surname with no space ("Emma KaabachiRuns
  // until 12 Oct", "Florit ShoihetRuns"): BRO-4874, still live in BRO-7080.
  cleaned = cleaned.replace(/(?<=[a-z])Runs\b.*$/, '').trim();

  // Collapse internal newlines / runs of whitespace introduced by inline
  // chrome that wasn't matched by the trailing-chrome regex above.
  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  // Byline residue that rides along with the name (audit S7-T4): HTML that
  // survived text extraction, a pronoun parenthetical, a job-title clause
  // after a separator. One implementation, applied at capture time here and
  // again by displayCriticName() at emission — never a second regex copy.
  cleaned = stripBylineSuffixes(cleaned);

  // Strip leading job-title tokens some outlets prefix onto a byline capture
  // ("Senior Editor Jane Doe", "Contributing Critic John Smith"). Loops so
  // multi-word titles ("Senior Contributing Editor Jane Doe") fully strip, not
  // just the first word. Requires a 2+ word remainder after each strip so a
  // critic whose actual surname IS one of these words ("Chief" as a surname)
  // isn't mangled down to nothing — defense-in-depth alongside the
  // bww-roundup-parser entry-boundary fix (task #734, 2026-08-01), which is
  // the actual fix for the whitespace-run photo-credit class of phantom byline.
  const jobTitleWord = /^(?:Senior|Contributing|Contributor|Editor|Chief|Associate|Staff|Critic|Theatre|Theater)\s+(\S+(?:\s+\S+)+)$/i;
  let prefixMatch;
  while ((prefixMatch = cleaned.match(jobTitleWord))) {
    cleaned = prefixMatch[1];
  }

  // Title-case ALL-CAPS names. A name written entirely in upper case (no
  // lowercase letters) is almost always a stylesheet artifact, not the
  // critic's preferred capitalization. Mixed-case (McDonald, O'Brien) names
  // stay untouched — only fully upper-case strings trip this.
  if (cleaned.length > 0 && /^[A-Z][A-Z\s.'’\-]+$/.test(cleaned)) {
    cleaned = cleaned
      .toLowerCase()
      .split(/\s+/)
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }

  return cleaned;
}

// ---------------------------------------------------------------------------
// stripBylineSuffixes (audit S7-T4, BRO-4204)
//
// Three artifact shapes the 2026 corpus captured WITH the name, each of which
// minted its own critic page because the strings differ from the clean name:
//   "Dominic Cavendish, Chief Theatre Critic"   — job-title clause after a separator
//   "Sarah Crompton (she/her)"                   — pronoun parenthetical
//   "Michael Sommers<br>" / "Name>"              — HTML that survived text extraction
//
// The separator is REQUIRED for the job-title strip: "Chief Editor" (a title
// with no name, or conceivably a surname) stays untouched — the existing test
// at scripts/lib/byline-normalization.test.mjs pins that. Only listed
// qualifier words may sit around the title noun, so a co-byline such as
// "Jane Doe, Chris Host" is not mistaken for ", Host".
// ---------------------------------------------------------------------------
const HTML_TAG_RE = /<\/?[a-z][^<>]*\/?>/gi;
const STRAY_ANGLE_RE = /^[\s<>]+|[\s<>]+$/g;
const CLAUSE_SEP = '(?:,|;|\\||:|/|[-–—]|\\(|\\[)';
const TITLE_QUALIFIER = '(?:chief|senior|deputy|associate|assistant|contributing|guest|freelance|lead|principal|staff|executive|managing|editorial|founding|resident|arts|theatre|theater|drama|dance|music|film|culture|features?|opinion|entertainment|digital|web|online|london|new york|west end|broadway|uk|us|the|our|a|an|of|and|&|at|large|emeritus|emerita|in|residence)';
const TITLE_NOUN = '(?:critic|editor|writer|reporter|correspondent|columnist|reviewer|contributor|journalist|blogger|producer|presenter|host|author|publisher|founder|director|intern)s?(?:-in-chief)?';
const TRAILING_JOB_TITLE_RE = new RegExp(
  '\\s*' + CLAUSE_SEP + '\\s*(?:' + TITLE_QUALIFIER + '\\s+)*' + TITLE_NOUN + '(?:\\s+' + TITLE_QUALIFIER + ')*\\s*[\\)\\]]?\\s*$',
  'i'
);
// "(she/her)", "[they/them]", "(she/her/hers)" and the bare "she/her" form.
const TRAILING_PRONOUNS_PAREN_RE = /\s*[([]\s*[a-z]{1,5}(?:\s*\/\s*[a-z]{1,5}){1,2}\s*[)\]]\s*$/i;
const TRAILING_PRONOUNS_BARE_RE = /\s+[a-z]{1,5}(?:\/[a-z]{1,5}){1,2}\s*$/i;
const TRAILING_SEPARATORS_RE = /[\s,;|:/–—-]+$/;
const LEADING_SEPARATORS_RE = /^[\s,;|:/–—-]+/;

/**
 * Strip the residue a byline capture drags along after the name: HTML
 * tags / stray angle brackets, a trailing pronoun parenthetical, a trailing
 * job-title clause introduced by a separator, and dangling separators.
 * Idempotent; the name itself is never altered.
 *
 * @param {*} raw - a byline capture or stored criticName.
 * @returns {string} the name without its suffixes ('' when nothing is left);
 *   a non-string input is returned unchanged.
 */
function stripBylineSuffixes(raw) {
  if (typeof raw !== 'string') return raw;
  let s = raw.replace(HTML_TAG_RE, ' ').replace(STRAY_ANGLE_RE, '').replace(/\s+/g, ' ').trim();
  for (let pass = 0; pass < 4 && s; pass++) {
    const before = s;
    s = s.replace(TRAILING_PRONOUNS_PAREN_RE, '').replace(TRAILING_PRONOUNS_BARE_RE, '');
    s = s.replace(TRAILING_JOB_TITLE_RE, '');
    s = s.replace(TRAILING_SEPARATORS_RE, '').replace(LEADING_SEPARATORS_RE, '').trim();
    if (s === before) break;
  }
  return s;
}

/**
 * URL-as-critic-name cleanup. Some scrapers (NYT, Observer, LA Times, Guardian,
 * SunTimes, BroadwayWorld, Londonist, Facebook) captured the byline LINK href
 * instead of the byline TEXT, so `criticName` ended up as e.g.
 * "https://www.nytimes.com/by/laura-collins-hughes". That URL then renders as
 * the critic name (surfaced in the newsletter Outlier of the Week, 2026-06-21).
 *
 * This derives a clean name from known byline-URL slug patterns:
 *   nytimes.com/by/<slug>, /author/<slug>, /people/<slug>, /profile/<slug>,
 *   /contributors/<slug>, chicagosuntimes.com/<slug>[-for-the-sun-times],
 *   facebook.com/<first.last>.
 *
 * Conservative by design: only derives when the slug splits into 2+ word
 * tokens on a separator (-, ., _). A single concatenated token
 * (guardian profile "ryangilbey") or an org page handle
 * (facebook.com/entertainmentweekly, /peoplemag, /showbiz411) is NOT a usable
 * personal name, so it returns null — the review then shows the outlet with no
 * bogus critic line, which is strictly better than printing a URL.
 *
 * @param {*} raw - stored criticName (may be a real name, a URL, or falsy).
 * @returns {string|null} cleaned name, the original (if already a clean name),
 *   or null when a URL can't yield a usable personal name.
 */
function normalizeCriticName(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  const s = raw.trim();
  // Not URL-shaped → leave as-is (still run the standard byline cleanup). TLD
  // set kept in sync with looksLikeUrlCriticName so a `.org`/`.net` attribution
  // reaches the recovery paths below instead of returning here unchanged.
  if (!/https?:\/\/|\bwww\.|\.(?:com|org|net|co\.uk)\b/i.test(s)) return normalizeBylineCapture(s);

  // "Christopher Kelly | NJ.com" / "Name — Outlet.com" — byline text followed by
  // an outlet attribution. The personal name is the segment before the
  // separator; return it when it isn't itself URL-shaped.
  const sep = s.match(/^([^|–—]+?)\s*(?:[|–—]\s*|\bfor\s+)\S*\.(?:com|org|net|co\.uk)\b/i);
  if (sep) {
    const cand = normalizeBylineCapture(sep[1].trim());
    if (cand && !/https?:\/\/|\bwww\.|\.(?:com|org|net)\b/i.test(cand)) return cand;
  }

  // Extract the name-bearing slug from a known byline-URL pattern.
  let slug = null;
  let m = s.match(/\/(?:by|author|people|profile|contributors)\/([a-z0-9._-]+)/i);
  if (m) slug = m[1];
  if (!slug) {
    // Matches both chicagosuntimes.com/<slug> and the real chicago.suntimes.com
    // subdomain form (the stored URLs use the subdomain dot).
    const su = s.match(/chicago\.?suntimes\.com\/([a-z0-9-]+)/i);
    // Strip a trailing "-for-<outlet>" attribution slug (…-for-the-sun-times,
    // …-for-wbez). "for" never appears in a surname, so this is safe.
    if (su) slug = su[1].replace(/-for-[a-z-]+$/i, '');
  }
  if (!slug) {
    const fb = s.match(/facebook\.com\/([a-z0-9._-]+)/i);
    if (fb && fb[1].includes('.')) slug = fb[1]; // first.last handle only
  }
  if (!slug) return null; // URL we can't resolve to a person → drop the name

  const words = slug.replace(/[._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return null; // need a real multi-token name
  const name = words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  return /^[A-Za-z][A-Za-z'’ .-]+$/.test(name) ? name : null;
}

/**
 * Detector half of the URL-as-critic-name problem. Returns true when a stored
 * criticName is URL-shaped (the scraper grabbed the byline LINK href instead of
 * the byline TEXT) — e.g. "https://observer.com/author/rex-reed" or a slugified
 * "Christopher Kelly | NJ.com" outlet suffix. Shared by validate-data.js
 * (post-hoc detector) and sanitizeCriticName (save-time guard) so the detector
 * and the write-time guard can never drift (CLAUDE.md §15).
 *
 * Note: validate-data's older [headline-critic] check only fired on names >60
 * chars, so the many SUB-60 URL names (e.g. the 36-char Observer author URLs)
 * slipped through. This predicate is length-independent.
 *
 * @param {*} raw - stored criticName.
 * @returns {boolean}
 */
function looksLikeUrlCriticName(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const s = raw.trim();
  // Explicit URL, www., or a bare domain anywhere in the name. The domain TLDs
  // are intentionally narrow (real critic surnames don't contain ".com").
  return /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|org|net|co\.uk)\b/i.test(s);
}

/**
 * Several critics signing one article: "Jane Edwardes, David Dougill, Fiona Mountford and Maxie Szalwinska"
 * (BRO-9295). At least three parts, each two to four name-shaped words, so a headline never passes. Pure.
 */
function isCriticNameList(raw) {
  const parts = String(raw || '').split(/\s*,\s*(?:and\s+|&\s*)?|\s+and\s+|\s+&\s+/).filter(Boolean);
  return parts.length >= 3 && parts.every((p) => /^\p{Lu}[\p{L}.'’-]*(?:\s+(?:de|di|da|van|von|le|la)|\s+\p{Lu}[\p{L}.'’-]*){1,3}$/u.test(p));
}

/**
 * Save-time guard: coerce a URL-shaped criticName into a clean personal name
 * (via normalizeCriticName) or 'Unknown' when the URL yields no usable name.
 * A clean, non-URL name passes through untouched. This is the write-time mirror
 * of validate-data's [headline-critic]/[url-critic] detector — wire it into any
 * writer so a URL byline can never be PERSISTED as the critic name.
 *
 * @param {*} raw - incoming criticName.
 * @returns {string} sanitized critic name (never a URL).
 */
// BRO-5420: decoration a byline carries that is not part of the name. Pronoun
// tags and role words in brackets ("Bethan Warriner (she/her)", "Ron Fassler
// (critic)", "Shane Watson (Ms)"), a job title after a comma ("Debra Craine,
// Chief Dance Critic", "Victor Gluck, Editor-in-Chief"), the outlet after a
// bullet ("Drew Sitton • Times of San Diego"), HTML left in ("Lisa
// Martland<br>", "&middot"), JSON-escaped letters ("Luc\\u00eda"), and stray
// OCR punctuation at the end ("Sheridan Morley·", "Michael Covene>"). "Outlet
// (Full Name)" keeps the full name. Joint bylines ("A & B"), part labels
// ("(Pt. 2)": Angels in America's two parts are two reviews) and handles are
// left alone.
const BRACKET_TAG = /\s*\((?:she|he|they|ze|xe)\s*\/\s*(?:her|him|them|hers|his|theirs|zir|xem)(?:\s*\/\s*\w+)?\)|\s*\((?:critic|reviewer|writer|ms|mr|mrs|miss|dr)\.?\)/gi;
const ROLE_SUFFIX = /,\s*(?:(?:chief|senior|deputy|associate|contributing|lead|head|principal|executive|managing|arts|theatre|theater|dance|music|fiction|culture|features|film|opera)\s+)*(?:critic|editor|reviewer|writer|correspondent|editor-in-chief)\b.*$/i;
// BRO-8143: The Recs prints its byline as "The Recs EG - Erik Gunther" (outlet + the
// writer's initials + dash). The prefix is not part of the name and splits the critic's
// page in two ("The Recs CS - Carl Sullivan" did the same).
const THE_RECS_INITIALS_PREFIX = /^[Tt]he\s+[Rr]ecs\s+[A-Z]{1,4}\s*[-–—]\s*(?=\p{L})/u;
function stripCriticNameDecoration(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  let s = raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:amp|middot|nbsp|bull);?/gi, (m) => (/^&amp/i.test(m) ? '&' : ' '))
    .replace(BRACKET_TAG, '')
    .replace(ROLE_SUFFIX, '')
    .replace(/\s+[•·|]\s+.*$/, '')
    .replace(THE_RECS_INITIALS_PREFIX, '');
  const inner = s.match(/^[^(]+\(([A-Z][\p{L}'’.-]+(?:\s+[A-Z][\p{L}'’.-]+)+)\)\s*$/u);
  if (inner) s = inner[1];
  s = s.replace(/[\s·•>~^_:;,|]+$/u, '').replace(/^[\s,;:·•]+/u, '').replace(/\s+/g, ' ').trim();
  return s;
}

// BRO-5791: scraper null-ish spellings of "no byline". Left as-is they persist as a
// distinct critic ("null", "N/A") that never takes the 'Unknown' upgrade path and
// slips past the empty-unknown guard. Canonicalise to the transitional 'Unknown'.
const NULLISH_CRITIC_NAME = /^(?:unknown(?:\s+(?:critic|author|reviewer|writer|byline))?|n\/?a|null|undefined|none|tbd|tba|tbc|unavailable|no\s+byline|not\s+(?:listed|available|specified)|[-–—?.]+)$/i;

// BRO-10255: a page that prints its byline twice gave "Ann Lee Ann Lee". One name of
// two or more words, said twice, is stored once ("Duran Duran" stays).
function foldRepeatedName(name) {
  const words = name.trim().split(/\s+/);
  const half = words.length / 2;
  if (words.length < 4 || words.length % 2) return name;
  const first = words.slice(0, half).join(' ').replace(/[,;|]$/, '');
  return first.toLowerCase() === words.slice(half).join(' ').toLowerCase() ? first : name;
}

function sanitizeCriticName(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  raw = foldRepeatedName(stripCriticNameDecoration(raw) || 'Unknown');
  if (NULLISH_CRITIC_NAME.test(raw)) return 'Unknown';
  if (!looksLikeUrlCriticName(raw)) return raw;
  const cleaned = normalizeCriticName(raw);
  // Guarantee the "never a URL" contract: if the recovery path couldn't yield a
  // clean personal name (null, or a residue that still reads as URL-shaped —
  // e.g. an unparsed .co.uk attribution), fall back to 'Unknown' rather than
  // persisting a URL as the critic name.
  if (!cleaned || looksLikeUrlCriticName(cleaned)) return 'Unknown';
  return cleaned;
}

// Words that read as a capitalised "name" in page chrome or credits but are
// never a person (BRO-3919: theatremonkey "Submit Review Close").
const BODY_BYLINE_STOPWORDS = new Set([
  'submit', 'review', 'reviews', 'close', 'photo', 'photos', 'photography', 'credit', 'credits',
  'share', 'tickets', 'ticket', 'here', 'read', 'more', 'the', 'theatre', 'theater', 'staff',
  'editor', 'editors', 'team', 'admin', 'guest', 'anonymous', 'reviewer', 'contributor', 'click',
  'book', 'now', 'online', 'london', 'broadway', 'west', 'end',
]);
const NAME_TOKEN = String.raw`[A-Z][a-z'’]+(?:-[A-Z][a-z'’]+)?|Mc[A-Z][a-z]+|O['’][A-Z][a-z]+`;
const NAME_PARTICLE = String.raw`(?:de|da|di|del|van|von|le|la)`;
const BODY_NAME = String.raw`((?:${NAME_TOKEN})(?:\s+(?:${NAME_PARTICLE}\s+)?(?:${NAME_TOKEN})){1,2})`;
// The reviewer credit as the LAST thing in the text: "Review: Emma Foxhall
// Photos Helen Murray" (londontheatrereviews.co.uk), "Reviewed by Jonathan
// Mandell", "Review by X". Anchored to the end so a "Review: <Show Title>"
// headline at the top of a page (Vulture) never matches.
const BODY_BYLINE_RE = new RegExp(
  // A bare "Review:" must start its own sentence/line: in a related-articles
  // rail it follows a headline ("'Life and Trust' Review: Faustian Bargains").
  String.raw`(?:(?:^|[.!?\n]\s*)Review\s*:|(?:^|[\s.!?)])(?:Review(?:ed)?\s+by|Reviewer\s*:))\s*${BODY_NAME}` +
  String.raw`(?:\s*[|,]?\s*Photo(?:s|graphy)?(?:\s+by)?\s*:?\s*[^\n]{0,80})?\s*$`,
);

// BRO-7080: TotalTheater (totaltheater1.wordpress.com) prints a production
// credits header at the TOP of the body and names the reviewer in it:
// "... Director: Scott Ellis. 90 min. Critic: David Sheward (Oct. 2026). ****".
// The credit must open its own sentence/line ("Critic" capitalised, after
// start/./!/?/newline), sit in the first BODY_HEADER_SPAN chars, and the name
// must end at "(", ".", ",", a newline or the end of text. Prose such as "the
// critic: he said" or "Critic: David Sheward wrote that" never matches.
const BODY_HEADER_SPAN = 600;
const BODY_HEADER_CRITIC_RE = new RegExp(
  String.raw`(?:^|[.!?\n]\s*)Critic\s*:\s*${BODY_NAME}\s*(?=\(|[.,\n]|$)`,
);

/**
 * BRO-3919: recover a reviewer credit printed in the review BODY (some outlets
 * have no byline element). Strict on purpose: the credit must be the text's
 * final line, the name 2-3 capitalised tokens, not a chrome word, and not the
 * show's own title. Returns the normalized name or null.
 *
 * Callers fill criticName from it ONLY when the stored name is Unknown/empty.
 * A disagreement with a stored real name is never overwritten here (that is
 * how a sibling outlet's critic got onto london-theatre-reviews rows); fix
 * those by hand through an approved-fix plan.
 *
 * @param {string} text - review fullText.
 * @param {{showTitle?: string}} [opts]
 * @returns {string|null}
 */
function extractBodyByline(text, opts = {}) {
  if (!text || typeof text !== 'string') return null;
  const tail = text.trimEnd().slice(-300);
  const m = BODY_BYLINE_RE.exec(tail) || BODY_HEADER_CRITIC_RE.exec(text.slice(0, BODY_HEADER_SPAN));
  if (!m) return null;
  const name = normalizeBylineCapture(m[1].trim());
  if (!name) return null;
  const tokens = name.toLowerCase().split(/\s+/);
  if (tokens.some((t) => BODY_BYLINE_STOPWORDS.has(t))) return null;
  const { foldDiacritics } = require('./title-match');
  const flatten = (v) => foldDiacritics(String(v || '').toLowerCase()).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const title = flatten(opts.showTitle);
  const flat = flatten(name);
  if (title && (title === flat || title.includes(flat))) return null;
  return name;
}

// BRO-5444: the person name at the START of a byline line ("Holly O'Mahony",
// "Ian McKellen", "Anya D'Souza", "Sam Smith-Jones"), before any outlet text
// run on after it. The WET roundup parsers used [A-Z][a-z'-]+ per word, which
// takes the apostrophe but stops at the capital after it and kept "Holly O'"
// (a-midsummer-nights-dream-west-end-2026, christmas-carol-goes-wrong).
const LEADING_NAME_WORD = String.raw`(?:O['’]|Mc|Mac(?=[A-Z])|D['’])?[A-Z][a-z]+(?:[-'’][A-Z]?[a-z]+)*`;
const LEADING_NAME_RE = new RegExp(String.raw`^(${LEADING_NAME_WORD}(?:\s${LEADING_NAME_WORD})+)`);
function leadingPersonName(text) {
  const m = String(text || '').trim().match(LEADING_NAME_RE);
  return m ? m[1] : null;
}

module.exports = {
  leadingPersonName,
  normalizeBylineCapture,
  stripBylineSuffixes,
  normalizeCriticName,
  looksLikeUrlCriticName,
  isCriticNameList,
  sanitizeCriticName,
  stripCriticNameDecoration,
  extractBodyByline,
};
