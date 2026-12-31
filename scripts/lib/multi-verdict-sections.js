'use strict';

/**
 * multi-verdict-sections (BRO-4490): one article, several reviews, one star
 * verdict per review.
 *
 * The FT's theatre column often reviews two or three shows in one piece. Each
 * review ends with its own star line ("... kindness. ★★★★★ To January 21,
 * barbican.org.uk"), and the stored fullText carries all of them. Neither the
 * deterministic extractor (first/last star group) nor the LLM extractor knows
 * which run is this show's: my-neighbour-totoro FT stored 3/5 although its
 * own section ends ★★★★★, and the review was anchored to the wrong band.
 *
 * Deterministic and conservative, like venue-box-sections.ts (BRO-5294): split
 * the text at each section-ending 5-glyph star run, count this show's title in
 * each section, and pick the one section that names it most. No mention, or a
 * tie, is 'ambiguous' and callers must not guess a star.
 *
 * Scope of the section-ending shape: MULTI_VERDICT_OUTLETS only. Other outlets' extra star runs are mostly
 * page chrome (related-review teasers), which the score extractor already
 * handles (isForeignStarGroup), not a review structure.
 */

const { normSectionText, sectionTitleVariants } = require('./multi-show-section-extract');

const MULTI_VERDICT_OUTLETS = new Set(['financialtimes']);

