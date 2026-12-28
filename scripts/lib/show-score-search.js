'use strict';
/**
 * show-score-search.js (BRO-9165): Show Score's own search as a discovery source.
 *
 * Slug guessing (scrape-show-score-audience.js generateCandidateUrls) only finds
 * pages whose slug is the show's title. Many closed Broadway shows live at a
 * retitled slug (Tina -> tina-the-tina-turner-musical, SpongeBob SquarePants ->
 * the-spongebob-musical, Jagged Little Pill -> jagged-little-pill-nyc), and the
 * listings scrape only sees what is running now, so those shows were never
 * mapped and their audience score fell back to a few dozen reviews (reader
 * feedback #1239, Ain't Too Proud). The search page is server-rendered:
 *   https://www.show-score.com/search?term=<title>
 * Every candidate this returns still goes through the scraper's page checks
 * (JSON-LD title, production window, conflict with another show's URL).
 */

const { normalizeTitle } = require('./show-score-title-match');
const { isBroadwayCategory } = require('./venue-classification');

const SS_ORIGIN = 'https://www.show-score.com';
const MAX_SEARCH_CANDIDATES = 3;

function showScoreSearchUrl(title) {
  return `${SS_ORIGIN}/search?term=${encodeURIComponent(String(title || '').trim())}`;
}

/** Is this Show Score's own search page (it may list nothing), not a block or error page? */
function isSearchResultsPage(html) {
  return /<title>[^<]*search results/i.test(String(html || ''));
}

/** Show Score sections a show's page can live in (NYC only; London has its own listings discovery). */
function sectionsForShow(show) {
  if (isBroadwayCategory(show)) return ['broadway-shows'];
  const c = String((show && show.category) || '').toLowerCase();
  // Show Score also lists Off-Broadway productions in its off-off section.
  if (c === 'off-broadway') return ['off-broadway-shows', 'off-off-broadway-shows'];
  return [];
}

/**
 * Search terms to try, in order. Show Score's search finds nothing for the full
 * "School of Rock – The Musical" (the dash), so a title with a subtitle after
 * a dash, colon or comma ("Diana, The Musical") also tries the part before it,
 * a trailing "The Musical" is dropped, and accents are stripped. At most 3.
 */
function searchTermsForShow(show) {
  const full = String((show && show.title) || '').trim();
  if (!full) return [];
  const plain = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const short = full.split(/\s+[\u2013\u2014-]\s+|[:,]\s*/)[0].trim();
  // "A Bronx Tale The Musical" is listed as "A Bronx Tale".
  const noMusical = full.replace(/\s+(?:the|a new)\s+musical$/i, '').replace(/[\s,:\u2013\u2014-]+$/, '').trim();
  // Show Score's search does not fold accents: "Am\u00e9lie" finds nothing, "Amelie" does.
  const terms = [];
  for (const v of [full, plain(full), plain(short), plain(noMusical)]) {
    if (v && v.length >= 3 && !terms.includes(v)) terms.push(v);
  }
  return terms.slice(0, 3);
}

/**
 * Whole-word title match: one normalized title appears inside the other as a
 * run of whole words ("tina" in "tina the tina turner musical", never in
 * "the latina christmas special"). titlesMatch is substring-based, which is
 * fine for a fetched page's own JSON-LD but too loose for a list of results.
 */
