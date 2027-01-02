'use strict';

/**
 * multi-show-review-fanout.js — file one critic article that reviews several
 * shows under EVERY show it reviews (BRO-4431).
 *
 * The problem: a review-texts file is discovered for one show (an aggregator
 * cites it, a SERP hit, a reader submission) and collected under that show
 * only. When the article is a multi-show piece the other shows never get it:
 *   - Vulture, Sara Holdren, "Reviews: How Shakespeare Saved My Life / Arias
 *     With a Twist" (photo-caption sections) sat under one show only.
 *   - New Yorker, Emily Nussbaum, "Gut Renos of Ionesco and Chekhov" (Delirium
 *     + The Cherry Orchard at the Armory): no caption, no heading; each half
 *     opens by introducing its show in quotes.
 *   - Theatrely, Joey Sims, "Review Roundup: Pre-Existing Condition, The Body
 *     of Mary" ("—————" separator between the capsules).
 * multi-show-splitter.js already handled the caption shape, but only in the
 * offline split-multi-show-roundups.js backfill, which no workflow ran.
 *
 * This module plans the split (pure) and applies it to a file on disk. It is
 * called by every path that writes review text (collect-review-texts.js,
 * ingest-review-from-url.js,
 * ingest-urls.js) and by the split-multi-show-roundups.js backfill.
 *
 * Three strategies, first hit wins:
 *   1. caption  — multi-show-splitter.splitMultiShowArticle (unchanged).
 *   2. intro    — find where each in-window show is INTRODUCED (quoted title,
 *                 or the title right after a separator rule / at the start),
 *                 cut at the start of that sentence, then require every
 *                 section to be about its own show: it names its show more
 *                 often than any other planned show, is >= MIN_SECTION_CHARS
 *                 and >= MIN_SECTION_SHARE of the article.
 *   3. joint    — one running piece on two or three shows whose lede or
 *                 closing listing names them all (jointSections, BRO-5895).
 *                 Opt-in for now, see jointEnabled.
 * Candidate shows are limited to productions opening within the publish-date
 * window, in the same market as the file's own show (NYC vs London), so a
 * passing comparison to a decades-old production ("the much praised 'Our
 * Class'") never becomes a section. The file's own show must be one of the
 * sections: an article whose sections are all other shows is a misfiling,
 * handled by the wrong-show path, not here.
 */

const fs = require('fs');
const path = require('path');
const { dropWrongProductionProvenance } = require('./wrongproduction-provenance');
const { splitMultiShowArticle, loadShows, COMMON_WORD_SHOW_TITLES } = require('./multi-show-splitter');
const { normalizeTitle } = require('./title-match');

const MIN_TEXT_CHARS = 800;
const MIN_SECTION_CHARS = 600;
const MIN_SECTION_SHARE = 0.15;
// Publish-date window for candidate productions (days).
const WINDOW_BEFORE_DAYS = 150;
const WINDOW_AFTER_DAYS = 45;
const DAY_MS = 86400000;
const SIBLING_MAX_GAP_DAYS = 400;
// The first show's introduction must fall within this share of the article.
const FIRST_INTRO_MAX_SHARE = 0.4;
// A later section's show must be named within this many chars of its start.
const INTRO_LEAD_CHARS = 160;
const PIVOT_LEAD_CHARS = 60; // real WSJ pivot: "Dark and stormy night notwithstanding, “2:22"
const LEDE_COMPARISON_RE = /\b(?:cousin|sibling|unlike|compared (?:to|with)|reminiscent|echoes|echoing|recalls|reminds|predecessor|follow-?up to|sequel)\b/i;
// Partial texts can't be sectioned reliably (the missing tail may be the
// rest of the first show); invalid ones only when rejected for wrong/multi show.
const PARTIAL_TIERS = new Set(['truncated', 'excerpt', 'stub']);

const SEPARATOR_RE = /(?:[—–-]\s*){4,}|(?:\*\s*){3,}|(?:•\s*){3,}|(?:◆\s*){1,3}(?=\s)/g;

