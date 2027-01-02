'use strict';

/**
 * Deadline's season pages (BRO-10427): deadline.com/feature/broadway-show-reviews-<season>-<id>/ holds one critic's
 * review of every show that season. Most entries are a paragraph ending "Read full review", because the review has its
 * own page. The others are printed in full here and nowhere else (Hell's Kitchen, Suffs, Cabaret, Purpose).
 *
 * An entry opens "Opening night: April 18, 2024 Venue: The Music Box Theatre ...". The show title is a link that the
 * text extractors drop, so an entry is matched to its show by opening night and theater.
 */

const { foldDiacritics } = require('./title-match');

const HOST = /^(?:www\.)?deadline\.com$/i;
const PATH = /^\/feature\/broadway-show-reviews-[a-z0-9-]+\/?$/i;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const ENTRY_RE = new RegExp(`Opening night:\\s*(${MONTHS.join('|')})\\s+(\\d{1,2})(?:,\\s*(\\d{4}))?[\\s\\S]{0,60}?Venue:\\s*`, 'gi');
// The entry only sums the review up; the review itself is on its own page.
const SUMMARY_RE = /\b(?:read full review|to read (?:the )?full review, click)\b/i;
const DAY = 864e5;
const VENUE_FILLER = new Set(['the', 'at', 'in', 'of', 'off', 'broadway', 'broadways', 'theater', 'theatre', 'theaters', 'theatres', 'center', 'centre']);

function isDeadlineSeasonPage(url) {
  try {
    const u = new URL(url);
    return HOST.test(u.hostname) && PATH.test(u.pathname);
  } catch { return false; }
}

const words = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/[‘’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !VENUE_FILLER.has(w));

/** True when the theater named right after "Venue:" is this show's theater ("Broadway's Barrymore Theatre" = "Ethel Barrymore Theatre"). */
function venueMatches(printed, venue) {
  // The extractors can run the theater into the next label ("The Hayes TheaterDirector: ..."): stop at the theater word.
  const name = (String(printed).match(/^.{2,70}?(?:theat(?:er|re)s?|bam\b|center|centre|square|studio \d+)/i) || [''])[0];
  const mine = new Set(words(venue));
  const theirs = words(name);
  return mine.size > 0 && theirs.length > 0 && theirs.some((w) => mine.has(w)) && (theirs.every((w) => mine.has(w)) || [...mine].every((w) => theirs.includes(w)));
}

/** Every entry in page order: { start, date, venueText }. Newest first, so an entry without a year takes the next printed one. */
function readEntries(text) {
  const t = String(text || '');
  const out = [];
  for (const m of t.matchAll(ENTRY_RE)) {
    out.push({ start: m.index, month: MONTHS.indexOf(m[1].toLowerCase()), day: +m[2], year: m[3] ? +m[3] : null, venueText: t.slice(m.index + m[0].length, m.index + m[0].length + 90) });
  }
  for (let i = out.length - 2; i >= 0; i--) {
    const older = out[i + 1];
    if (!out[i].year && older.year) out[i].year = out[i].month >= older.month ? older.year : older.year + 1;
  }
  for (let i = 1; i < out.length; i++) { // the oldest entries, when only newer ones print a year
    const newer = out[i - 1];
    if (!out[i].year && newer.year) out[i].year = out[i].month <= newer.month ? newer.year : newer.year - 1;
  }
  return out.map(({ start, month, day, year, venueText }) => ({
    start, venueText, date: year ? `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}` : null,
  }));
}

/**
 * Entry headings in the shape the shared section gate expects: [{ start, title, date, showId }]. An entry we cannot
 * tie to exactly one show has no showId: it still ends the entry before it, and no show can claim it.
 * @param {string} text
 * @param {Array<{id:string, title:string, openingDate?:string, venue?:string}>} shows
 */
function findDeadlineSeasonHeadings(text, shows) {
  return readEntries(text).map(({ start, date, venueText }) => {
    const hits = date ? shows.filter((s) => s && s.openingDate && Math.abs(Date.parse(s.openingDate) - Date.parse(date)) <= 4 * DAY && venueMatches(venueText, s.venue)) : [];
    const one = hits.length === 1 ? hits[0] : null;
    return { start, date, title: one ? one.title : '', showId: one ? one.id : null };
  });
}

const isSummaryOnly = (sectionText) => SUMMARY_RE.test(String(sectionText || ''));
// A heading the reader missed leaves the next show's review on the end of this one.
const holdsTwoEntries = (sectionText) => (String(sectionText || '').match(/Opening night:/gi) || []).length > 1;

module.exports = { isDeadlineSeasonPage, findDeadlineSeasonHeadings, isSummaryOnly, holdsTwoEntries, venueMatches, DEADLINE_SEASON_HOST: HOST, DEADLINE_SEASON_PATH: PATH };
