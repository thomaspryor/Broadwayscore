/**
 * Show Score page validation decision for scrape-show-score-audience.js (BRO-262).
 *
 * Deterministic pass first (skipLlm: year-mismatch + short-title partial-match
 * guards). The Gemini heading tiebreaker was rejecting genuinely correct pages
 * (0% success), so it only runs when the page has no JSON-LD name to vouch for
 * it (jsonLdName already passed titlesMatch() in the caller).
 */
const { validatePageMatchesShow } = require('./page-validator');
const { checkPageProductionWindow } = require('./show-score-production-window');
const { subtitleHeadMatch } = require('./show-score-search');
const { normalizeTitle } = require('./show-score-title-match');
const { foldDiacritics } = require('./title-match');

/**
 * BRO-9172: reviewed per-show Show Score billing aliases. Show Score bills a few
 * closed Broadway shows under a name the generic title checks refuse (a
 * containing-title sibling, a dropped brand prefix, numerals for words). Each
 * entry names ONE show id, the ONE page path it may use and the exact page
 * name (JSON-LD) that page carries. Anything else (another show id, another
 * path, a page that names something else) gets the show's own title and the
 * normal checks. Year and production-window checks are never bypassed: the
 * alias only swaps the title the checks compare against.
 * Adding an entry is a reviewed data change, not a validator loosening:
 * scripts/check-show-score-aliases.js and
 * tests/unit/show-score-page-aliases.test.mjs cover every entry.
 */
const PAGE_ALIASES = Object.freeze({
  'tina-2019': Object.freeze({
    path: '/broadway-shows/tina-the-tina-turner-musical',
    title: 'Tina \u2014 The Tina Turner Musical (Broadway)',
  }),
  'cirque-du-soleil-paramour-2016': Object.freeze({
    path: '/broadway-shows/paramour',
    title: 'Paramour',
  }),
  'shuffle-along-or-the-making-of-the-musical-sensation-of-1921-and-all-that-followed-2016': Object.freeze({
    path: '/broadway-shows/shuffle-along',
    title: 'Shuffle Along',
  }),
  'wolf-hall-parts-one-and-two-2015': Object.freeze({
    path: '/broadway-shows/wolf-hall-parts-1-and-2',
    title: 'Wolf Hall Parts 1 and 2',
  }),
  'encores-the-wild-party-off-broadway-2026': Object.freeze({
    path: '/off-broadway-shows/the-wild-party-new-york-city-center',
    title: 'The Wild Party (New York City Center)',
  }),
  'morgan-bassichis-can-i-be-frank-off-broadway-2026': Object.freeze({
    path: '/off-broadway-shows/can-i-be-frank',
    title: 'Can I Be Frank?',
  }),
});

const SS_HOSTS = new Set(['www.show-score.com', 'show-score.com']);

/** The reviewed alias for this show when `url` is exactly its allowed page, else null. PURE. */
function pageAliasFor(show, url) {
  if (!show || !show.id || !url || !Object.prototype.hasOwnProperty.call(PAGE_ALIASES, show.id)) return null;
  const alias = PAGE_ALIASES[show.id];
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!SS_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (parsed.pathname.replace(/\/+$/, '') !== alias.path) return null;
  return alias;
}

/** The rated show's JSON-LD name on a Show Score page, or null. PURE. */
function jsonLdShowName(html) {
  return (ratedJsonLd(html) || {}).name || null;
}

/** The page's own address: a broadway-shows link can serve an off-off-Broadway show. PURE. */
function jsonLdShowUrl(html) {
  return String((ratedJsonLd(html) || {}).url || '');
}

function ratedJsonLd(html) {
  for (const m of String(html || '').matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const data = JSON.parse(m[1]);
      if (data && data.aggregateRating && data.name) return data;
    } catch { /* not JSON */ }
  }
  return null;
}

/**
 * BRO-9172: the title Show Score's page checks should compare against. The
 * show's own title, unless a reviewed alias names this show, this exact page
 * path, and the page's own JSON-LD name is the alias's page name. PURE.
 * @param {{id:string,title:string}} show
 * @param {string|null} url  page URL being checked
 * @param {string|null} jsonLdName  the page's JSON-LD name (extractJsonLdName)
 * @returns {string}
 */