function marketOf(category) {
  const c = String(category || '').toLowerCase();
  if (c === 'broadway' || c === 'off-broadway') return 'nyc';
  if (c === 'west-end' || c === 'off-west-end') return 'london';
  return c || null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Title variants worth matching in prose: the full title and, for
 * "Main: Subtitle" / "Main (Of God)" titles, the main part when it is still
 * specific (>= 2 words). Returned as raw-text regex sources.
 */
function titleVariants(title) {
  const out = new Set();
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  out.add(t);
  const main = t.split(/\s*[:(]\s*/)[0].trim();
  if (main && main !== t && main.split(/\s+/).length >= 2) out.add(main);
  return [...out];
}

function titleRegexSource(variant) {
  // Words may be joined by any punctuation/space run in prose ("Brooklyn’s
  // Bridge", "Pre-Existing Condition"); a leading "The" is optional.
  const words = variant
    .replace(/^the\s+/i, '')
    .split(/[\s\-–—:,.;!?()]+/)
    .filter(Boolean)
    .map((w) => escapeRe(w).replace(/['’]/g, "['’]"));
  if (!words.length) return null;
  return `(?:the\\s+)?${words.join("[\\s\\-–—:,.;'’]*")}`;
}

/**
 * Build a matcher for one show. Single-word titles are only accepted when
 * capitalised as written, and only count as an INTRODUCTION when quoted; a
 * common-word title ("Six", "Company") is never matched bare at all.
 */
function buildShowMatcher(show) {
  const variants = titleVariants(show.title);
  const norm = normalizeTitle(show.title);
  const singleWord = norm.split(' ').length === 1;
  if (COMMON_WORD_SHOW_TITLES.has(norm) || COMMON_WORD_SHOW_TITLES.has(String(show.title || '').toLowerCase())) {
    return null;
  }
  if (singleWord && norm.length < 5) return null;
  const sources = variants.map(titleRegexSource).filter(Boolean);
  if (!sources.length) return null;
  const body = `(?:${sources.join('|')})`;
  const flags = singleWord ? 'g' : 'gi';
  return {
    show,
    singleWord,
    any: new RegExp(`(?<![\\w’'])${body}(?![\\w])`, flags),
    // Opening quote not glued to a word (so "Julio’s" is not an opener), and
    // the closing quote not followed by a letter ("Sting’s" is a possessive,
    // not a quoted title). A quoted title inside parentheses right after a
    // name is a credit ("Joe Mantello (“Other Desert Cities”)"), handled by
    // the caller.
    quoted: new RegExp(`(?<![\\w’'])[“"‘'*_]\\s*${body}\\s*[,.!?]?\\s*[”"’'*_](?![A-Za-z])`, flags),
  };
}

function countMatches(re, text) {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(text)) n++;
  return n;
}

function firstIndex(re, text, skip) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    if (!skip || !skip(m.index)) return m.index;
  }
  return -1;
}

/** "(“Title”)" or "(Title)": a credit reference, not an introduction. */
function isParenthetical(text, at) {
  return /\(\s*$/.test(text.slice(Math.max(0, at - 3), at));
}

// What follows a show's title in a capsule's run-listing header: "Through
// June 28 at the Hudson Theatre", "Open run at Second Stage's Hayes Theater".
const PHOTO_CREDIT_AFTER_RE = /^[\s.!?”"’,]{0,4}(?:Photo(?:graph)?s?|Credit)\s*(?::|by\b)/i;
// Case-sensitive, with a separator after the title, and a date or a venue
// ("at the ...") right after the keyword: prose such as "Two Girls, through
// its sheer wit, ..." or "Two Girls closes in January" is not a header.
const LISTING_HEADER_AFTER_RE = /^\s*[.:–—-]\s*(?:(?:Now )?Through|Until|Open(?:-ended)? run|In previews|Extended through|Closes|Closing)\b[^.,\n]{0,12}?(?:\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d|\bat\s+(?:the\s+)?\p{Lu})/u;
// A capsule header sits at a unit start: the text start, a new line, a
// sentence end, or the close of a WordPress photo caption.
const UNIT_END_BEFORE_RE = /(?:^|\n|[.!?][”"’]?|\[\/caption\])\s*$/;

/**
 * Offset of the first run-listing header naming this show ("Becky Shaw .
 * Open run at ...") at a unit start, or -1. Pure.
 */
function listingHeaderAt(m, text) {
  m.any.lastIndex = 0;
  let x;
  while ((x = m.any.exec(text))) {
    const end = x.index + x[0].length;
    if (!LISTING_HEADER_AFTER_RE.test(text.slice(end, end + 80))) continue;
    if (!UNIT_END_BEFORE_RE.test(text.slice(Math.max(0, x.index - 40), x.index))) continue;
    return x.index;
  }
  return -1;
}

/**
 * When a photo caption block ("[caption ...] Cast names. Photo by
 * ...[/caption]") ends right before `at`, its start, so the caption moves with
 * the capsule it illustrates; else undefined.
 */
function captionBlockStart(text, at) {
  const before = text.slice(Math.max(0, at - 600), at);
  if (!/\[\/caption\]\s*$/.test(before)) return undefined;
  const open = before.lastIndexOf('[caption');
  return open >= 0 ? at - before.length + open : undefined;
}

/** Start of the sentence containing `pos` (or the separator just before it). */
// A theatre listing line: street address, phone number, or price range.
const LISTING_LINE_RE = /\b\d+\s+[NSEW]\.?\s+\d+(?:st|nd|rd|th)\s+St\b|\b\d{3}-\d{3}-\d{4}\b|\$\d+(?:\.\d\d)?\s*-\s*\$\d+/;
const LISTING_MAX_LINE = 80;
const LISTING_LEDE_MAX = 400;

/**
 * Start of a listing block (2+ short listing paragraphs, optionally followed
 * by one short lede paragraph) that ends right at `cut`, or null. Never
 * reaches back past `floor`.
 */
function listingLedStart(text, cut, floor) {
  const paras = [];
  const re = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  const window = text.slice(floor, cut);
  let m;
  while ((m = re.exec(window))) paras.push({ at: floor + m.index, body: m[0].trim() });
  if (!paras.length) return null;
  let i = paras.length - 1;
  const isListing = (p) => p.body.length <= LISTING_MAX_LINE;
  if (!isListing(paras[i]) || !LISTING_LINE_RE.test(paras[i].body)) {
    if (paras[i].body.length > LISTING_LEDE_MAX) return null;
    i--; // one lede paragraph between the listing and the cut
  }
  let start = null;
  let listingHits = 0;
  while (i >= 0 && isListing(paras[i])) {
    if (LISTING_LINE_RE.test(paras[i].body)) listingHits++;
    start = paras[i].at;
    i--;
  }
  return listingHits >= 2 ? start : null;
}

function sentenceStart(text, pos) {
  let i = pos;
  while (i > 0) {
    const ch = text[i - 1];
    if (ch === '\n') break;
    const prev = text[i - 2] || '';
    const endsSentence = ch === '.' || ch === '!' || ch === '?'
      || ((ch === '”' || ch === '"') && (prev === '.' || prev === '!' || prev === '?'));
    if (endsSentence && /\s/.test(text[i] || ' ')) {
      // "Mr. X" style abbreviations are rare enough in review leads to ignore.
      break;
    }
    i--;
  }
  while (i < pos && /\s/.test(text[i])) i++;
  return i;
}

function stripSeparators(s) {
  return s.replace(SEPARATOR_RE, ' ').replace(/[ \t]+\n/g, '\n').replace(/\s{3,}/g, '\n\n').trim();
}

/**
 * Productions a review published on `publishDate` could be about, in the same
 * market as the file's own show.
 */
function candidateShows(shows, ownShow, publishDate) {
  const pub = require('./date-utils').toDateMs(publishDate) || Date.now();
  const market = ownShow ? marketOf(ownShow.category) : null;
  return shows.filter((s) => {
    if (!s || !s.id || !s.title) return false;
    if (ownShow && s.id === ownShow.id) return true;
    if (market && marketOf(s.category) !== market) return false;
    const od = Date.parse(s.openingDate || s.previewsStartDate || '');
    if (!od) return false;
    return od >= pub - WINDOW_BEFORE_DAYS * DAY_MS && od <= pub + WINDOW_AFTER_DAYS * DAY_MS;
  });
}

/**
 * Pick one production per normalized title (The Cherry Orchard has three
 * 2026 productions): the file's own show wins, else the one whose opening is
 * closest to the publish date.
 */
function dedupeProductions(cands, ownShowId, publishDate) {
  const pub = require('./date-utils').toDateMs(publishDate) || Date.now();
  const byTitle = new Map();
  for (const s of cands) {
    const key = normalizeTitle(s.title);
    const cur = byTitle.get(key);
    if (!cur) { byTitle.set(key, s); continue; }
    if (cur.id === ownShowId) continue;
    if (s.id === ownShowId) { byTitle.set(key, s); continue; }
    const d = (x) => Math.abs((Date.parse(x.openingDate || x.previewsStartDate || '') || 0) - pub);
    if (d(s) < d(cur)) byTitle.set(key, s);
  }
  return [...byTitle.values()];
}

/**
 * Strategy 2: introduction-point segmentation. Returns sections in the same
 * shape splitMultiShowArticle uses ({ showId, showTitle, sectionText,
 * anchorKind }) or [] when the article is not confidently multi-show.
 */
function introSections(text, shows, ownShowId, publishDate) {
  const ownShow = shows.find((s) => s.id === ownShowId) || null;
  if (!ownShow) return [];
  // Needs a real publish date, and the file's own production must be in the
  // window too: an old article misfiled under a revival (wrong production)
  // would otherwise "introduce" whatever else is running now.
  const pub = require('./date-utils').toDateMs(publishDate);
  if (!pub) return [];
  const ownOpen = Date.parse(ownShow.openingDate || ownShow.previewsStartDate || '');
  if (!ownOpen || ownOpen < pub - WINDOW_BEFORE_DAYS * DAY_MS || ownOpen > pub + WINDOW_AFTER_DAYS * DAY_MS) return [];
  const cands = dedupeProductions(candidateShows(shows, ownShow, publishDate), ownShowId, publishDate);
  const matchers = cands.map(buildShowMatcher).filter(Boolean);

  // Separator positions: a title right after a separator rule is an intro.
  const sepEnds = [];
  SEPARATOR_RE.lastIndex = 0;
  let sm;
  while ((sm = SEPARATOR_RE.exec(text))) sepEnds.push(sm.index + sm[0].length);

  // ALL-CAPS headings ("ARIAS WITH A TWIST ... THE CHERRY ORCHARD" in a
  // Theatrely capsule round-up whose extracted text lost its paragraphs).
  const headings = [];
  const HEADING_RE = /(?<![A-Za-z’'])[A-Z][A-Z0-9’'&:,.!\- ]{4,}[A-Z0-9](?![A-Za-z])/g;
  let hm;
  while ((hm = HEADING_RE.exec(text))) {
    const h = hm[0].trim();
    if (h.split(/\s+/).length < 2 && h.length < 8) continue;
    headings.push({ at: hm.index, norm: normalizeTitle(h), showId: null });
  }

  const intros = [];
  for (const m of matchers) {
    // An exact ALL-CAPS title heading is the strongest introduction there is.
    const norms = new Set(titleVariants(m.show.title).map((v) => normalizeTitle(v)));
    const head = headings.find((h) => !h.showId && norms.has(h.norm));
    if (head) {
      head.showId = m.show.id;
      intros.push({ m, at: head.at, afterSeparator: true, heading: true });
      continue;
    }
    // A run-listing header ("Becky Shaw . Open run at Second Stage's Hayes
    // Theater ... (3.5 stars)") opens a capsule as surely as a heading does
    // (BRO-6744: La Voce di New York's two-show column never split).
    const listingAt = listingHeaderAt(m, text);
    if (listingAt >= 0) {
      intros.push({ m, at: listingAt, afterSeparator: true, heading: true, cutAt: captionBlockStart(text, listingAt) });
      continue;
    }
    const quotedAt = firstIndex(m.quoted, text, (at) => isParenthetical(text, at));
    const anyAt = firstIndex(m.any, text, (at) => isParenthetical(text, at));
    let at = -1;
    if (quotedAt >= 0) at = quotedAt;
    if (!m.singleWord && anyAt >= 0) {
      // A bare multi-word title counts as an introduction at the very start
      // of the article or within the lead of a separated capsule.
      const leadOk = anyAt < 250 || sepEnds.some((e) => anyAt >= e && anyAt - e < 250);
      if (leadOk && (at < 0 || anyAt < at)) at = anyAt;
    }
    if (at < 0) continue;
    intros.push({ m, at, afterSeparator: sepEnds.some((e) => at >= e && at - e < 250) });
  }
  if (intros.length < 2) return [];
  intros.sort((a, b) => a.at - b.at);
  // The first show must be introduced near the top; a title first quoted
  // mid-article is a comparison inside a single review.
  if (intros[0].at > Math.max(400, text.length * FIRST_INTRO_MAX_SHARE)) return [];

  // Cut points: the start of the introducing sentence, or the separator just
  // before it when one sits in between.
  // With 2+ show headings the article is heading-structured: any OTHER heading
  // (a show we don't track, e.g. "VERY BLUE LIGHT") ends the section before it,
  // so its text is never folded into a tracked show's section.
  const headingStructured = headings.filter((h) => h.showId).length >= 2;
  const foreignHeads = headingStructured ? headings.filter((h) => !h.showId).map((h) => h.at) : [];
  const cuts = intros.map(({ at, heading, cutAt }, i) => {
    if (i === 0) return 0;
    if (heading) return Number.isFinite(cutAt) ? cutAt : at;
    const sep = sepEnds.filter((e) => e <= at && at - e < 250).pop();
    return sep !== undefined ? sep : sentenceStart(text, at);
  });
  // Every later section must open a unit of the article: right after a
  // separator rule, at a paragraph start, or with its title leading the
  // sentence (capsule headers like "‘Fallen Angels’ For the most ..."). A
  // title quoted mid-paragraph is a comparison, not a new review.
  for (let i = 1; i < intros.length; i++) {
    if (intros[i].afterSeparator) continue;
    const before = text.slice(Math.max(0, cuts[i] - 3), cuts[i]);
    const paragraphStart = cuts[i] === 0 || /\n\s*$/.test(before);
    const titleLeads = intros[i].at - cuts[i] <= 3;
    if (!paragraphStart && !titleLeads) return [];
    // A new review names its show up front; a paragraph that only gets to a
    // title later ("At Sunday's opening ... the original 'Jitney' ensemble")
    // is colour inside the same review (Sweat/Showbiz411, BRO-4431 review).
    if (intros[i].at - cuts[i] > INTRO_LEAD_CHARS) return [];
  }

  // A section opens with its own listing block + lede when the column puts
  // them first (WSJ Teachout: "Music Box Theatre, / 239 W. 45th St. / ... /
  // Ken Ludwig writes comfy farces ..." then "'Lend Me a Tenor,' last seen
  // ..."): move the cut back over them so they leave the previous section
  // (BRO-5198 ship-check, the-addams-family-2010 / lend-me-a-tenor-2010).
  for (let i = 1; i < cuts.length; i++) {
    const back = listingLedStart(text, cuts[i], Math.max(cuts[i - 1], intros[i - 1].at));
    if (back !== null && countMatches(intros[i - 1].m.any, text.slice(back, cuts[i])) === 0) cuts[i] = back;
  }

  const sections = [];
  for (let i = 0; i < intros.length; i++) {
    let end = i + 1 < cuts.length ? cuts[i + 1] : text.length;
    const foreign = foreignHeads.find((a) => a > intros[i].at && a < end);
    if (foreign !== undefined) end = foreign;
    const raw = text.slice(cuts[i], end);
    sections.push({ m: intros[i].m, raw, sectionText: stripSeparators(raw), afterSeparator: intros[i].afterSeparator });
  }

  // Validation: every section is ABOUT its show and big enough.
  const total = text.length;
  for (const sec of sections) {
    const own = countMatches(sec.m.any, sec.raw);
    // A capsule set off by a rule may name its show once; a section found only
    // by a quoted mention must keep talking about that show (one quoted
    // comparison, e.g. Icke's "Oedipus" in a review of The Other Place, is
    // not a review of it).
    if (own < (sec.afterSeparator ? 1 : 2)) return [];
    // A section may not mention any other planned show at all: a review of
    // one show that compares it to another running show (The Crucible vs
    // van Hove's A View From the Bridge, BRO-4431 ship-check) names the
    // first show again after the comparison; real capsules do not.
    for (const other of sections) {
      if (other === sec) continue;
      if (countMatches(other.m.any, sec.raw) > 0) return [];
    }
    if (sec.sectionText.length < MIN_SECTION_CHARS) return [];
    if (!headingStructured && sec.sectionText.length / total < MIN_SECTION_SHARE) return [];
  }
  if (!sections.some((s) => s.m.show.id === ownShowId)) return [];

  return sections.map((s) => ({
    showId: s.m.show.id,
    showTitle: s.m.show.title,
    sectionText: s.sectionText,
    anchorKind: 'intro',
  }));
}

/**
 * Prose matcher for the joint strategy. Wider than buildShowMatcher: a
 * spaced-dash subtitle splits off ("ANON – a tempest at our kitchen table"
 * is called "Anon" in reviews), and single-word titles of 4+ letters count
 * ("Fish", "Midnight"). Every match must start with a capital letter, so
 * "midnight" or "two girls" in running prose is not a title. Common-word
 * titles stay unmatched.
 */
function buildJointMatcher(show) {
  const title = String(show.title || '').replace(/\s+/g, ' ').trim();
  if (!title) return null;
  const norm = normalizeTitle(title);
  if (COMMON_WORD_SHOW_TITLES.has(norm) || COMMON_WORD_SHOW_TITLES.has(title.toLowerCase())) return null;
  const variants = new Set(titleVariants(title));
  const dashMain = title.split(/\s+[–—-]\s+/)[0].trim();
  if (dashMain && dashMain !== title) variants.add(dashMain);
  const sources = [];
  for (const v of variants) {
    const vNorm = normalizeTitle(v);
    if (!vNorm || COMMON_WORD_SHOW_TITLES.has(vNorm)) continue;
    if (vNorm.split(' ').length === 1 && vNorm.length < 4) continue;
    const src = titleRegexSource(v);
    if (src) sources.push(src);
  }
  if (!sources.length) return null;
  return { show, re: new RegExp(`(?<![\\w’'])(?:${sources.join('|')})(?![\\w])`, 'gi') };
}

// Rating stars and list punctuation right after a title ("Fish ****, Anon").
const AFTER_TITLE_RE = /^[\s*★☆½,;:]+/;
// A bare web address followed by a space: the last line of a credits block.
const WEB_ADDRESS_RE = /(?<![\w@/.-])(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|info|nyc|co\.uk|org\.uk)(?:\/[^\s]*)?(?=\s)/gi;
// What may follow a one-word title that opens a sentence for it to count:
// a star rating or a run listing ("Midnight Through Jan. 3 at ...").
const ONE_WORD_LEAD_OK_RE = /^[!?]?\s*(?:[*★☆]|(?:Through|Until|Closes|Extended|is (?:at|playing|running|now))\b)/;

/**
 * Sorted [start, end) spans where the matcher's title appears capitalised. A
 * one-word title that opens a sentence ("Fish are ...", "Midnight came")
 * only counts when quoted, star-rated or followed by its run listing.
 */
function jointMentions(m, text) {
  const out = [];
  m.re.lastIndex = 0;
  let x;
  while ((x = m.re.exec(text))) {
    const lead = x[0].replace(/^the\s+/i, '');
    if (!/^[A-Z0-9]/.test(lead)) continue;
    const end = x.index + x[0].length;
    if (!/\s/.test(lead) && sentenceStart(text, x.index) === x.index
      && !/[“"‘']\s*$/.test(text.slice(Math.max(0, x.index - 2), x.index))
      && !ONE_WORD_LEAD_OK_RE.test(text.slice(end, end + 12))) continue;
    out.push({ id: m.show.id, at: x.index, end });
  }
  return out;
}
const LISTING_SNIPPET_MAX = 300;
const MAX_TAIL_SHARE = 0.25;
// What a closing listing line carries: a star rating, run dates, a venue,
// an address, tickets or a running time.
const LISTING_SIGNAL_RE = /[★☆*]|\b(?:through|until|closes|extended|thru|theat(?:er|re)|playhouse|stage|tickets?|running time|\d+ (?:hours?|minutes?|mins?)|\d+\s+[A-Z]\w*\.? (?:St|Street|Ave|Avenue|Pl|Place|Lane))\b/i;
const HEAD_ONLY_MIN_SHARE = 0.25;

// The reviewed show's cast and creative team, normalised: one-word names
// ("Sting") and, per surname, the given names that precede it.
function creditedNames(show) {
  const single = new Set();
  const given = new Map();
  const first = new Map(); // BRO-7945: first name -> rest of the name ("kevin" -> "del aguila")
  for (const p of [...(show.cast || []), ...(show.creativeTeam || [])]) {
    const parts = normTitle((p && p.name) || '').split(' ').filter(Boolean);
    if (parts.length === 1) single.add(parts[0]);
    if (parts.length < 2) continue;
    const last = parts[parts.length - 1];
    if (!given.has(last)) given.set(last, new Set());
    given.get(last).add(parts.slice(0, -1).join(' '));
    if (!first.has(parts[0])) first.set(parts[0], new Set());
    first.get(parts[0]).add(parts.slice(1).join(' '));
  }
  return { single, given, first };
}

// A mention of a show titled after someone credited on the reviewed show
// that reads as that person: "Daniel Fish" or "Fish's staging".
function isCreditedPersonMention(text, mn, givenNames) {
  if (/^['’]s\b/.test(text.slice(mn.end, mn.end + 3))) return true;
  const before = normTitle(text.slice(Math.max(0, mn.at - 40), mn.at));
  for (const g of givenNames) if (before === g || before.endsWith(' ' + g)) return true;
  return false;
}

// A show titled after a credited person's FIRST name ("Kevin") read as that person: "Kevin del Aguila" (BRO-7945,
// a Fantasticks cast list split the review onto Kevin).
function isCreditedFirstNameMention(text, mn, rests) {
  const after = ` ${normTitle(text.slice(mn.end, mn.end + 60))} `;
  for (const r of rests) if (after.startsWith(` ${r} `)) return true;
  return false;
}

// Another show named only as an actor's earlier job ("coming off a run in “Hamilton,”", "‘Hamilton’ star
// Ann Actor") is not reviewed here. Two of those cut the LA Times review of Amélie in half and filed the rest on
// Hamilton (BRO-10427).
// Narrow on purpose: "“Anon” stars Kate Smith" and "known for his dry wit, directs “Anon”" are reviews of Anon.
const PAST_CREDIT_BEFORE_RE = /\b(?:coming off|(?:fresh|hot) (?:off|from)|best known (?:for|from)|starred in|(?:last|previously|recently) seen in|late of|alum(?:ni|nus|na)? of)\b[^.!?;,]{0,50}$/i;
const PAST_CREDIT_AFTER_RE = /^["”’',]{0,2} (?:star|alum(?:nus|na)?)\s+[A-Z]/;
function isPastCreditMention(text, mn) {
  return PAST_CREDIT_AFTER_RE.test(text.slice(mn.end, mn.end + 20))
    || PAST_CREDIT_BEFORE_RE.test(text.slice(Math.max(0, mn.at - 90), mn.at));
}

// "played Alexander Hamilton’s wife" names a person: a first name, mid-sentence, straight before an unquoted one-word
// title in the possessive. "Broadway Hamilton’s cast" is still the show.
const PERSON_NAME_BEFORE_RE = /[a-z,] (?!(?:Broadway|End|London|York|Chicago)\b)[A-Z][a-z]+ $/;
function isPersonPossessive(text, mn) {
  return !/\s/.test(text.slice(mn.at, mn.end)) && /^['’]s\b/.test(text.slice(mn.end, mn.end + 3))
    && PERSON_NAME_BEFORE_RE.test(text.slice(Math.max(0, mn.at - 40), mn.at));
}

/** Ids of the split's other shows whose every mention in the whole article is an earlier credit. */
function onlyPastCredits(data, shows) {
  const out = new Set();
  for (const id of data.multiShowSplitChildShowIds || []) {
    const show = shows.find((s) => s.id === id);
    const m = show && buildJointMatcher(show);
    const ms = m ? jointMentions(m, data.fullText) : [];
    const titles = ms.filter((mn) => !isPersonPossessive(data.fullText, mn));
    if (titles.length && titles.every((mn) => isPastCreditMention(data.fullText, mn))) out.add(id);
  }
  return out;
}

function normTitle(t) {
  return String(t).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Joint review whose FIRST show is named only in the lede (BRO-7044, WSJ
 * "The Unbelievers and 2:22 A Ghost Story"): the lede names both titles, the
 * first show's review then runs on character and actor names without ever
 * repeating its title, and one pivot sentence names the second show, whose
 * stretch (and the closing listing, which lists venues, not titles) runs to the
 * end. The strict path needs each show's own stretch to name its title, so it
 * saw the first show's lede mention as a comparison and gave up: the review
 * stayed on one show (BRO-6736 recurred).
 *
 * Fails closed, two shows only. The one big silence between title mentions
 * (>= SIDE_BY_SIDE_MIN_SHARE of the piece) separates a lede from a stretch:
 * before it the first-named show has 2+ mentions and the second show 1+, all
 * within the first FIRST_INTRO_MAX_SHARE of the text; after it only the second
 * show is named, 3+ times, opening on a pivot sentence that starts with its
 * title; and both resulting sections are >= MIN_SECTION_CHARS and
 * >= SIDE_BY_SIDE_MIN_SHARE of the piece.
 */
function ledeNamedFirstSections(text, byShow, mentions) {
  if (byShow.size !== 2 || mentions.length < 6) return [];
  let k = -1;
  let gap = 0;
  for (let i = 0; i + 1 < mentions.length; i++) {
    const g = mentions[i + 1].at - mentions[i].end;
    if (g > gap) { gap = g; k = i; }
  }
  if (k < 0 || gap < MIN_SECTION_CHARS || gap / text.length < SIDE_BY_SIDE_MIN_SHARE) return [];
  const lede = mentions.slice(0, k + 1);
  const stretch = mentions.slice(k + 1);
  const bId = stretch[0].id;
  const aId = [...byShow.keys()].find((id) => id !== bId);
  if (!aId || lede[0].id !== aId || stretch.some((mn) => mn.id !== bId) || stretch.length < 3) return [];
  if (lede.filter((mn) => mn.id === aId).length < 2 || !lede.some((mn) => mn.id === bId)) return [];
  // A joint lede introduces the two shows together; a backstory paragraph that
  // happens to name a sibling show does not put the two titles side by side.
  const ledeB = lede.filter((mn) => mn.id === bId);
  if (!ledeB.some((mb) => lede.some((ma) => ma.id === aId && Math.abs(mb.at - ma.end) <= 200 && !/[.!?]["”’]?\s/.test(text.slice(Math.min(ma.end, mb.at), Math.max(ma.end, mb.at)).replace(/\b(?:[A-Z]|St|Mr|Mrs|Dr)\.\s/g, ''))))) return [];
  if (lede[lede.length - 1].end > text.length * FIRST_INTRO_MAX_SHARE) return [];
  // The pivot sentence opens on the second show's title (a short lead-in at most
  // like "Dark nights notwithstanding,"), and the lede is not a comparison ("a louder
  // cousin in", "unlike"): a single review that opens by comparing to another
  // show names it twice and then never again (reviewer probe, BRO-7044).
  const cut = Math.max(sentenceStart(text, stretch[0].at), lede[lede.length - 1].end);
  if (stretch[0].at - cut > PIVOT_LEAD_CHARS) return [];
  if (LEDE_COMPARISON_RE.test(text.slice(0, cut))) return [];
  const first = text.slice(0, cut).trim();
  const second = text.slice(cut).trim();
  for (const part of [first, second]) {
    if (part.length < MIN_SECTION_CHARS || part.length / text.length < SIDE_BY_SIDE_MIN_SHARE) return [];
  }
  return [
    { showId: aId, showTitle: byShow.get(aId).show.title, sectionText: first, anchorKind: 'joint' },
    { showId: bId, showTitle: byShow.get(bId).show.title, sectionText: second, anchorKind: 'joint' },
  ];
}

/**
 * Strategy 3: a joint review. One critic covers two or three shows in one
 * running piece (NYT "Midnight" + "The Curious Case of Benjamin Button",
 * Theater Life's Good Time Charlie / Fish / Anon, BRO-5895): the lede or a
 * header names every show, each show then gets one stretch of prose that never
 * names the others, and a closing block lists each show's run. Neither
 * captions nor a per-show introduction mark the joins, so the cut goes at the
 * sentence where the prose moves to the next show's title.
 *
 * Fails closed: every show needs 2+ mentions, its stretch must be the only
 * place it is discussed (all other mentions sit in the head before the first
 * stretch or the tail after the last), and either the tail (at most a
 * quarter of the text) lists every show, or the head names every show,
 * nothing follows the stretches, they run in the head's order and each is
 * at least a quarter of the text.
 * Each section keeps its stretch plus its own line of the closing listing
 * (where a capsule column puts its star rating). The shared head is dropped:
 * it can hold the other shows' verdicts and stars.
 */
function jointSections(text, shows, ownShowId, publishDate, opts = {}) {
  const ownShow = shows.find((s) => s.id === ownShowId) || null;
  if (!ownShow) return [];
  const pub = require('./date-utils').toDateMs(publishDate);
  if (!pub) return [];
  const ownOpen = Date.parse(ownShow.openingDate || ownShow.previewsStartDate || '');
  // A first-seen date stands in for a missing publish date only when the
  // file was found within weeks of its own show opening: an old article
  // ingested late would otherwise be read against this season's shows.
  const before = opts.dateIsFirstSeen ? WINDOW_AFTER_DAYS : WINDOW_BEFORE_DAYS;
  if (!ownOpen || ownOpen < pub - before * DAY_MS || ownOpen > pub + WINDOW_AFTER_DAYS * DAY_MS) return [];
  const cands = dedupeProductions(candidateShows(shows, ownShow, publishDate), ownShowId, publishDate);

  const people = creditedNames(ownShow);
  const normText = ` ${normTitle(text)} `;
  const byShow = new Map();
  const captionMentions = [];
  for (const show of cands) {
    // Another show titled after someone credited on this one is that person,
    // not a second review: drop it outright for a one-word name ("Sting" for
    // The Last Ship), and drop the mentions that read as the person for a
    // surname ("Daniel Fish" directs Kramer/Fauci; "Fish" is also a show).
    const key = show.id === ownShowId ? '' : normTitle(show.title);
    if (people.single.has(key)) continue;
    // Once the piece names the person in full ("Daniel Fish"), a bare
    // surname later on ("Fish recreates...") is that person too (BRO-5942).
    if (people.given.has(key) && [...people.given.get(key)].some((g) => normText.includes(` ${g} ${key} `))) continue;
    const m = buildJointMatcher(show);
    if (!m) continue;
    // A photo caption ("From Bigfoot!. Photo: A. Photographer", Vulture,
    // BRO-6744) is page furniture, not prose: its mention would break the
    // second show's stretch in two.
    const isCaption = (mn) => PHOTO_CREDIT_AFTER_RE.test(text.slice(mn.end, mn.end + 16));
    const raw = jointMentions(m, text);
    let ms = raw.filter((mn) => !isCaption(mn));
    captionMentions.push(...raw.filter(isCaption));
    if (people.given.has(key)) ms = ms.filter((mn) => !isCreditedPersonMention(text, mn, people.given.get(key)));
    if (people.first.has(key)) ms = ms.filter((mn) => !isCreditedFirstNameMention(text, mn, people.first.get(key)));
    // skipLedeComparison turns this off too, so a split made before this rule is undone when the whole article comes back.
    if (show.id !== ownShowId && !opts.skipLedeComparison) ms = ms.filter((mn) => !isPastCreditMention(text, mn) && !isPersonPossessive(text, mn));
    if (ms.length >= 2) byShow.set(show.id, { show, mentions: ms });
  }
  if (byShow.size < 2 || !byShow.has(ownShowId)) return [];

  // One title inside another ("Fish" in "Big Fish") keeps the longer match.
  const all = [...byShow.values()].flatMap((v) => v.mentions)
    .sort((a, b) => a.at - b.at || (b.end - b.at) - (a.end - a.at));
  const kept = [];
  for (const mn of all) {
    if (kept.length && mn.at < kept[kept.length - 1].end) continue;
    kept.push(mn);
  }
  // A show whose mentions were all inside a longer title drops out, and the
  // 2-mention floor applies again to what survived.
  const survived = new Map();
  for (const mn of kept) survived.set(mn.id, (survived.get(mn.id) || 0) + 1);
  for (const id of [...byShow.keys()]) if ((survived.get(id) || 0) < 2) byShow.delete(id);
  if (byShow.size < 2 || !byShow.has(ownShowId)) return [];
  const mentions = kept.filter((mn) => byShow.has(mn.id));

  // Runs of consecutive mentions of one show.
  const runs = [];
  for (const mn of mentions) {
    const last = runs[runs.length - 1];
    if (last && last.id === mn.id) { last.lastEnd = mn.end; last.count++; continue; }
    runs.push({ id: mn.id, at: mn.at, lastEnd: mn.end, count: 1 });
  }
  runs.forEach((r, i) => { r.extent = (i + 1 < runs.length ? runs[i + 1].at : text.length) - r.at; });

  // The strict reading first (each show's own stretch names its title); a lede-named
  // first show (BRO-7044) is the fail-closed fallback when it finds nothing.
  const strictSections = () => {

    // Each show's stretch is its longest run; the stretches must sit side by side.
    const bodyIdx = [];
    for (const id of byShow.keys()) {
      let best = -1;
      runs.forEach((r, i) => { if (r.id === id && (best < 0 || r.extent > runs[best].extent)) best = i; });
      bodyIdx.push(best);
    }
    bodyIdx.sort((a, b) => a - b);
    for (let i = 1; i < bodyIdx.length; i++) {
      if (bodyIdx[i] !== bodyIdx[i - 1] + 1) return [];
    }
    const first = bodyIdx[0];
    const lastBody = bodyIdx[bodyIdx.length - 1];
    const head = runs.slice(0, first);
    const tail = runs.slice(lastBody + 1);
    // Either the tail lists every show, or (no tail at all) the head
    // introduces every show in the order their stretches run and each stretch
    // carries a real share of the piece: a single review whose lede compares
    // it to another show and which closes on a paragraph about that show is
    // not a joint review.
    const tailAll = new Set(tail.map((r) => r.id)).size === byShow.size;
    if (!tailAll) {
      if (tail.length) return [];
      const order = [];
      for (const r of head) if (!order.includes(r.id)) order.push(r.id);
      // BRO-6736 (New Yorker, "Marjorie Prime" then "Anna Christie"): a piece whose
      // lede names neither show's partner and has no listing is still two reviews
      // when every stretch names its show at least three times and holds a third
      // of the piece. The first stretch opens the article, so there is no lede
      // to compare against.
      const sideBySide = !opts.strictLede && head.length === 0 && bodyIdx.length >= 2
        && bodyIdx.every((i) => runs[i].count >= 3 && runs[i].extent / text.length >= SIDE_BY_SIDE_MIN_SHARE);
      if (order.join() !== bodyIdx.map((i) => runs[i].id).join() && !sideBySide) return [];
      // The last stretch runs to the end of the piece with nothing after it to
      // bound it, so one passing mention there is a closing aside, not a review.
      if (runs[bodyIdx[bodyIdx.length - 1]].count < 2) return [];
      // An earlier stretch named once must open on its title ("“Anon,” at MCC
      // Theater, is..."): a single mention inside a sentence about the other
      // show is a comparison ("unlike How to Dance in Ohio", BRO-5942).
      for (const i of bodyIdx) {
        if (runs[i].count < 2 && /[\p{L}\p{N}]/u.test(text.slice(sentenceStart(text, runs[i].at), runs[i].at))) return [];
      }
    }
    // With a closing listing, the EARLIEST stretch (the lede position) named only once or twice, in
    // a sentence carrying a comparison cue ("shares much with its ... cousin ..., Leopoldstadt"), is
    // a lede that compares to another show, not that show's stretch; a footer naming both shows does
    // not make it one (BRO-8272). Later stretches are left alone: "Unlike X, Y ..." is a normal pivot.
    // opts.skipLedeComparison turns this rule off: isStaleJointSplitOnWholeText asks whether it is
    // the rule (and nothing else) that stops the split (BRO-8292).
    if (tailAll && !opts.skipLedeComparison) {
      const r = runs[bodyIdx[0]];
      if (r.count <= 2) {
        const from = sentenceStart(text, r.at);
        const stop = /[.!?]["”’]?(?=\s|$)/g;
        stop.lastIndex = r.at;
        const e = stop.exec(text);
        const sentenceEnd = e && e.index - r.at < 400 ? e.index + e[0].length : Math.min(text.length, r.at + 200);
        // The cue must compare to ANOTHER show in the piece: "a stage star, not unlike Coward
        // himself" in a three-show Theater Life column compares the play to a person (BRO-8292).
        const sentence = text.slice(from, sentenceEnd);
        const namesOther = [...byShow.values()].some(({ show }) => {
          if (show.id === r.id) return false;
          const jm = buildJointMatcher(show);
          return !!jm && new RegExp(jm.re.source, jm.re.flags.replace('g', '')).test(sentence);
        });
        if (namesOther && LEDE_COMPARISON_RE.test(sentence)) return [];
      }
    }
    const minShare = tailAll ? MIN_SECTION_SHARE : HEAD_ONLY_MIN_SHARE;
    const cutAt = (runIdx) => {
      const r = runs[runIdx];
      const floor = runIdx > 0 ? runs[runIdx - 1].lastEnd : 0;
      let c = Math.max(sentenceStart(text, r.at), floor);
      if (c === floor && floor > 0) c += (text.slice(c).match(AFTER_TITLE_RE) || [''])[0].length;
      // A credits listing has no sentence end of its own ("...New York, NY
      // kingcharlesiiibroadway.com Keira Knightley in Thérèse Raquin"): its
      // web address ends it, so the cut goes after it and another show's
      // credits never open this section (Flipside, BRO-5942). Only a listing's
      // address counts: "fans who found it via Broadway.com will love X" keeps
      // its sentence whole.
      if (runIdx > 0) {
        const start = c;
        let m;
        WEB_ADDRESS_RE.lastIndex = start;
        while ((m = WEB_ADDRESS_RE.exec(text)) && m.index < r.at) {
          if (m.index + m[0].length <= r.at && LISTING_SIGNAL_RE.test(text.slice(start, m.index))) {
            c = m.index + m[0].length;
          }
        }
        while (c < r.at && /\s/.test(text[c])) c++;
      }
      return Math.min(c, r.at);
    };
    // With nothing before the first stretch, a second stretch that opens in
    // the sentence closing the first ("...Waiting for Godot," and Pinter's "No
    // Man's Land.") means the first stretch was only the opening that names
    // both shows: the review then interleaves them (BRO-5942). A transition
    // after a lede that already named them ("While Birthright explores...,
    // A Walk on the Moon...") is a real join.
    let transitionCut;
    if (!head.length && bodyIdx.length > 1
      && sentenceStart(text, runs[bodyIdx[1]].at) < runs[bodyIdx[0]].lastEnd) {
      // Two full reviews joined by a sentence naming both ("Whereas sentiment
      // is in abundance at Night Side Songs, it's in short supply at Bigfoot!",
      // Vulture, BRO-6744) is a real join when the closing listing gives each
      // show its run and the first stretch is a review on its own before that
      // sentence. The join sentence opens the second section.
      const join = sentenceStart(text, runs[bodyIdx[1]].at);
      const first = runs[bodyIdx[0]];
      const firstMentionsBefore = mentions.filter((mn) => mn.id === first.id && mn.at >= first.at && mn.end <= join).length;
      const firstLen = join - first.at;
      const realJoin = bodyIdx.length === 2 && tailAll && firstMentionsBefore >= 3
        && firstLen >= MIN_SECTION_CHARS && firstLen / text.length >= MIN_SECTION_SHARE;
      if (!realJoin) return [];
      transitionCut = join;
    }
    const cuts = bodyIdx.map(cutAt);
    if (transitionCut !== undefined) cuts[1] = transitionCut;
    // A section's own photo caption just before its cut opens that section
    // ("Kristolyn Lloyd in Bigfoot! Photo: A. Photographer Whereas ...").
    for (let i = 1; i < cuts.length; i++) {
      const id = runs[bodyIdx[i]].id;
      const cap = captionMentions.filter((c) => c.id === id && c.at < cuts[i] && cuts[i] - c.at < 300
        && !mentions.some((mn) => mn.at >= c.end && mn.at < cuts[i])).pop();
      if (!cap) continue;
      const prevEnd = Math.max(cuts[i - 1], ...mentions.filter((mn) => mn.at < cap.at).map((mn) => mn.end));
      const capStart = sentenceStart(text, cap.at);
      // A caption is a short credit line ("Ann Actor and Bo Player in X!"):
      // a sentence start further back is the end of the previous section's
      // prose, which never moves.
      if (capStart >= prevEnd && cap.at - capStart <= 120) cuts[i] = capStart;
    }
    if (cuts[0] > text.length * FIRST_INTRO_MAX_SHARE) return [];
    const bodyEnd = tail.length ? cutAt(lastBody + 1) : text.length;
    // The tail is a closing listing and page chrome, never a big share of the
    // piece: a single review that names the other show again near its end
    // would otherwise lose its own last paragraphs.
    if (text.length - bodyEnd > text.length * MAX_TAIL_SHARE) return [];

    const total = text.length;
    const sections = [];
    for (let i = 0; i < bodyIdx.length; i++) {
      const run = runs[bodyIdx[i]];
      const body = text.slice(cuts[i], i + 1 < cuts.length ? cuts[i + 1] : bodyEnd).trim();
      if (body.length < MIN_SECTION_CHARS || body.length / total < minShare) return [];
      // Its own line of the closing listing: from the title to the end of that
      // entry (a sentence end past 40 chars). A shared entry ("X and Y: Through
      // ...") stays whole; one that gives this show its own details before the
      // next show's title ("X ****, Y **") stops at that title.
      let listing = '';
      const tr = tail.find((r) => r.id === run.id);
      if (tr) {
        const from = tr.at;
        let to = Math.min(from + LISTING_SNIPPET_MAX, text.length);
        const stop = /[.!?](?=\s+[A-Z“"])/g;
        stop.lastIndex = from + 40;
        const s = stop.exec(text);
        if (s && s.index < to) to = s.index + 1;
        const entry = text.slice(from, to);
        // A closing sentence that merely names the shows again ("Fans of X
        // should go") is the review's own ending, not a listing.
        if (tailAll && !LISTING_SIGNAL_RE.test(entry)) return [];
        const nextTitle = mentions.find((mn) => mn.at > from && mn.at < to && mn.id !== run.id);
        if (nextTitle && LISTING_SIGNAL_RE.test(text.slice(tr.lastEnd, nextTitle.at))) to = nextTitle.at;
        listing = text.slice(from, to).trim().replace(/[\s,;“"]+$/, '');
      }
      sections.push({
        showId: run.id,
        showTitle: byShow.get(run.id).show.title,
        sectionText: listing ? `${body}\n\n${listing}` : body,
        anchorKind: 'joint',
      });
    }
    return sections;
  };
  const strict = strictSections();
  if (strict.length) return strict;
  if (opts.strictLede) return [];
  return ledeNamedFirstSections(text, byShow, mentions);
}

// A section's lede (caption + first sentence) may hand over from the previous
// show with a contrast word: "Whereas sentiment abounds at A, it's scarce at B".
const HANDOVER_LEAD_CHARS = 330;
const HANDOVER_WORD_RE = /\b(?:Whereas|Unlike|By contrast|In contrast)\b/;

// "How Shakespeare Saved My Life is at the Public Theater through October 25."
const RUN_LISTING_RE = /[^.!?\n]{0,160}\bis (?:at|playing at|running at|now at|in performance at)\b[^.!?\n]{0,120}\b(?:through|until|to)\b[^.!?\n]{0,60}\.?/gi;

/**
 * True when a caption section names another section's show. Photo captions
 * mark where a picture sits, not where one review ends: an essay that moves
 * between two shows (Vulture's How Shakespeare Saved My Life / Arias With a
 * Twist, BRO-4431) has both captions inside running text, and cutting at
 * them filed half of each review under the other show. The intro strategy
 * has the same rule. Closing run listings ("X is at ... through ...") are
 * ignored.
 */
// Vulture-style footer: "... Tags: vulture section lede theater review ... Most Viewed Stories ...".
function cutTagsFooter(text) {
  const at = text.lastIndexOf(' Tags: ');
  return at > text.length / 2 ? text.slice(0, at) : text;
}

function captionSectionsCrossTalk(sections, shows) {
  let talk = false;
  const byId = new Map(shows.map((sh) => [sh.id, sh]));
  const matchers = new Map();
  for (const sec of sections) {
    const show = byId.get(sec.showId);
    const m = show && buildShowMatcher(show);
    if (m) matchers.set(sec.showId, m);
  }
  sections.forEach((sec, i) => {
    // The page footer (tags, headline, newsletter chrome) names every show too.
    let body = cutTagsFooter(String(sec.sectionText || '')).replace(RUN_LISTING_RE, ' ');
    // A double review hands over from one show to the next in the new
    // section's lede ("Whereas sentiment abounds at Night Side Songs, it's in
    // short supply at Bigfoot!", BRO-6744): the opening sentence may name the
    // previous show without the essay being interwoven.
    if (i > 0 && HANDOVER_WORD_RE.test(body.slice(0, HANDOVER_LEAD_CHARS))) body = body.slice(HANDOVER_LEAD_CHARS);
    for (const [id, m] of matchers) {
      if (id === sec.showId) continue;
      if (countMatches(m.any, body) > 0) talk = true;
    }
  });
  return talk;
}

// "Broadway: Chess At the Imperial Theatre": the review-header line The
// Interested Bystander (and sibling blog-style columns) opens every show's
// section with, after a "Title (c) Photographer" caption (BRO-6744).
const HEADER_RE = /(?:Broadway|Off[- ]Broadway|Theat(?:er|re)|West End|Opera|Dance|Concert|Cabaret)\s*:\s*([^\n]{2,90}?)\s+At\s+(?:the\s+)?[A-Z]/g;
// "Becky Shaw . Open run at Second Stage's Hayes Theater (...). ***½" : La Voce
// di New York's per-show line, a title then a run note after a spaced period.
const LISTING_HEAD_RE = /([A-Z][\w'’:&,\- ]{1,80}?)\s\.\s+(?:Through|Open run|Limited run|Now playing|Extended through|Closes|Closing)\b/g;
// "Bughouse **/***** (two stars out of five)": La Voce di New York's per-show
// heading in a multi-play column (BRO-6736). The "Title . Through <date>" lines
// of that column CLOSE a section, so when these headings exist they are the
// only ones used.
const RATING_HEAD_RE = /([A-Z][\w'’:&,!\- ]{1,80}?)\s+\*{1,5}(?:½)?\/\*{5}\s*\([\w\- ]+stars? out of five\)/g;
const HEADER_REF_WINDOW_DAYS = 300;
const SIDE_BY_SIDE_MIN_SHARE = 0.3;

/**
 * Strategy 4 (header): one critic reviews several shows under repeated
 * "<Kind>: <Title> At <Venue>" headers. Every header bounds a section, even
 * for a show we do not track (its text must not leak into the previous
 * show's section). Returns { sections, headerCount }; sections only holds
 * tracked shows with a section of MIN_SECTION_CHARS or more.
 */
function headerSections(text, shows, ownShowId, publishDate) {
  const none = { sections: [], headerCount: 0 };
  const ownShow = shows.find((s) => s.id === ownShowId) || null;
  if (!ownShow) return none;
  let heads = [];
  const ratingHeads = [];
  RATING_HEAD_RE.lastIndex = 0;
  let rm;
  while ((rm = RATING_HEAD_RE.exec(text))) ratingHeads.push({ at: rm.index, end: rm.index + rm[0].length, title: rm[1].trim(), listing: false, rating: true });
  // BRO-10468: with a byline between the title and its stars, the rating heading would read "JK Clarke" as the show.
  const { findRunLineHeadings, runLineSpans } = require('./run-line-headings');
  const lines = findRunLineHeadings(text);
  const bylined = lines.length >= 2 && !!lines[0].bylined;
  if (bylined) {
    heads = [];
  } else if (ratingHeads.length >= 2) {
    heads = ratingHeads;
  } else {
    for (const re of [HEADER_RE, LISTING_HEAD_RE]) {
      re.lastIndex = 0;
      let hm;
      while ((hm = re.exec(text))) heads.push({ at: hm.index, end: hm.index + hm[0].length, title: hm[1].trim(), listing: re === LISTING_HEAD_RE });
    }
    // One header style per article: a post mixing both is not a column we can cut.
    if (new Set(heads.map((h) => h.listing)).size > 1) return none;
  }
  // Interested Bystander "<Title> (c) <Photographer>Theater: <Title> <venue>"
  // headings whose venue is not "At <Venue>" ("... Ma-Yi Theater Company at the
  // Public", BRO-6736: the Liberation post stayed whole under a wrong-production
  // flag). The section extractor's own headings bound every section; the show
  // name is the heading text before " at ".
  if (heads.length < 2 && !bylined) {
    const { findSectionHeadings } = require('./multi-show-section-extract');
    const bys = findSectionHeadings(text);
    // A generic heading the bystander headings do not cover is a boundary the
    // fallback would drop (ship-check): mixed formats are not cut.
    const covered = heads.every((h) => bys.some((b) => h.at >= b.start && h.at - b.start < 300));
    if (bys.length >= 2 && covered) {
      heads = bys.map((b) => {
        const title = b.title.split(/\s+at\s+/i)[0].trim();
        return { at: b.start, end: b.start, start: b.start, title, listing: false, bystander: true };
      });
    }
  }
  // BRO-10468: billing-line headings (Adrian Dimanlig, La Voce di New York).
  // Also over listing headings they cover: a listing heading cannot read "2:22 A Ghost Story" or "School Girls; Or, ..."
  // whole, nor a title ending in "!", and dropped those sections.
  if (heads.length < 2 || (!bylined && heads.every((h) => h.listing) && lines.length >= heads.length)) {
    if (lines.length >= 2 && heads.every((h) => lines.some((l) => h.at >= l.at - 5 && h.at <= l.end))) {
      const spans = runLineSpans(text, lines);
      heads = lines.map((l, i) => ({ at: l.at, end: l.end, start: spans[i].start, stop: spans[i].end, title: l.title, tail: l.tail, listing: false, runLine: true }));
    }
  }
  heads.sort((a, b) => a.at - b.at);
  if (heads.length < 2) return none;
  // Pull each header back over the photo that opens its section: a
  // "<Title> (c) Photographer" caption, or a WordPress [caption]...[/caption].
  heads.forEach((h, i) => {
    if (h.bystander || h.runLine) return; // already opens where its section does
    h.start = h.at;
    const floor = i ? heads[i - 1].end : 0;
    const before = text.slice(floor, h.at);
    if (h.listing) {
      if (/\[\/caption\]\s*$/.test(before)) {
        const open = before.lastIndexOf('[caption');
        if (open >= 0) h.start = floor + open;
      }
      return;
    }
    const winStart = Math.max(floor, h.at - 220);
    const win = text.slice(winStart, h.at);
    const j = win.lastIndexOf('(c)');
    if (j < 0) return;
    const t = h.title.toLowerCase();
    const k = win.toLowerCase().lastIndexOf(t, j);
    if (k >= 0 && j - (k + t.length) <= 2) h.start = winStart + k;
  });
  // Tracked productions near the article's date, one per normalized title.
  const dates = require('./date-utils');
  const pubMs = dates.toDateMs(publishDate);
  const ownOpen = Date.parse(ownShow.openingDate || ownShow.previewsStartDate || '');
  // An old article misfiled under a revival must not "introduce" the own show
  // (same guard as introSections); without a publish date the own opening is the reference.
  if (pubMs && ownOpen && (ownOpen < pubMs - WINDOW_BEFORE_DAYS * DAY_MS || ownOpen > pubMs + WINDOW_AFTER_DAYS * DAY_MS)) return none;
  const ref = pubMs || ownOpen;
  if (!ref) return none;
  const market = marketOf(ownShow.category);
  const cands = shows.filter((s) => {
    if (!s || !s.id || !s.title) return false;
    if (s.id === ownShowId) return true;
    if (market && marketOf(s.category) !== market) return false;
    const od = Date.parse(s.openingDate || s.previewsStartDate || '');
    return !!od && Math.abs(od - ref) <= HEADER_REF_WINDOW_DAYS * DAY_MS;
  });
  const byTitle = new Map();
  for (const s of dedupeProductions(cands, ownShowId, new Date(ref).toISOString())) {
    byTitle.set(normalizeTitle(s.title), s);
    for (const v of titleVariants(s.title)) if (!byTitle.has(normalizeTitle(v))) byTitle.set(normalizeTitle(v), s);
  }
  // A rating heading's captured title can run back over the previous sentence's
  // words; the heading is the longest trailing run of words that is a tracked title.
  for (const h of heads) {
    if (!h.rating) continue;
    const words = h.title.split(/\s+/);
    for (let k = 0; k < words.length; k++) {
      const cand = words.slice(k).join(' ');
      if (byTitle.has(normalizeTitle(cand))) {
        h.at += h.title.lastIndexOf(cand);
        h.start = h.at;
        h.title = cand;
        break;
      }
    }
  }
  // A run line's title is the last words before it ("... Photo: JT Anderson KEVIN!!!!!"), and the section opens there.
  // A capitals title may carry a performer or a subtitle round a colon ("RACHEL KALY: HOSPITAL HOUR").
  for (const h of heads) {
    if (!h.runLine || byTitle.has(normalizeTitle(h.title))) continue;
    const parts = h.tail
      ? [...h.title.matchAll(/\S+/g)].map((w) => h.title.slice(w.index))
      : h.title.includes(':') ? [h.title.slice(h.title.indexOf(':') + 1).trim(), h.title.split(':')[0].trim()] : [];
    const hit = parts.find((x) => byTitle.has(normalizeTitle(x)));
    if (!hit) continue;
    if (h.tail) {
      const shift = h.title.lastIndexOf(hit);
      for (const o of heads) if (o.stop === h.at) o.stop = h.at + shift;
      if (h.start === h.at) h.start = h.at + shift;
      h.at += shift;
    }
    h.title = hit;
  }
  const sections = [];
  const seen = new Set();
  heads.forEach((h, i) => {
    let show = byTitle.get(normalizeTitle(h.title));
    // A bystander heading runs on into its venue ("Did You Eat? Ma-Yi Theater
    // Company"): the one tracked title it starts with, as the extractor does.
    if (!show && h.bystander) {
      const n = normalizeTitle(h.title);
      const hits = [...new Set([...byTitle.keys()].filter((k) => k.length >= 4 && n.startsWith(k + ' ')).map((k) => byTitle.get(k)))];
      if (hits.length === 1) show = hits[0];
    }
    if (!show || seen.has(show.id)) return;
    const sectionText = text.slice(h.start, h.runLine ? h.stop : i + 1 < heads.length ? heads[i + 1].start : text.length).trim();
    if (sectionText.length < MIN_SECTION_CHARS) return;
    seen.add(show.id);
    sections.push({ showId: show.id, showTitle: show.title, sectionText, anchorKind: 'header' });
  });
  return { sections, headerCount: heads.length };
}

/**
 * The joint strategy is on by default after a corpus-wide dry run (BRO-5895).
 * opts.joint=false or MULTI_SHOW_JOINT=0 turns it off for new splits; a
 * parent it already split still re-trims with it.
 */
function jointEnabled(opts, data) {
  // A parent the joint strategy split re-trims the same way, or a refetch
  // that puts the whole article back would leave it holding every section.
  if (data && data.multiShowSplitParent === true && data.multiShowSplitAnchorKind === 'joint') return true;
  if (typeof opts.joint === 'boolean') return opts.joint;
  return process.env.MULTI_SHOW_JOINT !== '0';
}

/**
 * Plan the fan-out for one review file's data. Pure (shows passed in).
 * Returns null when the text is not a multi-show article, else
 * { ownSection, otherSections, strategy }.
 */
function isHumanJudged(data) {
  return !!(data.wrongShowManualClear || data.wrongShowOverride || data.wrongProductionManualClear
    || data.wrongProductionOverride || data.manualContentTier || data.humanReviewedWrongProduction === true
    || data.humanReviewScore != null || /manual|human|owner|admin/i.test(String(data.roundupFlagNote || data.roundupNote || ''))
    || /manual|human|owner|admin/i.test(`${data.rejectedBy || ''} ${data.wrongShowSource || ''}`));
}

/**
 * Did an automated verdict on this file name another planned section's show?
 * ('The scraped content is a review of "The Dinosaurs", not "The Monsters"'):
 * the proof the verdict was read off the WHOLE joint article, so trimming to
 * the file's own section retires it (BRO-6736).
 */
function verdictNamesOtherSection(data, otherSections) {
  const cv = data.contentVerification || {};
  const reason = ` ${normalizeTitle([data.wrongShowReason, data.wrongProductionReason, data.incompleteDetail, data.rejectionReason, cv.reasoning].filter(Boolean).join(' '))} `;
  return otherSections.some((o) => {
    const t = normalizeTitle(o.showTitle || '');
    return t.length >= 4 && reason.includes(` ${t} `);
  });
}

/**
 * A split parent whose fullText grew back past its trimmed length (a re-collect
 * restored the whole article, BRO-7044). The planner re-plans it; callers that
 * skip processed files must let it through too.
 */
function splitParentRegrew(data) {
  return !!(data && data.multiShowSplitParent && typeof data.fullText === 'string'
    && Number.isFinite(data.multiShowSplitTextLength)
    && data.fullText.length > data.multiShowSplitTextLength + 200);
}

function planMultiShowFanout(data, shows, opts = {}) {
  if (!data || typeof data !== 'object') return null;
  if (data.multiShowSplitChild) return null;
  // An undone split stays whole (a later heuristic change must not re-cut it).
  if (data.multiShowUnsplitAt) return null;
  // A column whose sections were filed by copy-multishow-section.js (BRO-5325)
  // stays whole: the scorer reads its own section at score time (BRO-5294),
  // and this planner's intro cut lands elsewhere in WSJ capsule columns.
  if (data.multiShowSplitMethod === 'venue-box') return null;
  if (data.multiShowSplitProcessed && !splitParentRegrew(data)) return null;
  // A critic's own verdict (hand clear or reject) is never overridden here.
  const humanJudged = isHumanJudged(data);
  // Aggregator round-ups quote many critics; they are not one critic's review.
  // An automated roundup / wrong-production flag on a column that reviews each
  // show under its own header is the one exception (header strategy only,
  // BRO-6744): the flags were set against the whole multi-show article.
  const autoExcluded = data.isRoundupArticle === true || data.wrongProduction === true;
  if (autoExcluded && humanJudged) return null;
  // A duplicate record of another file splits with that file, not again
  // under its own critic slot (BRO-5942: Theater Life "--unknown" copies).
  if (data.duplicateOf) return null;
  if (PARTIAL_TIERS.has(data.contentTier)) return null;
  if (data.contentTier === 'invalid' && !autoExcluded && !/wrong\s*show|multi[\s-]?show/i.test(data.contentTierReason || '')) return null;
  // The rejected article text a content check set aside (wrongFullText) is
  // the whole multi-show post: only the header strategy may read it.
  const fromRejected = !(typeof data.fullText === 'string' && data.fullText.length >= MIN_TEXT_CHARS)
    && typeof data.wrongFullText === 'string' && !humanJudged;
  const headerOnly = autoExcluded || fromRejected;
  const text = fromRejected ? String(data.wrongFullText) : data.fullText;
  if (typeof text !== 'string' || text.length < MIN_TEXT_CHARS) return null;
  const ownShowId = opts.ownShowId || data.showId;
  if (!ownShowId) return null;
  const showIds = new Set(shows.map((s) => s.id));

  let strategy = 'caption';
  let sections = headerOnly ? [] : splitMultiShowArticle(text, shows).filter((s) => showIds.has(s.showId));
  // A caption can name a same-titled production from another year (three-houses-2026
  // vs the-lonely-few-2024): a sibling must open within a year of the file's own show.
  const ownForDates = shows.find((s) => s.id === ownShowId);
  const ownOpenMs = ownForDates ? Date.parse(ownForDates.openingDate || ownForDates.previewsStartDate || '') : NaN;
  if (Number.isFinite(ownOpenMs)) {
    const byId = new Map(shows.map((s) => [s.id, s]));
    sections = sections.filter((sec) => {
      if (sec.showId === ownShowId) return true;
      const od = Date.parse((byId.get(sec.showId) || {}).openingDate || '');
      return !Number.isFinite(od) || Math.abs(od - ownOpenMs) <= SIBLING_MAX_GAP_DAYS * DAY_MS;
    });
  }
  let trimOnly = false;
  // Captions already showed one essay moving between the shows (BRO-4431):
  // no later strategy may cut it either.
  const interwoven = sections.length >= 2 && captionSectionsCrossTalk(sections, shows);
  if (interwoven) sections = [];
  if (sections.length < 2 || !sections.some((s) => s.showId === ownShowId)) {
    strategy = 'header';
    const h = headerSections(text, shows, ownShowId, data.publishDate);
    sections = h.sections;
    // Headers for untracked shows still prove the post is a multi-show column.
    trimOnly = sections.some((s) => s.showId === ownShowId) && h.headerCount >= 2;
  }
  if (!headerOnly && !trimOnly && sections.length < 2 && !interwoven) {
    strategy = 'intro';
    sections = introSections(text, shows, ownShowId, data.publishDate);
  }
  // A file an automated check rejected off the WHOLE joint article may use the
  // joint strategy when that verdict names another section's show (BRO-6736:
  // the-monsters held the Dinosaurs+Monsters column flagged "review of The Dinosaurs").
  const wholePostVerdict = autoExcluded && !humanJudged && !fromRejected;
  if ((!headerOnly || wholePostVerdict) && !trimOnly && sections.length < 2 && !interwoven && jointEnabled(opts, data)) {
    strategy = 'joint';
    sections = jointSections(text, shows, ownShowId, data.publishDate || data.firstSeenAt, { dateIsFirstSeen: !data.publishDate, strictLede: headerOnly, skipLedeComparison: opts.skipLedeComparison === true });
    if (headerOnly && !verdictNamesOtherSection(data, sections.filter((x) => x.showId !== ownShowId))) sections = [];
  }
  if (sections.length < 2 && !trimOnly) return null;
  // The last section carries the page footer (newsletter/subscribe chrome).
  const { stripTrailingJunk } = require('./text-cleaning');
  sections = sections.map((sec) => ({ ...sec, sectionText: stripTrailingJunk(cutTagsFooter(sec.sectionText)) || sec.sectionText }));
  const ownSection = sections.find((s) => s.showId === ownShowId);
  if (!ownSection) return null;
  const otherSections = sections.filter((s) => s.showId !== ownShowId);
  return { ownSection, otherSections, strategy, trimOnly: trimOnly && strategy === 'header' && otherSections.length === 0, text };
}

function wordCount(s) {
  return String(s || '').split(/\s+/).filter(Boolean).length;
}

/**
 * PURE. Paywall verdict on the whole article about to be split (BRO-7389):
 * true / false on a hard-paywall URL, null elsewhere (no opinion).
 */
function splitSourceComplete(data) {
  const pc = require('./paywall-completeness');
  const text = (data && (data.fullText || data.wrongFullText)) || '';
  if (!text || !pc.isHardPaywallUrl(data.url)) return null;
  return pc.assessPaywallCompleteness(text, data.url, { criticName: data.criticName, category: data.category }).complete;
}

function rewriteParent(data, ownSection, childShowIds, now = new Date().toISOString()) {
  const out = { ...data };
  out.fullText = ownSection.sectionText;
  out.wordCount = wordCount(ownSection.sectionText);
  out.textWordCount = out.wordCount;
  out.multiShowSplitProcessed = now;
  out.multiShowSplitParent = true;
  out.multiShowSplitChildShowIds = childShowIds;
  out.multiShowSplitAnchorKind = ownSection.anchorKind;
  out.multiShowSplitOriginalLength = (data.fullText || data.wrongFullText || '').length;
  // Lets the planner notice a later re-collection that put the whole article
  // back into fullText (the processed marker survives merges) and re-trim.
  out.multiShowSplitTextLength = out.fullText.length;
  // BRO-7389: the whole article's own paywall verdict, so a later check on
  // the (always shorter) section judges the article, not the section.
  const sourceVerdict = splitSourceComplete(data);
  if (sourceVerdict != null) out.multiShowSplitSourceComplete = sourceVerdict;
  else delete out.multiShowSplitSourceComplete;
  out.multiShowSplitSectionHash = require('./paywall-completeness').sectionTextHash(out.fullText);

  // A rating an LLM read off the whole multi-show article may be another
  // show's: the Observer's Plaza Suite row carried Till the Stars Come Down's
  // 4/5, and the rebuild ranks a stored rating above every score (BRO-5942).
  if (out.originalScore != null && /^llm/i.test(String(out.originalScoreSource || ''))) {
    require('./verified-original-score').applyVerifiedOriginalScore(out, null,
      'multi-show split: an LLM read this rating from the whole multi-show article (BRO-5942)');
  }

  // Clear wrongShow if it was set for being a multi-show roundup — the file's
  // text is now just its own show's section. Preserve any manual review state.
  const humanVerdict = /manual|human|owner|admin/i.test(`${out.rejectedBy || ''} ${out.wrongShowSource || ''}`);
  if (out.wrongShow === true && !out.wrongShowManualClear && !out.wrongShowOverride && !humanVerdict) {
    delete out.wrongShow;
    delete out.wrongShowReason;
    delete out.rejectedAt;
    delete out.rejectedBy;
    delete out.rejectionReason;
    delete out.rejectionReasoning;
    out.wrongShowClearedBy = 'multi-show-splitter';
    out.wrongShowClearedAt = now;
  }

  // Header strategy (BRO-6744): the automated roundup / wrong-production /
  // wrong-content verdicts were read off the WHOLE multi-show post. The file
  // now holds only its own section, so retire them. The content check's own
  // verdict is rewritten too, or the rebuild would promote it straight back.
  if (ownSection.anchorKind === 'header' || ownSection.anchorKind === 'joint') {
    const hadFlag = out.isRoundupArticle === true || out.wrongProduction === true || out.wrongShow === true;
    if (out.isRoundupArticle === true) {
      out.isRoundupArticle = false;
      out.roundupArticleClearedNote = `[${now.slice(0, 10)} multi-show-splitter: flag was set on the whole multi-show post, text is now one show's section (BRO-6744)]`;
    }
    delete out.roundupNote;
    delete out.roundupArticleReason;
    // BRO-7575: a human-held flag ('manual' provenance) keeps both flag and
    // trail; dropping only one half strands an orphan or erases the human verdict.
    if (out.wrongProductionProvenance !== 'manual') {
      delete out.wrongProduction;
      delete out.wrongProductionReason;
      dropWrongProductionProvenance(out);
    }
    if (!humanVerdict && !out.wrongShowManualClear && !out.wrongShowOverride) { delete out.wrongShow; delete out.wrongShowReason; }
    delete out.wrongFullText;
    delete out.incompleteReason;
    delete out.incompleteDetail;
    delete out.tierReason;
    if (out.contentVerification && typeof out.contentVerification === 'object') {
      out.contentVerification = { ...out.contentVerification, wrongProduction: false, wrongArticle: false, staleWholePostVerdict: true, staleWholePostVerdictAt: now };
    }
    delete out.contentVerificationPromoted;
    if (out.rejectionReason && !humanVerdict && /^(?:ensemble|collector|llm|cv|content-verif|auto)/i.test(String(out.rejectedBy || ''))) {
      for (const k of ['rejectedAt', 'rejectedBy', 'rejectionReason', 'rejectionReasoning']) delete out[k];
    }
    if (hadFlag) {
      out.wrongShowClearedBy = 'multi-show-splitter';
      out.wrongShowClearedAt = now;
    }
    if (!out.manualContentTier) {
      out.contentTier = 'complete';
      out.contentTierReason = 'multi-show-split: trimmed to own show section';
    }
    out.isFullReview = true;
    out.textStatus = 'complete';
    out.textQuality = 'full';
  }

  // The file is now SINGLE-show after trimming — clear isMultiShowReview so
  // the LLM-scoring trim/skip path doesn't re-trim already-trimmed text.
  if (out.isMultiShowReview === true) {
    delete out.isMultiShowReview;
    delete out.multiShowReason;
    out.multiShowReviewClearedBy = 'multi-show-splitter';
  }

  // contentTier was likely 'invalid' from a wrongShow rejection — the trimmed
  // text is a valid single-show section now. Only override invalid-with-
  // wrong-show-reason; preserve genuine truncated/stub/manual verdicts.
  if (out.contentTier === 'invalid' && /wrong\s*show|multi[\s-]?show/i.test(out.contentTierReason || '')) {
    out.contentTier = 'complete';
    out.contentTierReason = 'multi-show-split: trimmed to own show section';
  }

  // Always re-score after a split — the trimmed text is materially different
  // from whatever was scored before (or unscored). A critic-published
  // originalScore stays on the parent (the file the article was filed under),
  // unless an LLM extracted it (cleared above), and is never copied to
  // children: it can't be attributed to one section.
  require('./rescore-flagging').markRescoreNeeded(out, out.rescoreReason || 'multi-show-split: text trimmed to own section', now, { requeue: true });
  out.needsRescoreReason = 'multi-show-split: text trimmed to own section';
  delete out.ensembleData;
  delete out.llmScore;
  return out;
}

function buildChild(parentData, section, parentShowId, now = new Date().toISOString()) {
  const child = {
    showId: section.showId,
    outletId: parentData.outletId,
    outlet: parentData.outlet,
    criticName: parentData.criticName,
    url: parentData.url,
    publishDate: parentData.publishDate,
    fullText: section.sectionText,
    source: 'multi-show-split',
    contentTier: 'complete',
    contentTierReason: `Split from multi-show review originally filed under ${parentShowId}`,
    wordCount: wordCount(section.sectionText),
    isFullReview: true,
    textStatus: 'complete',
    textQuality: 'full',
    multiShowSplitChild: true,
    multiShowSplitParentShowId: parentShowId,
    multiShowSplitAnchorKind: section.anchorKind,
    multiShowSplitProcessed: now,
    needsRescoreReason: 'multi-show-split: new child file, awaiting scoring',
  };
  // BRO-7389: same section/article record the parent carries.
  child.multiShowSplitTextLength = section.sectionText.length;
  child.multiShowSplitSectionHash = require('./paywall-completeness').sectionTextHash(section.sectionText);
  const wholeText = parentData.fullText || parentData.wrongFullText || '';
  if (wholeText) child.multiShowSplitOriginalLength = wholeText.length;
  const sourceVerdict = splitSourceComplete(parentData);
  if (sourceVerdict != null) child.multiShowSplitSourceComplete = sourceVerdict;
  if (parentData.textFetchedAt) child.textFetchedAt = parentData.textFetchedAt;
  if (parentData.firstSeenAt) child.firstSeenAt = parentData.firstSeenAt;
  child.textWordCount = child.wordCount;
  require('./rescore-flagging').markRescoreNeeded(child, child.needsRescoreReason, now);
  return child;
}

/**
 * An existing file at the child path blocks the write unless it is a textless
 * stub for the SAME article (e.g. a discovery stub the listing poller filed),
 * in which case the section text fills it.
 */
// One article whatever its scheme, www prefix, query, hash or trailing slash.
function urlKey(u) {
  return String(u).trim().replace(/[?#].*$/, '').replace(/\/+$/, '')
    .replace(/^https?:\/\/(?:www\.)?/i, '').replace(/^[^/]+/, (h) => h.toLowerCase());
}

/** An automated "not a review" whose reason is that the article reviews ANOTHER of its own sections' shows. */
function wholeArticleNonReview(data, otherSections) {
  return data.isNonReview === true && /^CV-promoted\b/.test(String(data.isNonReviewReason || ''))
    && verdictNamesOtherSection({ wrongShowReason: `${data.isNonReviewReason} ${data.wrongShowReason || ''}` }, otherSections);
}

/**
 * A held sibling (same article already filed under that show) still holds the
 * whole article when its text is well past its section and opens with it.
 * Never a record a person or another verdict owns.
 */
function heldSiblingNeedsTrim(existing, sec, parentShowId, otherSections = []) {
  if (!existing || existing.unreadable || typeof existing.fullText !== 'string') return false;
  // A child THIS parent's split created, whose text a re-collect put back to the
  // whole article (BRO-7044: the opening-night poller refetched the WSJ joint review
  // into the 2:22 child), is trimmed again; any other processed split is left alone.
  const ownChild = !!parentShowId && existing.multiShowSplitChild === true
    && existing.multiShowSplitParentShowId === parentShowId;
  if ((existing.multiShowSplitProcessed && !ownChild) || existing.multiShowUnsplitAt) return false;
  // Only a hand score or lock stops a TEXT trim; a manual production clear is
  // about the production, not the text, and survives rewriteParent.
  if (existing._locked === true || existing.humanReviewScore != null || existing.manualContentTier
    || existing.duplicateOf) return false;
  // "Not a review of this show, it reviews The Steel Man": an automated verdict read off the whole article (BRO-10468).
  if (existing.isNonReview === true && !wholeArticleNonReview(existing, otherSections)) return false;
  // A person's REJECT (override, owner note, human-reviewed wrong production) blocks the trim;
  // only the manual-clear flags are let through.
  const { wrongShowManualClear, wrongProductionManualClear, ...rest } = existing; // eslint-disable-line no-unused-vars
  if (isHumanJudged(rest)) return false;
  if (existing.fullText.length < sec.sectionText.length + 200) return false;
  const squash = (t) => String(t).replace(/\s+/g, ' ').trim();
  return squash(existing.fullText).includes(squash(sec.sectionText).slice(0, 60));
}

function childWriteDecision(existing, parentData) {
  if (!existing) return 'create';
  const sameUrl = existing.url && parentData.url && urlKey(existing.url) === urlKey(parentData.url);
  const textless = !existing.fullText || String(existing.fullText).length < 300;
  if (sameUrl && textless) return 'fill';
  // An empty placeholder with no URL at this outlet--critic slot, unless a
  // person or a guard already judged it (lock, hand score, exclusion flag).
  const judged = existing._locked || existing.humanReviewScore != null || existing.originalScore != null || existing.manualContentTier
    || existing.wrongShow || existing.wrongProduction || existing.isNonReview || existing.duplicateOf
    || existing.isRoundupArticle;
  if (!existing.url && textless && !judged) return 'fill';
  // The same article already filed under that show (e.g. the original
  // parent when this section was re-ingested under another show).
  if (sameUrl) return 'held';
  return 'skip';
}

// Whether a fan-out result moves any text: some sibling section is written or
// already held. When every sibling slot holds a different review, apply
// leaves the article whole, so a dry run must not count it as splittable.
function fanoutMovesText(fan) {
  return !!(fan && fan.applied && (fan.trimOnly || fan.children.some((c) => c.action === 'create' || c.action === 'fill' || c.action === 'held' || c.action === 'held-trim')));
}

/**
 * The parent re-planned over the whole article a split CHILD got back (BRO-7052 path). The parent's
 * own text-quality fields describe its trimmed section, not this article: a short last section the
 * classifier called "truncated" made the planner refuse every re-trim, so the child kept scoring the
 * whole article (BRO-8644: WBUR 1972 child carried The Wash's pull quote). The child's tier is the
 * one that describes the text being planned.
 */
const TEXT_TIER_FIELDS = ['contentTier', 'contentTierReason', 'textQuality', 'textStatus', 'isFullReview'];
function parentWithRestoredText(parent, child) {
  const out = { ...parent, fullText: child.fullText };
  for (const k of TEXT_TIER_FIELDS) {
    if (child[k] !== undefined) out[k] = child[k];
    else delete out[k];
  }
  return out;
}

function trimHeldSibling(childPath, existing, sec, otherShowIds, now) {
  const trimmed = rewriteParent(existing, sec, otherShowIds, now);
  // heldSiblingNeedsTrim let it through only because that verdict was about the rest of the article.
  if (existing.isNonReview === true) {
    for (const k of ['isNonReview', 'isNonReviewReason', 'rejectionReason', 'rejectedBy', 'rejectedAt', 'rejectionReasoning']) delete trimmed[k];
    if (trimmed.contentVerification) trimmed.contentVerification = { ...trimmed.contentVerification, articleType: 'review', isValid: true };
  }
  // A restored child of this split stays a child, not a second parent.
  if (existing.multiShowSplitChild === true) {
    delete trimmed.multiShowSplitParent;
    delete trimmed.multiShowSplitChildShowIds;
  }
  // Keep the restored article so the trim remains reversible.
  trimmed.multiShowWholeArticleText = existing.fullText;
  return require('./review-write-guard').safeWriteReview(childPath, trimmed, { merge: false, force: true });
}

/**
 * Apply the fan-out to a file on disk. `reviewTextsDir` is the root holding
 * {showId}/ dirs. Returns { applied, parentRewritten, children: [{showId, action}] }.
 * With dryRun nothing is written.
 */
function applyMultiShowFanoutToFile(filePath, opts = {}) {
  const shows = opts.shows || loadShows();
  const reviewTextsDir = opts.reviewTextsDir || path.dirname(path.dirname(filePath));
  const dryRun = !!opts.dryRun;
  const result = { applied: false, parentRewritten: false, children: [], strategy: null };
  let data;
  try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return result; }
  const ownShowId = data.showId || path.basename(path.dirname(filePath));
  // BRO-7052: a collector may restore the article in ONLY a split child.
  // Re-plan in its parent's context using that restored body, without
  // rewriting the unchanged parent or touching any other sibling.
  if (data.multiShowSplitChild === true) {
    const parentShowId = data.multiShowSplitParentShowId;
    if (!parentShowId || !shows.some((s) => s.id === parentShowId)) return result;
    let parent;
    try { parent = JSON.parse(fs.readFileSync(path.join(reviewTextsDir, parentShowId, path.basename(filePath)), 'utf8')); } catch { return result; }
    if (parent.multiShowSplitParent !== true || parent.multiShowSplitChild
      || !parent.multiShowSplitChildShowIds?.includes(ownShowId)
      || !data.url || !parent.url || urlKey(data.url) !== urlKey(parent.url)) return result;
    const parentPlan = planMultiShowFanout(parentWithRestoredText(parent, data), shows, { ownShowId: parentShowId, joint: opts.joint });
    const sec = parentPlan && parentPlan.otherSections.find((s) => s.showId === ownShowId);
    if (!sec || !heldSiblingNeedsTrim(data, sec, parentShowId)) return result;
    const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');
    if (findBlockedEntry(loadBlocklist(path.dirname(filePath)), data.url)) return result;
    if (!dryRun) {
      const otherShowIds = [parentShowId, ...parentPlan.otherSections.map((s) => s.showId).filter((id) => id !== ownShowId)];
      const write = trimHeldSibling(filePath, data, sec, otherShowIds, new Date().toISOString());
      if (!write || write.wrote === false) return result;
    }
    result.applied = true;
    result.strategy = parentPlan.strategy;
    result.children.push({ showId: ownShowId, action: 'held-trim', chars: sec.sectionText.length });
    return result;
  }
  const plan = planMultiShowFanout(data, shows, { ownShowId, joint: opts.joint });
  if (!plan) {
    if (!dryRun && isWholeArticleBackOnBadSplit(data, shows)) {
      result.unsplit = unsplitArticle(filePath, data, reviewTextsDir, ownShowId);
    } else if (!dryRun && isStaleJointSplitOnWholeText(data, shows, ownShowId)) {
      // BRO-8272: a joint split the planner no longer makes (a lede that only compares to
      // the other show) left a parent holding the whole article again with split markers.
      result.unsplit = unsplitArticle(filePath, data, reviewTextsDir, ownShowId, { combined: false, notReviewed: onlyPastCredits(data, shows) });
    } else if (opts.joint !== false) {
      fileJointCopies(filePath, data, { shows, reviewTextsDir, ownShowId, dryRun, result });
    }
    return result;
  }
  result.applied = true;
  result.strategy = plan.strategy;
  const now = new Date().toISOString();
  const fileName = path.basename(filePath);

  const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');
  const { safeWriteReview } = require('./review-write-guard');
  let written = 0;
  let held = 0;
  for (const sec of plan.otherSections) {
    const childDir = path.join(reviewTextsDir, sec.showId);
    const childPath = path.join(childDir, fileName);
    let existing = null;
    if (fs.existsSync(childPath)) {
      try { existing = JSON.parse(fs.readFileSync(childPath, 'utf8')); } catch { existing = { unreadable: true }; }
    }
    // An operator-deleted URL (poller-blocklist, BRO-3247 class) stays deleted.
    let decision = data.url && findBlockedEntry(loadBlocklist(childDir), data.url) ? 'blocked' : childWriteDecision(existing, data);
    result.children.push({ showId: sec.showId, action: decision, chars: sec.sectionText.length });
    if (decision === 'held') {
      held++;
      // BRO-6736: the sibling already holds this URL, but possibly as the WHOLE
      // article (stored before any split); leaving it whole scores the other
      // sections into it and keeps a "review of <other show>" verdict alive.
      if (heldSiblingNeedsTrim(existing, sec, ownShowId, [plan.ownSection, ...plan.otherSections.filter((o) => o.showId !== sec.showId)])) {
        result.children[result.children.length - 1].action = 'held-trim';
        if (!dryRun) {
          trimHeldSibling(childPath, existing, sec, [ownShowId, ...plan.otherSections.map((o) => o.showId).filter((id) => id !== sec.showId)], now);
        }
      }
      continue;
    }
    if (dryRun || decision === 'skip' || decision === 'blocked') continue;
    // The article the planner actually split (it falls back to wrongFullText
    // when fullText is too short), so the child records that article's verdict.
    const child = buildChild(plan.text === data.fullText ? data : { ...data, fullText: plan.text }, sec, ownShowId, now);
    // A 3-show article's children name each other, so the URL-ownership guard
    // treats every section as one review filed per show (BRO-5895).
    const siblings = plan.otherSections.map((o) => o.showId).filter((id) => id !== sec.showId);
    if (siblings.length) child.multiShowSplitSiblingShowIds = siblings;
    // A filled stub keeps its discovery source but records where its text came
    // from (BRO-5325: a web-search-only stub stays unscoreable otherwise).
    const toWrite = decision === 'fill'
      ? { ...existing, ...child, source: existing.source || child.source, publishDate: child.publishDate || existing.publishDate, sources: [...new Set([].concat(existing.sources || [], existing.source || [], 'multi-show-split').filter(Boolean))] }
      : child;
    fs.mkdirSync(childDir, { recursive: true });
    const w = safeWriteReview(childPath, toWrite);
    if (w && w.wrote !== false) written++;
    else result.children[result.children.length - 1].action = `refused:${(w && w.skipped) || 'write-guard'}`;
  }

  // Only trim the parent when another section now lives somewhere: written
  // in this run, or the same article already held under that show (a
  // section re-ingested after its sibling was split earlier). When every
  // sibling slot holds a DIFFERENT review (or was refused), the article stays
  // whole rather than losing text no file holds.
  if (plan.trimOnly) result.trimOnly = true;
  if (!dryRun && written + held === 0 && !plan.trimOnly) return result;
  const parent = rewriteParent(plan.text === data.fullText ? data : { ...data, fullText: plan.text }, plan.ownSection, plan.otherSections.map((s) => s.showId), now);
  result.parentRewritten = true;
  // Deliberate text trim: replace (not merge) so the stale whole-article
  // llmScore/ensembleData really go; the guard's other checks still apply.
  if (!dryRun) safeWriteReview(filePath, parent, { merge: false, force: true });
  return result;
}

/**
 * BRO-10468: an article the planner cannot cut, whose own address names another show it reviews, is filed whole under
 * that show too, as a joint review. Runs inside the one fan-out every text path already calls, so the collector, both
 * ingest scripts and the recent-article sweep (flag-combined-reviews.js) all do it.
 */
function fileJointCopies(filePath, data, { shows, reviewTextsDir, ownShowId, dryRun, result }) {
  const { jointArticleShows, buildJointCopy } = require('./joint-article-copies');
  const others = jointArticleShows(data, shows, ownShowId);
  if (!others.length) return;
  const { loadBlocklist, findBlockedEntry } = require('./poller-blocklist');
  const { safeWriteReview } = require('./review-write-guard');
  const fileName = path.basename(filePath);
  const filed = [];
  const copiesOfThis = [];
  const writes = [];
  for (const show of others) {
    const dir = path.join(reviewTextsDir, show.id);
    let action = 'create';
    let stub = null;
    let counted = false; // this show already shows the article
    let target = path.join(dir, fileName);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')); } catch { /* no folder yet */ }
    for (const f of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { if (f === fileName) action = 'skip'; continue; }
      if (!d) continue;
      // Any file for this article there is that show's own record, whatever was decided about it; only a textless one is filled.
      if (d.url && urlKey(d.url) === urlKey(data.url)) {
        const decision = childWriteDecision(d, data);
        const ruledOut = !!(d.wrongShow || d.wrongProduction || d.isNonReview || d.duplicateOf);
        action = ruledOut || d._locked || decision !== 'fill' ? 'held' : 'fill';
        if (action === 'fill') { stub = d; target = path.join(dir, f); }
        if (action === 'held' && !ruledOut) counted = true;
        if (!ruledOut && d.jointCopyOfShowId === ownShowId) copiesOfThis.push(show.id);
        break;
      }
      if (f === fileName) {
        action = childWriteDecision(d, data);
        if (action === 'fill') stub = d;
      }
    }
    if (data.url && findBlockedEntry(loadBlocklist(dir), data.url)) action = 'blocked';
    const row = { showId: show.id, action, chars: data.fullText.length };
    result.children.push(row);
    if (counted && action === 'held') filed.push(show.id);
    if (action !== 'create' && action !== 'fill') continue;
    filed.push(show.id);
    writes.push({ row, show, dir, stub, target });
  }
  if (!dryRun) {
    const ids = [ownShowId, ...filed]; // only shows that really carry the article
    for (const { row, show, dir, stub, target } of writes) {
      const copy = buildJointCopy(data, show.id, ids, ownShowId);
      fs.mkdirSync(dir, { recursive: true });
      const w = safeWriteReview(target, stub ? { ...stub, ...copy, source: stub.source || copy.source } : copy);
      if (w && w.wrote === false) { row.action = `refused:${w.skipped || 'write-guard'}`; filed.splice(filed.indexOf(show.id), 1); }
    }
  }
  // A run that stopped between the copies and this record left the copies pointing at a record that does not know them.
  const unlinked = copiesOfThis.some((id) => !(data.combinedWith || []).includes(id));
  const wrote = result.children.some((c) => c.action === 'create' || c.action === 'fill');
  if (!wrote && !unlinked) return;
  result.applied = true;
  result.strategy = 'joint-copy';
  if (dryRun) return;
  // The filed show's own record carries the same link, or the rebuild counts the copies as one review.
  const combinedWith = [...new Set([...(data.combinedWith || []), ...filed])].filter((id) => id !== ownShowId).sort();
  const own = safeWriteReview(filePath, { ...data, isCombinedReview: true, combinedWith });
  if (own && own.wrote === false) console.warn(`  ⚠ joint article: ${ownShowId}/${fileName} was not linked to its copies (${own.skipped || 'write-guard'}); the next sweep tries again`);
}

/**
 * A split parent whose fullText is the whole article again (a re-ingest put
 * it back) but whose article no longer plans as a split: the earlier split
 * was wrong (BRO-4431 Vulture caption split).
 */
function isWholeArticleBackOnBadSplit(data, shows) {
  if (!(data && data.multiShowSplitParent === true && typeof data.fullText === 'string'
    && Number.isFinite(data.multiShowSplitTextLength)
    && data.fullText.length > data.multiShowSplitTextLength + 200)) return false;
  // Never on a record a human or another verdict owns.
  if (data._locked === true || data.manualContentTier || data.humanReviewScore != null
    || data.wrongProduction === true || data.isRoundupArticle === true || data.duplicateOf) return false;
  // Positive evidence only: the article's caption sections exist and cross-
  // talk. A planner null for any other reason (partial tier, a show missing
  // from the catalogue) must not undo a correct split.
  const showIds = new Set(shows.map((s) => s.id));
  const sections = splitMultiShowArticle(data.fullText, shows).filter((s) => showIds.has(s.showId));
  return sections.length >= 2 && captionSectionsCrossTalk(sections, shows);
}

// A second fetch of one article runs a little shorter when the first carried photo captions or a
// footer (BRO-10427: 9,236 of 9,975 characters). Half an article is never this close.
const WHOLE_ARTICLE_SHARE = 0.9;

/**
 * A joint-split parent that holds its whole original article again while the planner returns no
 * split for it (BRO-8272). Narrow on purpose: joint anchor only, text back at about the original length,
 * nothing a human or another verdict owns, and positive evidence (BRO-8292): with the lede-
 * comparison rule off the planner WOULD split it, so that rule is the only thing undoing the split.
 * A planner null for any other reason (a real multi-show column the joint strategy no longer reads,
 * a show missing from the catalogue) must not merge a whole column onto one show.
 */
function isStaleJointSplitOnWholeText(data, shows, ownShowId) {
  if (!(data && data.multiShowSplitParent === true && data.multiShowSplitAnchorKind === 'joint'
    && typeof data.fullText === 'string' && Number.isFinite(data.multiShowSplitOriginalLength)
    && Number.isFinite(data.multiShowSplitTextLength)
    && data.fullText.length >= data.multiShowSplitOriginalLength * WHOLE_ARTICLE_SHARE
    && data.fullText.length > data.multiShowSplitTextLength + 200)) return false;
  if (data._locked === true || data.manualContentTier || data.humanReviewScore != null
    || data.wrongProduction === true || data.isRoundupArticle === true || data.duplicateOf) return false;
  if (!Array.isArray(shows)) return false;
  const opts = { ownShowId: ownShowId || data.showId, joint: true };
  if (planMultiShowFanout(data, shows, opts)) return false;
  // BRO-10427: also proof, whatever page footer this fetch came with: the split's other shows are all named only as
  // an actor's earlier job.
  const children = data.multiShowSplitChildShowIds || [];
  if (children.length && onlyPastCredits(data, shows).size === children.length) return true;
  const without = planMultiShowFanout(data, shows, { ...opts, skipLedeComparison: true });
  return !!(without && without.strategy === 'joint' && without.otherSections.length > 0);
}

const SPLIT_FIELDS = [
  'multiShowSplitProcessed', 'multiShowSplitParent', 'multiShowSplitChild',
  'multiShowSplitChildShowIds', 'multiShowSplitParentShowId', 'multiShowSplitAnchorKind',
  'multiShowSplitSiblingShowIds',
  'multiShowSplitOriginalLength', 'multiShowSplitTextLength',
];

/**
 * Undo a wrong split: the parent keeps the whole article it now holds, and a
 * child this split created (still flagged as its child) gets the whole
 * article too, since its section was cut at the same wrong point. Both are
 * re-scored. Children that hold anything else are left alone.
 */
function unsplitArticle(filePath, data, reviewTextsDir, ownShowId, opts = {}) {
  const combined = opts.combined !== false;
  const { safeWriteReview, invalidateWrongShowAutoClear } = require('./review-write-guard');
  const now = new Date().toISOString();
  const allShows = [ownShowId, ...(data.multiShowSplitChildShowIds || [])];
  const strip = (rec) => {
    const out = { ...rec };
    for (const k of SPLIT_FIELDS) delete out[k];
    out.multiShowUnsplitAt = now;
    // The established joint-review marker (flag-combined-reviews.js): every
    // cross-show URL check treats the copies as one article.
    if (combined) {
      out.isCombinedReview = true;
      out.combinedWith = allShows.filter((id) => id !== out.showId);
    } else {
      delete out.isCombinedReview;
      delete out.combinedWith;
    }
    require('./rescore-flagging').markRescoreNeeded(out, out.rescoreReason || 'multi-show-split undone: article is one essay about both shows', now, { requeue: true });
    out.needsRescoreReason = 'multi-show-split undone: article is one essay about both shows';
    delete out.ensembleData;
    delete out.llmScore;
    return out;
  };
  const children = [];
  const approvedShows = [];
  for (const childShowId of data.multiShowSplitChildShowIds || []) {
    const childPath = path.join(reviewTextsDir, childShowId, path.basename(filePath));
    let child;
    try { child = JSON.parse(fs.readFileSync(childPath, 'utf8')); } catch { continue; }
    const { multiShowSplitGroup } = require('./multi-show-split-group');
    const sameArticle = !!data.url && child.url
      && multiShowSplitGroup({ ...child, multiShowSplitChild: true }) === multiShowSplitGroup(data);
    if (child._locked === true || child.manualContentTier || child.humanReviewScore != null) continue;
    if (child.isRoundupArticle === true || child.wrongProduction === true || child.wrongShow === true || child.duplicateOf) continue;
    if (child.multiShowSplitChild !== true || child.multiShowSplitParentShowId !== ownShowId) {
      // Already holds the whole article unsplit (re-ingested under its show):
      // mark it joint too, text unchanged.
      if (sameArticle && child.isCombinedReview !== true && child.wrongProduction !== true && !child.duplicateOf) {
        safeWriteReview(childPath, { ...child, isCombinedReview: true, combinedWith: allShows.filter((id) => id !== child.showId) }, { merge: false, force: true });
        children.push(childShowId);
      }
      continue;
    }
    const neverReviewed = !!(opts.notReviewed && opts.notReviewed.has(childShowId));
    if (neverReviewed && !require('./approved-fix-writer-guards').canChangeApprovedField(child, 'wrongShow', true)) {
      // An approved fix says this file is a review of this show (BRO-10464). Its text stays, since the approval is tied to it,
      // and both files become joint copies: without that, the url check would hide one of the pair as a duplicate.
      const kept = { ...child, multiShowUnsplitAt: now, isCombinedReview: true, combinedWith: [ownShowId] };
      for (const k of SPLIT_FIELDS) delete kept[k];
      safeWriteReview(childPath, kept, { merge: false, force: true });
      approvedShows.push(childShowId);
      children.push(childShowId);
      continue;
    }
    const next = strip(child);
    next.fullText = data.fullText;
    if (neverReviewed) {
      // Named only as a performer's earlier job: this show was never reviewed here, so the whole article is not its review.
      // lane-exempt: takes back a file this splitter made itself; the article's own review stays on its own show.
      invalidateWrongShowAutoClear(next);
      next.wrongShow = true;
      next.wrongShowReason = 'multi-show-split undone: named only as an earlier credit';
    }
    safeWriteReview(childPath, next, { merge: false, force: true });
    children.push(childShowId);
  }
  const parent = strip(data);
  if (!combined && approvedShows.length) Object.assign(parent, { isCombinedReview: true, combinedWith: approvedShows });
  safeWriteReview(filePath, parent, { merge: false, force: true });
  return { children };
}

module.exports = {
  splitParentRegrew,
  splitSourceComplete,
  fanoutMovesText,
  heldSiblingNeedsTrim,
  parentWithRestoredText,
  isHumanJudged,
  verdictNamesOtherSection,
  urlKey,
  planMultiShowFanout,
  headerSections,
  captionSectionsCrossTalk,
  isWholeArticleBackOnBadSplit,
  isStaleJointSplitOnWholeText,
  applyMultiShowFanoutToFile,
  introSections,
  jointSections,
  buildJointMatcher,
  rewriteParent,
  buildChild,
  childWriteDecision,
  candidateShows,
  dedupeProductions,
  buildShowMatcher,
  MIN_SECTION_CHARS,
  MIN_SECTION_SHARE,
};
