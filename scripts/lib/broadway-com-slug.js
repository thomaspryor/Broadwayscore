'use strict';
/**
 * broadway-com-slug.js (BRO-7275)
 *
 * audit-closing-dates.js guesses a show's broadway.com slug from its id. A wrong
 * guess is a 404, and a 404 read as "page removed after closing": Billy Crystal
 * 860 (real slug `860`), It's A Wonderful Life (`its-a-wonderful-life`) and School
 * Girls were each carded POSSIBLY-CLOSED while running, then patched by hand into
 * slugOverrides. broadway.com's own show list names every page it has, so a miss
 * is looked up there before anyone calls the show closed.
 */

const SHOW_INDEX_URL = 'https://www.broadway.com/shows/tickets/';
const FILLER = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'new', 'musical', 'play', 'on', 'broadway', 'live']);

function decode(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&#x27;|&rsquo;|&apos;/gi, "'")
    .replace(/&quot;/g, '"')
    .replace(/&eacute;/g, 'é');
}

function tokens(title) {
  const all = decode(title).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/['‘’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const kept = all.filter(t => !FILLER.has(t));
  return kept.length ? kept : all;
}

/** @returns {Array<{slug: string, title: string}>} */
function parseShowIndex(html) {
  const out = new Map();
  const re = /<a\b[^>]*href="(?:https:\/\/www\.broadway\.com)?\/shows\/([a-z0-9-]+)\/"[^>]*data-qa="show-name"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const title = decode(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (title && !out.has(m[1])) out.set(m[1], { slug: m[1], title });
  }
  return [...out.values()];
}

/** The title before its subtitle: "School Girls; Or, ..." -> school girls. */
function mainTitle(title) {
  return tokens(decode(title).split(/[:;,(]|\s[-–—]\s/)[0]);
}

/**
 * Is the short title the long one's main title, or its number ("860", "Billy Crystal
 * 860")? Extra words that are not a subtitle make another show ("Harry Potter and the
 * Cursed Child in Concert"), and so does a concert version of either.
 */
function sameShow(shortT, longTitle) {
  const longT = tokens(longTitle);
  if (shortT.includes('concert') !== longT.includes('concert')) return false;
  if (shortT.length === 1 && /^\d+$/.test(shortT[0])) return longT.includes(shortT[0]);
  return shortT.length >= 2 && mainTitle(longTitle).join(' ') === shortT.join(' ');
}

/**
 * The listed page for this title, or null. Exact title first (minus filler words),
 * then one title being the other without its subtitle (see sameShow). One plain word
 * is not enough ("The Heart" is not "The Heart of Rock and Roll"). Ties return null.
 */
function findShowSlug(index, showTitle) {
  const want = tokens(showTitle);
  if (!want.length) return null;
  const rows = (index || []).map(r => ({ ...r, t: tokens(r.title) })).filter(r => r.t.length);
  const exact = rows.filter(r => r.t.join(' ') === want.join(' '));
  if (exact.length) return exact.length === 1 ? exact[0].slug : null;
  const partial = rows.filter(r => (r.t.length < want.length ? sameShow(r.t, showTitle) : sameShow(want, r.title)));
  return partial.length === 1 ? partial[0].slug : null;
}

// The real list had 89 shows on 2026-12-22. A handful means a layout change or a
// block page, which says nothing about whether a show is listed.
const MIN_INDEX_SHOWS = 20;
const MAX_INDEX_ATTEMPTS = 2;

/**
 * Loader for the show list: fetched once, and only a real list is remembered. A failed
 * or unreadable fetch is null ("unknown", never "not listed") and is retried once.
 * @param {(url: string) => Promise<{content: string}>} fetchPage
 * @returns {() => Promise<Array<{slug: string, title: string}>|null>}
 */
function createShowIndexLoader(fetchPage, { warn = console.warn } = {}) {
  let index = null;
  let attempts = 0;
  return async () => {
    if (index || attempts >= MAX_INDEX_ATTEMPTS) return index;
    attempts++;
    try {
      const page = await fetchPage(SHOW_INDEX_URL);
      const rows = parseShowIndex(page && page.content);
      if (rows.length >= MIN_INDEX_SHOWS) index = rows;
      else warn(`  ⚠️ broadway.com show list unreadable: ${rows.length} shows found`);
    } catch (e) {
      warn(`  ⚠️ broadway.com show list unavailable: ${String(e.message).slice(0, 120)}`);
    }
    return index;
  };
}

/**
 * The show's schedule. A page that does not name the show, or names it with nothing on
 * sale, is either a closed show or a wrong slug guess (/shows/stranger-things/ is a dead
 * page; the show sells at /shows/stranger-things-the-first-shadow/), so the title is
 * looked up in the show list before anyone calls it closed. No list: indexUnavailable.
 */
async function resolveSchedule({ title, slug, pinned, fetchSchedule, loadIndex, log = () => {} }) {
  const first = await fetchSchedule(slug);
  if (first.latest || pinned) return first;
  const index = await loadIndex();
  if (!index) return { ...first, indexUnavailable: true };
  const listed = findShowSlug(index, title);
  if (!listed || listed === slug) return first;
  log(`/shows/${slug}/ is not its page; broadway.com lists it as /shows/${listed}/`);
  return fetchSchedule(listed);
}

module.exports = { createShowIndexLoader, resolveSchedule, SHOW_INDEX_URL, parseShowIndex, findShowSlug };