function showScoreValidationTitle(show, url, jsonLdName) {
  const own = show && show.title;
  const alias = pageAliasFor(show, url);
  if (!alias || !jsonLdName) return own;
  // Strict compare: keep parenthetical qualifiers like "(2029 Revival)", which normalizeTitle strips.
  const strict = (t) => foldDiacritics(String(t)).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9()]+/g, ' ').trim();
  return strict(jsonLdName) === strict(alias.title) ? alias.title : own;
}

async function checkShowScorePage(html, show, { jsonLdName = null, url = null, allShows = null, validate = validatePageMatchesShow } = {}) {
  // BRO-5866: same title, different production (Safe House 2026 on the 2025
  // St. Ann's page). The title/year checks below can't see it; the review
  // dates can. productionMismatch tells the caller the stored rating came
  // from another production and must go too.
  const window = checkPageProductionWindow(html, show, url);
  if (!window.ok) return { valid: false, productionMismatch: true, reason: window.reason };
  const opts = {
    openingYear: show.openingDate ? new Date(show.openingDate).getFullYear() : null,
    pageType: 'audience-aggregator',
  };
  // BRO-9172: a reviewed alias swaps only the compared title; the window check
  // above and the year check inside validate() still run.
  const title = showScoreValidationTitle(show, url, jsonLdName);
  const deterministic = await validate(html, title, { ...opts, skipLlm: true });
  if (deterministic.valid) return { valid: true, reason: deterministic.reason };
  const head = headFallback(deterministic, jsonLdName, show, allShows, html);
  if (head.valid) return { valid: true, reason: head.reason };
  if (jsonLdName) return { valid: false, reason: deterministic.reason };
  const llm = await validate(html, title, opts);
  return { valid: !!llm.valid, reason: llm.reason };
}

const PAGE_SECTIONS = { broadway: 'broadway-shows', 'off-broadway': 'off-broadway-shows' };

/**
 * BRO-10023: Show Score bills Sweeney Todd (2023) as "Sweeney Todd: The Demon Barber of Fleet Street
 * (Broadway)". Once a regional production was listed here under that long title, the containing-title
 * check read the page as the regional show's and removed Broadway's page. Overrides that one rejection
 * when the page's name is "<this show's title>: ...", the page's own address is in this show's section,
 * and no show we list under the longer title is in the same market. PURE.
 */
function isOwnFullTitlePage(result, html, show, jsonLdName, allShows) {
  if (!result || result.valid || !/^containing-title sibling: /.test(result.reason || '') || !jsonLdName || !show || !Array.isArray(allShows)) return false;
  const name = String(jsonLdName).replace(/\s*\([^)]*\)\s*$/, '');
  const colon = name.indexOf(':');
  if (colon < 0 || normalizeTitle(name.slice(0, colon)) !== normalizeTitle(show.title)) return false;
  const section = PAGE_SECTIONS[show.category];
  if (!section || !jsonLdShowUrl(html).includes(`show-score.com/${section}/`)) return false;
  return !allShows.some((s) => s && s.id !== show.id && s.category === show.category && normalizeTitle(s.title) === normalizeTitle(name));
}

/**
 * BRO-9224: Show Score bills "Shuffle Along, Or The Making of ..." as "Shuffle
 * Along", which the deterministic heading check refuses. Shared by discovery and
 * scrape: turns a failed heading check into a pass when the page's JSON-LD name
 * is the title head (subtitleHeadMatch). Only overrides a pure wording
 * rejection; year, category and sibling rejections say "different show or
 * production", not "different wording". The one exception is a page under this
 * show's own full title (isOwnFullTitlePage), which needs the page's html.
 * @param {{valid:boolean, reason:string}} result  validatePageMatchesShow result
 */
function headFallback(result, jsonLdName, show, allShows, html = '') {
  if (!result || result.valid) return result;
  if (isOwnFullTitlePage(result, html, show, jsonLdName, allShows)) return { valid: true, headMatch: true, reason: `page names this show's full title "${jsonLdName}"` };
  // Only a wording rejection (page-validator's "no match" / "don't match").
  // Year, category, containing-title sibling and partial-match rejections stand.
  const reason = result.reason || '';
  if (!/^no match: headings |^headings .* don't match /.test(reason)) return result;
  const head = subtitleHeadMatch(jsonLdName, show, allShows);
  if (!head) return result;
  return { valid: true, headMatch: true, reason: `page names title head "${head}" (heading check said: ${result.reason})` };
}

module.exports = { checkShowScorePage, headFallback, isOwnFullTitlePage, showScoreValidationTitle, pageAliasFor, jsonLdShowName, PAGE_ALIASES };