// A verdict run: exactly five star glyphs, after the end of a sentence.
const VERDICT_RUN_RE = /[★☆]{5}(?![★☆])/g;
const SENTENCE_END_BEFORE_RE = /[.!?…”"’)]\s*$/;

/** Section-ending verdict runs: [{ index, end, filled }]. */
function findVerdictRuns(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  VERDICT_RUN_RE.lastIndex = 0;
  let m;
  while ((m = VERDICT_RUN_RE.exec(text)) !== null) {
    if (m.index > 0 && !SENTENCE_END_BEFORE_RE.test(text.slice(Math.max(0, m.index - 4), m.index))) continue;
    out.push({ index: m.index, end: m.index + m[0].length, filled: (m[0].match(/★/g) || []).length });
  }
  return out;
}

/**
 * Split a multi-review article into its reviews, or null when the text has
 * fewer than two section-ending verdict runs (a single review).
 * Text after the last run (the shared booking trailer) belongs to no section.
 * @returns {Array<{ start: number, end: number, text: string, filled: number }> | null}
 */
function splitVerdictSections(text) {
  const runs = findVerdictRuns(text);
  if (runs.length < 2) return null;
  let start = 0;
  return runs.map((r) => {
    const s = { start, end: r.index, text: text.slice(start, r.index), filled: r.filled };
    start = r.end;
    return s;
  });
}

function countMentions(hay, variant) {
  if (!variant) return 0;
  const re = new RegExp(`(?<![a-z0-9])${variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'g');
  return (hay.match(re) || []).length;
}

// The FT page's furniture before the first review: headline, share links, newsletter sign-up.
const PAGE_FURNITURE_RE = /opens in a new window\)|Jump to comments section|Print this page|in this weekly newsletter\.?/g;

/**
 * The first section without the page furniture. The headline and its share links name every show in the column
 * (BRO-10032: eight copies of "The Upstart Crow, The Prince of Egypt, The Tin Drum" gave Prince of Egypt the
 * Upstart Crow's 4/5 for its own 3/5), so only the review itself may count.
 */
function withoutFurniture(text) {
  const ends = [...text.matchAll(PAGE_FURNITURE_RE)].map((m) => m.index + m[0].length);
  // Only the opening run of markers close together: a lone link inside the review is not furniture.
  let last = 0;
  while (last + 1 < ends.length && ends[last + 1] - ends[last] < 500) last++;
  return last > 0 ? text.slice(ends[last]) : text;
}

/**
 * This show's verdict in a multi-review article.
 * @param {string} text  the article's fullText
 * @param {string} showTitle
 * @returns {{ status: 'single' } |
 *   { status: 'ambiguous', sections: number, mentions: number[] } |
 *   { status: 'matched', sections: number, index: number, filled: number,
 *     originalScore: string, mentions: number[] }}
 */
function pickShowVerdict(text, showTitle) {
  const sections = splitVerdictSections(text);
  if (!sections) return { status: 'single' };
  const variants = showTitle ? sectionTitleVariants(showTitle) : [];
  const mentions = sections.map((s, i) => {
    const hay = normSectionText(i === 0 ? withoutFurniture(s.text) : s.text);
    return variants.reduce((n, v) => Math.max(n, countMentions(hay, v)), 0);
  });
  const max = Math.max(...mentions);
  const winners = mentions.filter((n) => n === max).length;
  if (max === 0 || winners !== 1) return { status: 'ambiguous', sections: sections.length, mentions };
  const index = mentions.indexOf(max);
  const filled = sections[index].filled;
  return {
    status: 'matched', sections: sections.length, index, filled, mentions,
    originalScore: `${filled}/5 stars`,
  };
}

// A heading row: "Downstate Dorfman, National Theatre, London SE1 ★★★", or the venue after the stars ("Fatherland ★★
// Royal Exchange, Manchester"). Nothing sentence-like may follow the stars.
const HEADING_ROW_RE = /^(.{2,180}?)[\s:]*((?:[★☆][^\S\n]*){1,5}½?)(?:[^\S\n]*[^.!?★☆½]{0,90})$/;
// Two reviews side by side need two rows; the row must open with a name, not a sentence that ends in stars.
const MIN_HEADING_ROWS = 2;
// "Girls & Boys" heads the review of Girls and Boys: compare without the joining word.
const bareName = (n) => n.replace(/ and /g, ' ');

/** True when a row headed `name` is some OTHER, longer show title ("Hamlet Hail to the Thief" on the Hamlet page). */
function namesLongerKnownShow(name, own) {
  for (const t of require('./known-show-titles').knownShowTitles()) {
    const known = bareName(normSectionText(t));
    if (known.length > own.length && known.startsWith(`${own} `) && (name === known || name.startsWith(`${known} `))) return true;
  }
  return false;
}

/** Every heading row of `lines` (trimmed text lines): [{ line, name, stars }]. */
function headingRows(lines) {
  const out = [];
  lines.forEach((l, line) => {
    const m = l.trim().match(HEADING_ROW_RE);
    if (m) out.push({ line, name: bareName(normSectionText(m[1])), stars: m[2] });
  });
  return out;
}

/** True when a heading row's name opens with this show's title (never a longer known title or an interview). */
function rowIsForShow(name, showTitle) {
  return !/\binterview\b/.test(name) && sectionTitleVariants(showTitle).map(bareName)
    .some((v) => name === v || (name.startsWith(`${v} `) && !namesLongerKnownShow(name, v)));
}

/**
 * BRO-10065: a column that heads each review with the show, its venue and its stars on one line (Sunday Times,
 * Times, Daily Mail, WhatsOnStage double bills). The generic reader took the page's FIRST row for every show, so
 * Jack Absolute Flies Again showed the 3/5 of Much Ado About Nothing instead of its own 5/5.
 * Any five-star outlet: a row that opens with this show's title is that show's rating whoever printed it.
 * @returns {undefined|null|number} undefined: not this shape, another star scale, or no row opens with this show's title
 *   (read the page as usual). null: this show's rows print no filled star, or disagree, so no rating can be read.
 *   Otherwise the filled count (halves as .5).
 */
function headingRowStars(text, showTitle, outletId) {
  if (!text || !showTitle || !/[★☆]/.test(text)) return undefined;
  const scale = require('./llm-score-extractor').resolveStarScaleFromRegistry(outletId);
  if (scale && scale !== 5) return undefined;
  const rows = headingRows(String(text).split('\n'))
    .map(({ name, stars }) => ({ name, filled: (stars.match(/★/g) || []).length + (stars.includes('½') ? 0.5 : 0),
      hollow: stars.includes('☆'), printed: (stars.match(/[★☆½]/g) || []).length }));
  // BRO-10226: a round-up item cut to one show keeps a single row, as its first line.
  const cutItem = rows.length === 1 && require('./times-round-up').endsSignedOff(text) && HEADING_ROW_RE.test(String(text).trim().split('\n')[0].trim()) && rowIsForShow(rows[0].name, showTitle);
  if (!cutItem && new Set(rows.map((r) => r.name)).size < MIN_HEADING_ROWS) return undefined;
  // Hollow stars show the scale: "★★★☆" is out of four, which this reader does not convert.
  if (rows.some((r) => r.hollow && r.printed !== 5)) return undefined;
  const own = rows.filter((r) => rowIsForShow(r.name, showTitle));
  if (!own.length) return undefined;
  // Two rows for this show with different stars (two productions): taking either is a guess.
  if (new Set(own.map((r) => r.filled)).size !== 1) return null;
  return own[0].filled || null;
}

/** headingRowStars as an extractor result: undefined / null as there, else the score object. */
function headingRowScore(text, showTitle, outletId) {
  const n = headingRowStars(text, showTitle, outletId);
  return n ? { originalScore: `${n}/5 stars`, normalizedScore: n * 20, source: 'unicode-stars', raw: `${n}/5 stars` } : n;
}

/**
 * The score both star extractors (score-extractors extractScore and
 * llm-score-extractor extractExplicitScore) take for a multi-review column, so
 * neither reads a page-level rating or another show's run (BRO-4490).
 * @returns {undefined|null|{originalScore: string, normalizedScore: number, source: string, raw: string}}
 *   undefined: not a multi-review article here, extract as usual.
 *   null: multi-review and this show's section can't be told apart; extract nothing.
 */
function multiVerdictScore(text, outletId, showTitle) {
  const heading = headingRowScore(text, showTitle, outletId);
  if (heading !== undefined) return heading;
  if (!text || !isMultiVerdictOutlet(outletId)) return undefined;
  const verdict = pickShowVerdict(text, showTitle);
  if (verdict.status === 'single') return undefined;
  if (verdict.status === 'ambiguous') return null;
  return {
    originalScore: verdict.originalScore,
    normalizedScore: Math.round((verdict.filled / 5) * 100),
    source: 'unicode-stars',
    raw: verdict.originalScore,
  };
}

/** True when this outlet publishes multi-review columns this module splits. */
function isMultiVerdictOutlet(outletId) {
  return MULTI_VERDICT_OUTLETS.has(String(outletId || '').toLowerCase());
}

/**
 * Audit decision for one stored review (audit-multi-verdict-stars.js).
 *  'single'     not a multi-review article (or not a multi-verdict outlet)
 *  'ok'         the stored star is this show's section star
 *  'mismatch'   the stored star is another section's: `want` is the right one
 *  'ambiguous'  multi-review, section unknown: the stored star is unverifiable
 *  'verified'   a human already checked the stored rating (manual-verified)
 * @returns {{ kind: string, want?: string, stored?: string|null, verdict?: object }}
 */
function multiVerdictStarStatus(data, showTitle) {
  if (!data || !data.fullText) return { kind: 'single' };
  const heading = headingRowStars(data.fullText, showTitle || data.showTitle, data.outletId);
  if (heading === undefined && !isMultiVerdictOutlet(data.outletId)) return { kind: 'single' };
  const verdict = heading === undefined ? pickShowVerdict(data.fullText, showTitle || data.showTitle)
    : heading === null ? { status: 'ambiguous', heading: true } : { status: 'matched', heading: true, filled: heading, originalScore: `${heading}/5 stars` };
  if (verdict.status === 'single') return { kind: 'single' };
  const stored = data.originalScore == null || data.originalScore === '' ? null : String(data.originalScore);
  if (data.originalScoreSource === 'manual-verified') return { kind: 'verified', stored, verdict };
  if (verdict.status === 'ambiguous') return { kind: 'ambiguous', stored, verdict };
  const { parseOriginalScore } = require('./score-parsers');
  const storedFlat = stored ? parseOriginalScore(stored, data.outletId) : null;
  if (storedFlat === parseOriginalScore(verdict.originalScore, data.outletId)) return { kind: 'ok', stored, verdict };
  return { kind: 'mismatch', stored, want: verdict.originalScore, verdict };
}

module.exports = { headingRows, rowIsForShow, MULTI_VERDICT_OUTLETS, findVerdictRuns, splitVerdictSections, pickShowVerdict, headingRowStars, headingRowScore, isMultiVerdictOutlet, multiVerdictStarStatus, multiVerdictScore };