function wordTitleMatch(a, b) {
  const pad = (t) => ` ${normalizeTitle(String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '')).replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const x = pad(a);
  const y = pad(b);
  if (x.trim() === '' || y.trim() === '') return false;
  return x.includes(y) || y.includes(x);
}

/** Decode the few entities Show Score puts in a title attribute. */
function decodeAttr(v) {
  return String(v || '').replace(/&amp;/g, '&').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&quot;/g, '"');
}

/**
 * PURE. Page URLs from a Show Score search results page that could be `show`'s
 * page. Each result tile is an anchor carrying the page's displayed title
 * (title="Tina \u2014 The Tina Turner Musical (Broadway)") and its href; a result
 * counts when it is in the show's own section and that displayed title matches
 * the show's title as whole words (wordTitleMatch). The scraper then fetches
 * the page and runs its usual JSON-LD title and production checks. The slug is never read for identity (CLAUDE.md §3). Exact title
 * matches first, then page order.
 * @returns {string[]} at most MAX_SEARCH_CANDIDATES absolute URLs
 */
function extractSearchCandidates(html, show) {
  if (!html || typeof html !== 'string' || !show || !show.title) return [];
  const sections = sectionsForShow(show);
  if (sections.length === 0) return [];
  const want = normalizeTitle(show.title);
  const terms = searchTermsForShow(show);
  const seen = new Map();
  let order = 0;
  for (const tag of html.match(/<a\b[^>]*>/gi) || []) {
    const href = (tag.match(/\bhref=["'](?:https?:\/\/www\.show-score\.com)?\/([a-z-]+)\/([a-z0-9-]+)\/?(?:[?#][^"']*)?["']/i) || []);
    // Paired quotes: title="Ain't Too Proud" must not stop at the apostrophe.
    const tm = tag.match(/\btitle=(?:"([^"]*)"|'([^']*)')/i);
    const title = tm && (tm[1] !== undefined ? tm[1] : tm[2]);
    if (!href[1] || !title) continue;
    const section = href[1].toLowerCase();
    if (!sections.includes(section)) continue;
    const shown = decodeAttr(title);
    // Any search term counts: "Diana, The Musical" is shown as "Diana: A True Musical Story".
    if (!terms.some((t) => wordTitleMatch(shown, t))) continue;
    const url = `${SS_ORIGIN}/${section}/${href[2].toLowerCase()}`;
    if (seen.has(url)) continue;
    seen.set(url, { url, exact: normalizeTitle(shown) === want ? 0 : 1, order: order++ });
  }
  return [...seen.values()]
    .sort((a, b) => a.exact - b.exact || a.order - b.order)
    .slice(0, MAX_SEARCH_CANDIDATES)
    .map((c) => c.url);
}

const SUBTITLE_SPLIT = /\s+[\u2013\u2014-]\s+|[:,]\s+/;

/**
 * BRO-9224 (reader feedback #1243): Show Score bills "Shuffle Along, Or The
 * Making of the Musical Sensation of 1921 and All That Followed" as plain
 * "Shuffle Along", and the deterministic heading check (page-validator, run
 * with skipLlm) refuses a page that names only part of a long title. PURE.
 * Returns the title head (text before the first subtitle separator) when the
 * page's own JSON-LD name is exactly that head, else null. Guards: the head
 * has at least two words ("Kate" from "Kate, Allie and the '86 Mets" proves
 * nothing) and no other shows.json row is billed as the head ("Les Misérables"
 * from "Les Misérables: The Arena Concert Spectacular" is its own show). The
 * caller still runs the production-window check.
 * @param {string|null} pageName  JSON-LD name of the fetched page
 * @param {object} show
 * @param {object[]} allShows  shows.json rows
 * @returns {string|null}
 */
function subtitleHeadMatch(pageName, show, allShows) {
  // No shows list = the clash guard cannot run, so never accept.
  if (!pageName || !show || !show.title || !Array.isArray(allShows)) return null;
  const norm = (t) => normalizeTitle(String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '')).replace(/[^a-z0-9]+/g, ' ').trim();
  const head = String(show.title).split(SUBTITLE_SPLIT)[0].trim();
  if (!head || head === String(show.title).trim()) return null;
  const h = norm(head);
  if (h.split(' ').filter(Boolean).length < 2) return null;
  // The page may label its section in parentheses: "Shuffle Along (Broadway)".
  if (norm(String(pageName).replace(/\s*\([^)]*\)\s*$/, '')) !== h) return null;
  // Clash: another row billed as the head, or another row with the same head
  // (two "X: Subtitle" productions would both claim the one "X" page).
  const headOf = (t) => norm(String(t).split(SUBTITLE_SPLIT)[0]);
  const clash = allShows.some((o) => o && o.id !== show.id && o.title && (norm(o.title) === h || headOf(o.title) === h));
  return clash ? null : head;
}

module.exports = { showScoreSearchUrl, isSearchResultsPage, extractSearchCandidates, searchTermsForShow, sectionsForShow, subtitleHeadMatch, MAX_SEARCH_CANDIDATES };
