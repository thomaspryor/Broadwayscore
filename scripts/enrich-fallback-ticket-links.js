#!/usr/bin/env node
/**
 * Fallback ticket-link enrichment for shows the other two enrichers can't fill.
 *
 * Coverage map before this script:
 *   - enrich-todaytix-data.js      → only shows listed on TodayTix
 *   - enrich-ticket-platform-links.js → only category=broadway + the 40 houses
 * Everything else (Off-Broadway, Off-West End, regional shows absent from
 * TodayTix) stayed at ticketLinks: [] forever — 29 open shows on 2026-07-31,
 * surfaced by the freshness digest but never self-healed.
 *
 * This script SERP-discovers a ticket URL for open/previews shows with empty
 * ticketLinks, accepting only allowlisted ticketing platforms / first-party
 * venue sites with a diacritic-folded title match (scripts/lib/
 * ticket-link-discovery.js), then verifies the URL responds before writing.
 *
 * Usage: node scripts/enrich-fallback-ticket-links.js [--dry-run] [--limit=N] [--venue-limit=N] [--show=ID]
 *
 * BRO-7368: before any SERP spend, shows at an allowlisted regional venue are
 * looked up on that venue's own sitemap / what's-on page (free direct reads).
 *
 * BRO-7668: then, for shows still with no ticket link and no officialUrl, the
 * theatre's own page already in hand (a first-party evidenceUrl, or the
 * website the theatreinX listing prints) becomes officialUrl, which the site
 * renders as "Visit Official Site" (BRO-166). Free direct reads only.
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const https = require('https');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `enrich-fallback-ticket-links.js — SERP-discover ticket links for open shows with none.

Usage:
  node scripts/enrich-fallback-ticket-links.js [--dry-run] [--limit=N] [--venue-limit=N] [--show=ID]
  node scripts/enrich-fallback-ticket-links.js --help, -h    print this usage and exit

Options:
  --dry-run    discover + verify but do not write shows.json
  --limit=N    max shows to SERP this run (default 10, bounds SERP spend)
  --venue-limit=N  max shows for the free venue-site lookup (default 40)
  --show=ID    only attempt this show id
  --time-budget-min=N  wall-clock budget in minutes (0/omitted = unlimited)
`;

if (hasHelpFlag(process.argv.slice(2))) {
  console.log(USAGE);
  process.exit(0);
}

const { loadShows, saveShows } = require('./lib/shows-write-guard');
const { serpQuery } = require('./lib/url-discovery');
const {
  pickTicketUrl, buildTicketQuery, platformForUrl, VENUE_SITES,
  venueHostForShow, pickChildSitemaps, extractSameHostLinks, pickVenuePageUrl,
  needsListingConfirmation, foldTitle,
} = require('./lib/ticket-link-discovery');
const { parseSitemapLocs } = require('./lib/gap-url-find');
const { venueSitesForShow, searchedVenueSites, pageNames, serpTurnOrder, listingOnlyShows, rotateByDay } = require('./lib/venue-site-pages');
const { isFirstPartyVenueUrl, pickFirstPartyVenueUrl } = require('./lib/first-party-venue-url');
const { parseSitemapLines } = require('./lib/sitemap-urls');
const { findTicketUrlHolder } = require('./lib/show-duplicate-detection');
const { parseTimeBudgetMin, createRunBudget } = require('./lib/run-budget');

const DRY_RUN = process.argv.includes('--dry-run');
// --limit=0 means zero (a free-phases-only dry run), not the default: `|| 10`
// turned it into 10 paid SERP calls (BRO-7368).
function intFlag(name, dflt) {
  const raw = (process.argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1];
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n >= 0 ? n : dflt;
}
const LIMIT = intFlag('limit', 10);
// BRO-7368: the venue-host lookup is free (direct HTTP only), so it is capped
// separately and far higher than the SERP --limit, which bounds paid credits.
const VENUE_LIMIT = intFlag('venue-limit', 40);
const ONLY_SHOW = (process.argv.find((a) => a.startsWith('--show=')) || '').split('=')[1] || null;
const timeBudget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
// BRO-5338: update-show-status.yml runs this with --time-budget-min=8 under a
// step timeout-minutes of 10, so 2 min of slack. One show's worst case is a SERP
// fetchPage() chain (~2.5 min, run-budget.js header) plus probeUrl() (up to 4
// hops x 15s = 1 min), ~3.5 min, so an item started with under 1.5 min left
// (3.5 minus the 2 min slack) can carry the step past its timeout.
// BRO-9840: plus up to three paced link resolves, so 2 min.
const MIN_REMAINING_MS_TO_START = 120_000;
// The venue phase runs first and must leave the SERP phase its time. The SERP
// phase (10 shows) took 23-61s on the 12 successful update-show-status runs of
// 2026-11-08..18, and its own worst single item is ~3.5 min (see above), so it
// keeps a 4 min reserve (~4x its observed need). The worst venue item is one
// uncached host crawl, MAX_VENUE_FETCHES reads at fetchPage's 10s direct
// timeout plus VENUE_REQUEST_GAP_MS between them (~84s), plus probeUrl (4 hops
// x 15s = 60s): ~2.5 min. A venue item therefore starts only with reserve +
// worst item (6.5 min) left, i.e. in the first ~90s of the cron's 8 min budget;
// the whole 30-show venue phase measured 69s on 2026-11-19.
const SERP_PHASE_RESERVE_MS = 240_000;
const VENUE_ITEM_WORST_MS = 150_000;
// BRO-7976: what the free official-page phase leaves the SERP phase. At least
// MIN_REMAINING_MS_TO_START (the SERP loop's own start gate), so one SERP item
// can always still run after this phase.
const OFFICIAL_PHASE_SERP_RESERVE_MS = 120_000;
// BRO-7668 official-page item: at most one listing read (fetchPage direct, 10s)
// plus probeFirstPartyUrl and then probeSameSiteUrl (4 hops x 15s each, BRO-7368): ~130s, rounded up.
const OFFICIAL_ITEM_WORST_MS = 135_000;
// BRO-7976 company-site item: up to 2 season-page reads (10s each, cached per
// company) plus probeCompanyPage (3 hops x 15s): ~65s, rounded up. Charged per
// show only when the show has that source, so a company-only show does not
// need the hub item's 135s on top.
const COMPANY_ITEM_WORST_MS = 70_000;
function officialItemWorstMs(show) {
  const hub = pickFirstPartyVenueUrl(show) || hubDetailUrl(show) ? OFFICIAL_ITEM_WORST_MS : 0;
  return hub + (companySitePages(show).length ? COMPANY_ITEM_WORST_MS : 0);
}
// BRO-7976 venue-website item: up to six spelled front pages (two names,
// three endings in London; 10s each), one what's-on page and the show page (10s each), and two probeCompanyPage calls
// (one hop is the norm; 3 x 15s worst, and a dead host fails the read first).
const VENUE_WEBSITE_ITEM_WORST_MS = 145_000;
const MAX_VENUE_FETCHES = 8;
// Politeness gap between consecutive reads of one venue host.
const VENUE_REQUEST_GAP_MS = 500;

function isVenueSiteHost(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return VENUE_SITES.some((v) => host === v || host.endsWith('.' + v));
  } catch {
    return false;
  }
}

function fetchStatus(url, timeout) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ status: 0 }); }
    if (u.protocol !== 'https:') return resolve({ status: 0 });
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
        timeout,
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode || 0, location: res.headers.location });
      }
    );
    req.on('error', () => resolve({ status: 0 }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0 }); });
    req.end();
  });
}

/**
 * Liveness probe. Follows up to 3 redirects to a final status. 2xx passes
 * only if the final URL is still on an allowlisted host (a 302 to an
 * unrelated landing page must not count as alive); 403 passes only for
 * first-party venue sites (they routinely bot-block plain GETs —
 * Marylebone/La Jolla confirmed — while the big platforms answer 200, so a
 * platform 403 is suspicious, not normal).
 *
 * fetchStatusFn is injectable so the unit tests can drive every branch
 * deterministically (test-extraction rule: the tests exercise THIS function,
 * not a copy).
 */
async function probeUrl(url, timeout = 15000, fetchStatusFn = fetchStatus) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const { status, location } = await fetchStatusFn(current, timeout);
    if (status >= 200 && status < 300) return platformForUrl(current) !== null;
    if (status === 403) return isVenueSiteHost(current);
    if (status >= 300 && status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }
    return false;
  }
  return false;
}

/** Free direct read (no paid or browser tier) of a venue sitemap / listing. */
async function fetchVenueText(url) {
  const { fetchPage } = require('./lib/scraper');
  const r = await fetchPage(url, { directOnly: true, skipVerify: true });
  return r.content;
}

/**
 * Every URL a venue host publishes about its shows: robots.txt Sitemap: lines
 * (else /sitemap.xml), up to 4 show-ish child sitemaps of an index, and the
 * /whats-on/ and homepage links. Tries https://www.<host> first and falls back
 * to the bare host when www. answers neither robots.txt nor sitemap.xml.
 * At most MAX_VENUE_FETCHES reads; a failed read is skipped. Returns
 * { all, listed }: `listed` is the subset seen on the listing pages.
 * fetchText is injectable so the tests drive it without a network.
 */
async function collectVenueUrls(host, fetchText = fetchVenueText, gapMs = VENUE_REQUEST_GAP_MS) {
  let fetches = 0;
  const seen = new Map();
  const read = async (url) => {
    if (seen.has(url)) return seen.get(url);
    if (fetches >= MAX_VENUE_FETCHES) return null;
    if (fetches > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    fetches++;
    let text = null;
    try { text = await fetchText(url); } catch { text = null; }
    seen.set(url, text);
    return text;
  };
  let origin = `https://www.${host}`;
  let robots = await read(`${origin}/robots.txt`);
  if (!robots && !(await read(`${origin}/sitemap.xml`))) {
    origin = `https://${host}`;
    robots = await read(`${origin}/robots.txt`);
  }
  const all = [];
  const roots = parseSitemapLines(robots || '').filter((u) => {
    try { return new URL(u).hostname.replace(/^www\./, '') === host; } catch { return false; }
  });
  if (roots.length === 0) roots.push(`${origin}/sitemap.xml`);
  for (const root of roots.slice(0, 2)) {
    const xml = await read(root);
    if (!xml) continue;
    const locs = parseSitemapLocs(xml);
    if (!/<sitemapindex/i.test(xml)) { all.push(...locs); continue; }
    for (const child of pickChildSitemaps(locs)) {
      const childXml = await read(child);
      if (childXml && !/<sitemapindex/i.test(childXml)) all.push(...parseSitemapLocs(childXml));
    }
  }
  // Listing pages last: the homepage features current shows that some CMSs
  // leave out of the sitemap (writerstheatre.org /events/the-royale).
  const listed = [];
  for (const page of [`${origin}/whats-on/`, `${origin}/`]) {
    const html = await read(page);
    if (html) listed.push(...extractSameHostLinks(html, page));
  }
  all.push(...listed);
  return { all, listed };
}

/**
 * SERP-free pick for one show: its allowlisted venue host's own pages.
 * `cache` (host → Promise<{all, listed}>) makes several shows at one venue
 * cost one crawl. `requireListed` (needsListingConfirmation: another run of
 * the same title at this venue exists) accepts only a URL on the venue's
 * current listing pages, so an undated archive page of the other run in the
 * sitemap can never be picked; a miss falls through to SERP.
 */
async function discoverVenuePage(show, { cache = new Map(), fetchText = fetchVenueText, gapMs, requireListed = false } = {}) {
  const host = venueHostForShow(show);
  if (!host) return null;
  if (!cache.has(host)) cache.set(host, collectVenueUrls(host, fetchText, gapMs));
  const { all, listed } = await cache.get(host);
  return pickVenuePageUrl(requireListed ? listed : all, show);
}

// ---------------------------------------------------------------------------
// BRO-7668: the theatre's own page as officialUrl (free, no SERP).
// ---------------------------------------------------------------------------

const HUB_DETAIL_RE = /^https?:\/\/(?:www\.)?theatrein(?:chicago|dc|la)\.com\/[^/]+\/\d+\/?$/i;

/** Open/previews, no ticket link and no official link: the page has no buy button at all. */
function needsOfficialPage(show) {
  return !!show && (show.status === 'open' || show.status === 'previews') &&
    (!show.ticketLinks || show.ticketLinks.length === 0) &&
    !(typeof show.officialUrl === 'string' && show.officialUrl.trim());
}

/** The theatreinX listing detail page this show was staged from, or null. */
function hubDetailUrl(show) {
  return ((show && show.evidenceUrls) || []).find((u) => HUB_DETAIL_RE.test(u || '')) || null;
}

/** The website link a theatreinX detail page prints for the production, or null. */
function parseHubWebsite(html) {
  const { parseDetailPage } = require('./lib/theatreinchicago');
  const d = parseDetailPage(html || '');
  return (d && d.website) || null;
}

/** The "Buy Tickets" link a theatreinX detail page prints for the production, or null. */
function parseHubTicketsUrl(html) {
  const { parseDetailPage } = require('./lib/theatreinchicago');
  const d = parseDetailPage(html || '');
  return (d && d.ticketsUrl) || null;
}

function slugTokens(text) {
  const { foldDiacritics } = require('./lib/title-match');
  return foldDiacritics(String(text || '')).toLowerCase()
    .replace(/&/g, ' and ').replace(/['‘’.]/g, '')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * BRO-7368: is a hub "Buy Tickets" URL this production's own page? The site
 * label need not spell the venue (a rental house: Last to Leave Theater at The
 * Actors Company, Center Theatre Group at the Mark Taper Forum), so the URL
 * PATH must spell the title instead: the whole title (leading the/a/an
 * dropped), or a 3+ word run of a 4+ word title ("body-of-water"). A listing,
 * ticket-reseller or social host never qualifies (isBlockedOfficialUrl), nor
 * does a squatter TLD; a query-string-only box office (arts-people ?show=N) or
 * a homepage spells nothing and stays unfilled.
 */
// Multi-tenant ticketing platforms, site builders and bio links: a title in the path proves nothing about the venue. Any TLD.
const TICKETING_OR_BUILDER_HOSTS = /(^|\.)(etix|ovationtix|showclix|audienceview|ticketleap|tix|purplepass|universe|eventbrite|ticketweb|seetickets|ticketsource|axs|vivenu|tickettailor|brownpapertickets|arts-people|patronmanager|patron-manager|thundertix|simpletix|ticketspice|squadup|onthestage|ticketor|fevo|ludus|wix|wixsite|squarespace|weebly|godaddysites|jimdofree|webs|strikingly|site123|blogspot|wordpress|gofundme|givebutter|mailchi|facebook|instagram|linktr)\.[a-z.]+$/i;

function hubTicketsUrlMatchesTitle(url, title) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return false;
  let u;
  try { u = new URL(url.trim()); } catch { return false; }
  const { isBlockedOfficialUrl } = require('./lib/official-url-discovery');
  if (isBlockedOfficialUrl(u.toString())) return false;
  if (/(^|\.)(theatrein[a-z]+\.com|broadwayworld\.com)$/i.test(u.hostname)) return false;
  // Ticketing platforms and site builders host many productions: a title in the path proves nothing about the venue.
  if (TICKETING_OR_BUILDER_HOSTS.test(u.hostname)) return false;
  const tld = u.hostname.toLowerCase().split('.').pop();
  if (!['com', 'org', 'net', 'theatre', 'theater', 'art', 'arts', 'uk', 'us', 'ca', 'nyc'].includes(tld)) return false;
  let t = slugTokens(title);
  if (['the', 'a', 'an'].includes(t[0]) && t.length > 1) t = t.slice(1);
  if (t.length === 0) return false;
  let pathText = u.pathname;
  try { pathText = decodeURIComponent(pathText); } catch { /* malformed %-escape: match the raw path */ }
  const p = slugTokens(pathText);
  const hasRun = (run) => {
    for (let i = 0; i + run.length <= p.length; i++) {
      if (run.every((w, k) => p[i + k] === w)) return true;
    }
    return false;
  };
  if (hasRun(t)) return true;
  if (t.length < 4) return false;
  for (let i = 0; i + 3 <= t.length; i++) {
    const run = t.slice(i, i + 3);
    // A run of filler words ("of-the-a") spells no title.
    if (run.filter((w) => w.length > 3).length < 2) continue;
    if (hasRun(run)) return true;
  }
  return false;
}

/**
 * Liveness for a hub "Buy Tickets" page: https (http upgraded), redirects
 * followed but must stay on the starting site (same registrable label), 403
 * passes. Returns the https URL to store (the starting one), or null.
 */
async function probeSameSiteUrl(url, timeout = 15000, fetchStatusFn = fetchStatus) {
  const { siteLabel } = require('./lib/first-party-venue-url');
  if (typeof url !== 'string') return null;
  const start = url.trim().replace(/^http:/i, 'https:');
  const label = siteLabel(start);
  if (!label) return null;
  let startHost;
  try { startHost = new URL(start).hostname.replace(/^www\./, ''); } catch { return null; }
  let current = start;
  for (let hop = 0; hop < 4; hop++) {
    if (siteLabel(current) !== label) return null;
    if (new URL(current).hostname.replace(/^www\./, '') !== startHost) return null;
    const { status, location } = await fetchStatusFn(current, timeout);
    if ((status >= 200 && status < 300) || status === 403) return start;
    if (status >= 300 && status < 400 && location) {
      try { current = new URL(location, current).toString().replace(/^http:/i, 'https:'); } catch { return null; }
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Liveness for a first-party page: https only (http is upgraded first),
 * redirects followed, and the page must END on the same theatre's site (a
 * dead domain parked on a reseller fails). 403 passes, as for venue sites in
 * probeUrl. Returns the https URL to store (the starting one), or null.
 */
async function probeFirstPartyUrl(url, venue, timeout = 15000, fetchStatusFn = fetchStatus) {
  if (typeof url !== 'string') return null;
  const start = url.trim().replace(/^http:/i, 'https:');
  let current = start;
  for (let hop = 0; hop < 4; hop++) {
    if (!isFirstPartyVenueUrl(current, venue)) return null;
    const { status, location } = await fetchStatusFn(current, timeout);
    // Store the URL we were given, not the redirect target: a box-office
    // redirect chain can end on a one-time session URL (arenastage.org ->
    // tickets.arenastage.org/components/sharedsession?...).
    if ((status >= 200 && status < 300) || status === 403) return start;
    if (status >= 300 && status < 400 && location) {
      current = new URL(location, current).toString().replace(/^http:/i, 'https:');
      continue;
    }
    return null;
  }
  return null;
}

/**
 * One show: the first-party page to store as officialUrl, or null.
 * fetchText / fetchStatusFn are injectable for the tests.
 */
async function discoverOfficialPage(show, { fetchText = fetchVenueText, fetchStatusFn = fetchStatus } = {}) {
  const extra = [];
  let hubTickets = null;
  const detail = hubDetailUrl(show);
  if (detail) {
    let html = null;
    try { html = await fetchText(detail); } catch { html = null; }
    const site = parseHubWebsite(html);
    if (site) extra.push(site.trim());
    hubTickets = parseHubTicketsUrl(html);
  }
  const cand = pickFirstPartyVenueUrl(show, extra);
  if (cand) {
    const got = await probeFirstPartyUrl(cand, show.venue, 15000, fetchStatusFn);
    if (got) return got;
  }
  // BRO-7368: the venue-name match fails for a rental house; the listing's own
  // Buy Tickets link counts when its path spells the title.
  if (hubTickets && hubTicketsUrlMatchesTitle(hubTickets, show.title)) {
    return probeSameSiteUrl(hubTickets, 15000, fetchStatusFn);
  }
  return null;
}

// ---------------------------------------------------------------------------
// BRO-7976: the producing company's own site, as curated in
// city-finder-config.js SEASON_SOURCES.
// ---------------------------------------------------------------------------
//
// City-finder and BWW-local-review rows at an allowlisted company carry only
// BroadwayWorld evidence (or the company's own page on an acronym domain such
// as sdmt.org / mrt.org that isFirstPartyVenueUrl cannot spell), so phase 2
// had nothing to read for them and they sat at high missing_tickets every day
// (9 of 27 on 2026-12-08). The company's season page is hand-configured and
// lists what it is selling now, so a link on it, on a configured host, whose
// path spells the title is this production's page. Nothing is inferred from a
// URL alone: an evidence URL counts only when the live season page links it.

/** The configured season source of the allowlisted company this show's venue names, or null. */
function companySeasonSource(show) {
  const { companyForVenue, SEASON_SOURCES } = require('./lib/city-finder-config');
  const company = companyForVenue(show && show.venue);
  const src = company && SEASON_SOURCES[company.name];
  return src && Array.isArray(src.pages) && src.pages.length ? src : null;
}

/** The configured season pages for this show's company, or []. */
function companySitePages(show) {
  const src = companySeasonSource(show);
  return src ? src.pages : [];
}

const bareHost = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
};

/**
 * The hosts a company's production pages may live on: each configured season
 * page's host plus the source's explicit `siteHosts` aliases, www. ignored.
 * Never "any TLD or subdomain of the label" (tickets., shop., a squatter TLD).
 */
function companySiteHosts(src) {
  const hosts = new Set();
  for (const p of (src && src.pages) || []) { const h = bareHost(p); if (h) hosts.add(h); }
  for (const h of (src && src.siteHosts) || []) hosts.add(String(h).toLowerCase().replace(/^www\./, ''));
  return hosts;
}

/** Links on a season page whose host is one of `hosts` (http upgraded, query and fragment dropped). */
function companySiteLinks(html, pageUrl, hosts) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"'#]+)[^"']*["']/gi)) {
    let u;
    try { u = new URL(m[1].replace(/&amp;/g, '&').trim(), pageUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || !hosts.has(bareHost(u.href))) continue;
    out.add(`https://${u.hostname}${u.pathname}`);
  }
  return [...out];
}

// One page seen via www. and the bare host, or with a trailing slash, is one page.
const pageKey = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').split(/[?#]/)[0].replace(/\/+$/, '').toLowerCase();

/**
 * Pure: this show's page among the season-page links, or null. A link must
 * spell the title (scoreVenuePage) and not be a season page itself. When an
 * evidence URL is among the listed links it wins; otherwise a tie between two
 * different pages, or a "-2"-suffixed twin (two runs of one title on the
 * listing), picks nothing.
 */
function pickCompanySitePage(links, show, pages = companySitePages(show)) {
  const { scoreVenuePage } = require('./lib/ticket-link-discovery');
  const roots = new Set(pages.map(pageKey));
  const evidence = new Set(((show && show.evidenceUrls) || []).map(pageKey));
  const scored = [];
  const seen = new Set();
  let otherRuns = 0;
  for (const raw of links || []) {
    const url = String(raw || '').replace(/^http:/, 'https:').split(/[?#]/)[0];
    const k = pageKey(url);
    if (!url || seen.has(k) || roots.has(k)) continue;
    seen.add(k);
    const s = scoreVenuePage(url, show);
    if (s) { scored.push({ ...s, evidence: evidence.has(k) }); continue; }
    // A CMS de-duplication suffix ("a-christmas-carol-2" next to last
    // season's "a-christmas-carol") is another listed run of this title:
    // never picked, but it makes the plain-slug page ambiguous.
    const unsuffixed = url.replace(/-\d{1,2}(\/?)$/, '$1');
    if (unsuffixed !== url && scoreVenuePage(unsuffixed, show)) otherRuns++;
  }
  // The twin guard runs first: a stale evidence slug (last season's plain
  // page) must not bypass it.
  if (scored.length === 0 || otherRuns > 0) return null;
  const listedEvidence = scored.filter((s) => s.evidence);
  if (listedEvidence.length === 1) return listedEvidence[0].url;
  scored.sort((a, b) => a.extras - b.extras || Number(b.inShowSection) - Number(a.inShowSection));
  if (scored.length > 1 && scored[1].extras === scored[0].extras
    && Number(scored[1].inShowSection) === Number(scored[0].inShowSection)) return null;
  return scored[0].url;
}

/**
 * Liveness for a company-site page: 2xx (or 403, bot-blocked) at the URL
 * itself. A redirect counts only when it lands on the same page (http/https,
 * www, trailing slash); a redirect to another page or the homepage means this
 * is not (or no longer) the production's page.
 */
async function probeCompanyPage(url, timeout = 15000, fetchStatusFn = fetchStatus) {
  const start = String(url || '').trim().replace(/^http:/i, 'https:');
  let current = start;
  for (let hop = 0; hop < 3; hop++) {
    if (pageKey(current) !== pageKey(start)) return null;
    let res;
    try { res = await fetchStatusFn(current, timeout); } catch { return null; }
    const { status, location } = res || {};
    if ((status >= 200 && status < 300) || status === 403) return start;
    if (status >= 300 && status < 400 && location) {
      try { current = new URL(location, current).toString().replace(/^http:/i, 'https:'); } catch { return null; }
      continue;
    }
    return null;
  }
  return null;
}

/**
 * One show: { url, host } for its page on the configured company site, or
 * null. Reads the season pages (cached across shows of one company); a failed
 * read is logged, never silently treated as an empty listing.
 */
async function discoverCompanySitePage(show, { fetchText = fetchVenueText, fetchStatusFn = fetchStatus, cache = new Map(), log = console.log } = {}) {
  const src = companySeasonSource(show);
  if (!src) return null;
  const hosts = companySiteHosts(src);
  const links = [];
  const read = [];
  for (const page of src.pages) {
    if (!cache.has(page)) {
      cache.set(page, (async () => {
        try {
          const html = await fetchText(page);
          if (!html) log(`  ⚠ season page read returned nothing: ${page}`);
          return { links: companySiteLinks(html, page, hosts), text: pageText(html) };
        } catch (err) {
          log(`  ⚠ season page read failed: ${page} (${(err && err.message) || err})`);
          return { links: [], text: [] };
        }
      })());
    }
    const got = await cache.get(page);
    links.push(...got.links);
    read.push({ page, text: got.text });
  }
  const pick = pickCompanySitePage(links, show, src.pages);
  if (pick) {
    const url = await probeCompanyPage(pick, 15000, fetchStatusFn);
    if (url) return { url, host: bareHost(url) };
  }
  // BRO-7976 (Dec 18): the season page itself, when it names this production.
  // Small companies often have no per-show page (Wix sites such as The Company
  // Theatre list every show on /shows), or a slug the matcher cannot spell
  // ("/fargo-north-of-normal-description"). The configured season page of the
  // very company this show's venue names, listing the full title now, is the
  // theatre's own page for it: where a visitor buys the ticket.
  // No liveness probe: this run just read the page and found the title on it
  // (a probe would refuse cygnettheatre.com, which answers HEAD-style probes 406).
  const listing = seasonPageNamingShow(read, show);
  return listing ? { url: listing, host: bareHost(listing), seasonPage: true } : null;
}

/**
 * Folded text of each link, heading and <title> on a page: the places a season
 * listing names its productions. Body copy is left out on purpose, so "Madam
 * Scrooge: A Christmas Carol" or a past-season blurb never reads as a listing
 * of "A Christmas Carol" (second-opinion review, Dec 18).
 */
function pageText(html) {
  const src = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  const out = [];
  // Two passes, so a heading inside a card-wrapping <a> is still read on its own.
  const els = [...src.matchAll(/<(h[1-6]|title)\b[^>]*>([\s\S]*?)<\/\1>/gi), ...src.matchAll(/<(a)\b[^>]*>([\s\S]*?)<\/a>/gi)];
  for (const m of els) {
    const inner = decodeEntities(m[2].replace(/<[^>]+>/g, ' '));
    // "Frozen | The Company Theatre", "Frozen - Tickets": the title is the part
    // before a pipe or a spaced dash. Never a colon: "Madam Scrooge: A
    // Christmas Carol" is another show's name, not "A Christmas Carol".
    for (const part of inner.split(/\s*\|\s*|\s+[-–—]\s+/).slice(0, 1).concat(inner)) {
      const folded = foldTitle(part.replace(/['’]/g, ''));
      if (folded && !out.includes(folded)) out.push(folded);
    }
  }
  return out;
}

const NAMED_ENTITIES = { nbsp: ' ', amp: '&', quot: '"', apos: "'", rsquo: "'", lsquo: "'", ndash: '-', mdash: '-', hellip: '...' };
// A malformed entity stays as written: a throw here would void the whole season page read.
const codePoint = (n, all) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all);
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(\d+);/g, (all, n) => codePoint(Number(n), all))
    .replace(/&#x([0-9a-f]+);/gi, (all, h) => codePoint(parseInt(h, 16), all))
    .replace(/&([a-z]+);/gi, (all, name) => {
      const k = name.toLowerCase();
      if (NAMED_ENTITIES[k] !== undefined) return NAMED_ENTITIES[k];
      // Accented letters (&eacute; -> e): foldTitle drops the accent anyway.
      const acc = k.match(/^([a-z])(acute|grave|circ|uml|tilde|cedil|ring)$/);
      return acc ? acc[1] : all;
    });
}

/** Folded title used for listing matches: trailing "(...)" and apostrophes dropped. */
function listingTitle(show) {
  const bare = String((show && show.title) || '').replace(/\([^)]*\)\s*$/, '').replace(/['’]/g, '');
  return foldTitle(bare).trim();
}

/**
 * First season page with a link, heading or <title> whose whole text is the
 * show's title (or its part before a pipe or spaced dash, as in "Frozen | The
 * Company Theatre"), or a fixed ticket call to action after it, or null.
 */
function seasonPageNamingShow(read, show) {
  const title = listingTitle(show);
  if (!title || title.replace(/ /g, '').length < 4) return null;
  const names = (el) => el === title || el.startsWith(`${title} `) && /^(tickets?|buy tickets?|on sale now|now playing|more info|learn more)$/.test(el.slice(title.length + 1));
  const hit = (read || []).find((r) => r && Array.isArray(r.text) && r.text.some(names));
  return hit ? hit.page : null;
}

/**
 * Same-host links whose whole text is the show's title ("The Death of
 * Meyerhold" -> /show/meyerhold/, a slug scoreVenuePage cannot spell).
 */
function linksNamingShow(html, pageUrl, show) {
  const title = listingTitle(show);
  if (!title || title.replace(/ /g, '').length < 4) return [];
  const { NON_SHOW_SEGMENT_RE } = require('./lib/ticket-link-discovery');
  const runYears = [show.openingDate, show.previewsStartDate, show.closingDate].map((d) => Number(String(d || '').slice(0, 4))).filter(Boolean);
  const host = bareHost(pageUrl);
  const out = new Set();
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  for (const m of src.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"'#]+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    if (foldTitle(decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/['’]/g, '')) !== title) continue;
    let u;
    try { u = new URL(m[1].replace(/&amp;/g, '&').trim(), pageUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || bareHost(u.href) !== host || u.pathname.replace(/\/+$/, '') === '') continue;
    // "/event?id=42" loses its event without the query, so it is not used.
    if ([...u.searchParams.keys()].some((k) => !/^(utm_\w+|fbclid|gclid)$/i.test(k))) continue;
    // The path must not say news, archive or another year (last season's run).
    const segs = u.pathname.toLowerCase().split('/').filter(Boolean);
    if (segs.some((seg) => NON_SHOW_SEGMENT_RE.test(seg))) continue;
    const pathYears = (u.pathname.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g) || []).map(Number);
    if (pathYears.some((y) => !runYears.includes(y))) continue;
    out.add(`https://${u.hostname}${u.pathname}`);
  }
  return [...out];
}

/**
 * BRO-7976 (Dec 23): this show's page on the venue's own website
 * (venue-site-pages.js says which site), or null. Reads only the home and
 * what's-on pages, so a hit is something the venue is selling now, never an
 * archived page. A spelled (guessed) site must name the show's city; a page on
 * a site shared by several venues must name this one.
 * Returns { url, host, homepage? }. `homepage` = a live researched website
 * whose page for the show was not found: the venue's front page still beats no
 * button (owner decision 2026-08-04, BRO-166).
 */
async function discoverVenueWebsitePage(show, sites, { fetchText = fetchVenueText, fetchStatusFn = fetchStatus, cache = new Map(), log = console.log } = {}) {
  const read = (url) => {
    if (!cache.has(url)) cache.set(url, Promise.resolve().then(() => fetchText(url)).then((t) => t || null, () => null));
    return cache.get(url);
  };
  for (const site of sites) {
    const home = `https://${site.host}/`;
    const homeHtml = await read(home);
    // A spelled host is this theatre's only if its page says so: name and city.
    if (!site.known && !(homeHtml && pageNames(homeHtml, site.mustNameCity) && pageNames(homeHtml, site.mustNameVenue))) continue;
    const listings = [home, `${home}whats-on/`];
    const links = [];
    const named = new Set();
    for (const listing of listings) {
      const html = await read(listing);
      if (!html) continue;
      links.push(...companySiteLinks(html, listing, new Set([site.host])));
      for (const u of linksNamingShow(html, listing, show)) if (!listings.some((l) => pageKey(l) === pageKey(u))) named.add(u);
    }
    // The slug match first: it carries the twin, tie and old-season guards.
    // Link text decides only when no path spells the title at all, so it can
    // never overrule those guards.
    let pick = pickCompanySitePage(links, show, listings);
    const slug = listingTitle(show).replace(/ /g, '-');
    const spelled = links.some((u) => String(u).toLowerCase().includes(slug));
    if (!pick && !spelled && new Set([...named].map(pageKey)).size === 1) pick = [...named][0];
    const url = pick ? await probeCompanyPage(pick, 15000, fetchStatusFn) : null;
    if (url && site.shared && !pageNames(await read(url), show.venue)) log(`  ✗ ${show.id}: ${url} does not name ${show.venue}`);
    else if (url) return { url, host: site.host };
    // The site is this theatre's: no other spelling can be too.
    break;
  }
  const known = sites.find((s) => s.known);
  if (!known) return null;
  if (show.officialUrl) {
    // Re-check of a page an earlier run stored: gone from the site and dead.
    const stale = /^venue-site:/.test(show.officialUrlSource || '')
      && !(await probeCompanyPage(show.officialUrl, 15000, fetchStatusFn));
    return stale ? { url: `https://${known.host}/`, host: known.host, homepage: true } : null;
  }
  const front = await probeCompanyPage(known.website, 15000, fetchStatusFn);
  return front ? { url: front, host: known.host, homepage: true } : null;
}

function loadVenueInfo() {
  try {
    return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'venue-info.json'), 'utf8'));
  } catch (err) {
    console.log(`  ⚠ data/venue-info.json unreadable (${err.message}); researched venue websites skipped`);
    return { venues: {} };
  }
}

/** Another row already uses this officialUrl (another run of the title at the company): not evidence for this one. */
function officialUrlHolder(shows, show, url) {
  return (shows || []).find((o) => o && o !== show && o.id !== show.id && o.officialUrl && pageKey(o.officialUrl) === pageKey(url)) || null;
}

function loadRegionalTickets() {
  try {
    return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'tour-tickets.json'), 'utf8')).regional || {};
  } catch {
    return {};
  }
}

async function main() {
  const data = loadShows();
  const shows = Array.isArray(data) ? data : data.shows;

  // BRO-8535: a regional show with an on-sale TodayTix listing matched to its
  // production (data/tour-tickets.json `regional`) already has its buy link on
  // the site; a SERP spend there can only add a lower-confidence duplicate.
  const regionalTickets = loadRegionalTickets();
  let targets = shows.filter(
    (s) =>
      (s.status === 'open' || s.status === 'previews') &&
      (!s.ticketLinks || s.ticketLinks.length === 0) &&
      !(regionalTickets[s.id] && regionalTickets[s.id].onSale)
  );
  if (ONLY_SHOW) targets = targets.filter((s) => s.id === ONLY_SHOW);
  // BRO-10359: free official-page phases only (never the paid search), after the shows with no button at all.
  const epochDay = Math.floor(Date.now() / 86_400_000);
  const listingOnly = rotateByDay(listingOnlyShows(shows, regionalTickets).filter((s) => !ONLY_SHOW || s.id === ONLY_SHOW), epochDay);

  console.log(`Open/previews shows without ticketLinks: ${targets.length}`);

  let added = 0;
  let misses = 0;

  // Phase 1 (BRO-7368): free venue-host lookup for shows at an allowlisted
  // regional venue. Same holder + liveness gates as the SERP path below.
  const venueCache = new Map();
  let venueTargets = targets.filter((s) => venueHostForShow(s));
  if (venueTargets.length > 0) {
    // Same day-of-month rotation as the SERP phase, so a budget cut-off never
    // starves the same tail of venue shows every day.
    const vOffset = new Date().getUTCDate() % venueTargets.length;
    venueTargets = venueTargets.slice(vOffset).concat(venueTargets.slice(0, vOffset)).slice(0, VENUE_LIMIT);
  }
  console.log(`Venue-host lookup: ${venueTargets.length} show(s) at an allowlisted venue host (--venue-limit=${VENUE_LIMIT}).`);
  for (const show of venueTargets) {
    if (!timeBudget.canStartItem(SERP_PHASE_RESERVE_MS + VENUE_ITEM_WORST_MS)) {
      console.log('\n⏱ Venue phase stopped to leave the SERP phase its time budget.');
      break;
    }
    console.log(`\n${show.id}: venue host ${venueHostForShow(show)}`);
    const requireListed = needsListingConfirmation(shows, show);
    const pick = await discoverVenuePage(show, { cache: venueCache, requireListed });
    if (!pick) { console.log('  ✗ no matching page on the venue site'); continue; }
    const holder = findTicketUrlHolder(shows, show, pick.url);
    if (holder) { console.log(`  ✗ ${pick.url} is already ${holder.id}'s listing`); continue; }
    if (!(await probeUrl(pick.url))) { console.log(`  ✗ URL failed liveness probe: ${pick.url}`); continue; }
    console.log(`  ✓ ${pick.platform}: ${pick.url}`);
    // Mark as filled even in --dry-run so the SERP phase does not re-spend on it.
    show.ticketLinks = [{ platform: pick.platform, url: pick.url, priceFrom: null, source: 'venue-sitemap' }];
    added++;
  }
  targets = targets.filter((s) => !s.ticketLinks || s.ticketLinks.length === 0);

  // Phase 2 (BRO-7668): the theatre's own page as officialUrl.
  // Only shows with a source to read (a first-party evidenceUrl or a theatreinX
  // listing); the cap then never spends itself on shows with nothing to read.
  // BRO-7976: or an allowlisted company's configured site (companySitePages).
  // Two a day here: one slow company site can take 135 s, and the no-button shows still wait for the venue-website phase.
  const hasPageToRead = (s) => needsOfficialPage(s) && (pickFirstPartyVenueUrl(s) || hubDetailUrl(s) || companySitePages(s).length > 0);
  const officialTargets = targets.filter(hasPageToRead)
    .concat(listingOnly.filter(hasPageToRead).slice(0, 2))
    .slice(0, VENUE_LIMIT);
  console.log(`\nFirst-party official page: ${officialTargets.length} show(s) with no ticket or official link and a page to read.`);
  let officialAdded = 0;
  const seasonCache = new Map();
  for (const show of officialTargets) {
    // BRO-7976 (Dec 18): a small reserve here, not the SERP phase's full 240s.
    // This phase is free and fills pages; the paid SERP phase missed 10 of 10
    // the same day. With the full reserve, a show with both a hub and a company
    // source (worst case 205s) never fit the 480s budget once the venue phase
    // had run, so Mexodus, How to Write a Holiday and Lamb's Festival were
    // skipped on every daily run.
    if (!timeBudget.canStartItem(OFFICIAL_PHASE_SERP_RESERVE_MS + officialItemWorstMs(show))) {
      console.log(`\n⏱ Official-page phase skipped ${show.id}: its worst case no longer fits the time budget.`);
      continue;
    }
    let url = await discoverOfficialPage(show);
    let source = null;
    if (!url) {
      // BRO-7976: the company's own season listing, after the hub/first-party paths.
      const hit = await discoverCompanySitePage(show, { cache: seasonCache });
      if (hit) {
        // A season/home page is the company's listing of every production, so
        // another row already using it is not a conflict.
        const holder = hit.seasonPage ? null : officialUrlHolder(shows, show, hit.url);
        if (holder) { console.log(`  ✗ ${show.id}: ${hit.url} is already ${holder.id}'s official page`); continue; }
        url = hit.url;
        source = `${hit.seasonPage ? 'company-season-page' : 'company-site'}:${hit.host}`;
      }
    }
    if (!url) { console.log(`  ✗ ${show.id}: no live first-party page`); continue; }
    console.log(`  ✓ ${show.id}: officialUrl ${url}${source ? ` (${source})` : ''}`);
    // In --dry-run too (nothing is saved), so the later phases see the real state.
    show.officialUrl = url;
    if (source) show.officialUrlSource = source;
    officialAdded++;
  }

  // Phase 2b (BRO-7976, Dec 23): the venue's own website, for shows with no
  // button first, then for shows whose button is only that site's front page,
  // then a re-check of pages this phase stored. Rotated by day within each.
  const venueInfo = loadVenueInfo();
  const spare = new Set(listingOnly);
  const siteRank = ({ show }) => (!show.officialUrl ? (spare.has(show) ? 1 : 0) : /^venue-site:/.test(show.officialUrlSource || '') ? 2 : 1);
  const siteAll = targets.concat(listingOnly)
    .filter((s) => s.category !== 'tour')
    .map((show) => ({ show, sites: venueSitesForShow(show, venueInfo) }))
    .filter((t) => t.sites.length > 0);
  const siteOffset = siteAll.length ? (epochDay * 7) % siteAll.length : 0;
  const siteTargets = siteAll.slice(siteOffset).concat(siteAll.slice(0, siteOffset))
    .sort((a, b) => siteRank(a) - siteRank(b));
  console.log(`\nVenue website: ${siteTargets.length} show(s) with a site to read.`);
  const siteCache = new Map();
  for (const { show, sites } of siteTargets) {
    if (!timeBudget.canStartItem(OFFICIAL_PHASE_SERP_RESERVE_MS + VENUE_WEBSITE_ITEM_WORST_MS)) {
      console.log('\n⏱ Venue-website phase stopped to leave the SERP phase its time budget.');
      break;
    }
    const hit = await discoverVenueWebsitePage(show, sites, { cache: siteCache });
    if (!hit) { console.log(`  ✗ ${show.id}: no page for it on ${sites.map((s) => s.host).join(', ')}`); continue; }
    if (hit.url === show.officialUrl) continue;
    const holder = hit.homepage ? null : officialUrlHolder(shows, show, hit.url);
    if (holder) { console.log(`  ✗ ${show.id}: ${hit.url} is already ${holder.id}'s official page`); continue; }
    const source = `${hit.homepage ? 'venue-homepage' : 'venue-site'}:${hit.host}`;
    console.log(`  ✓ ${show.id}: officialUrl ${hit.url} (${source})${show.officialUrl ? `, was ${show.officialUrl}` : ''}`);
    show.officialUrl = hit.url;
    show.officialUrlSource = source;
    officialAdded++;
  }
  const unread = [...siteCache.entries()].filter(([u]) => u.endsWith('.org/') || u.endsWith('.com/') || u.endsWith('.uk/'));
  const unreadCount = (await Promise.all(unread.map(([, p]) => p))).filter((t) => !t).length;
  console.log(`Venue website: ${unreadCount} of ${unread.length} front page(s) could not be read.`);
  console.log(`\nSERP phase: ${targets.length} show(s) still without ticketLinks.`);

  if (targets.length > LIMIT) {
    // Shows with no button first, few slots to tours, each group rotated by day.
    targets = serpTurnOrder(targets, LIMIT, epochDay);
    console.log(`Attempting ${targets.length} this run (--limit; no-button shows first, one slot in ten to tours); the daily cron cycles the rest.`);
  }

  for (const show of targets) {
    if (!timeBudget.canStartItem(MIN_REMAINING_MS_TO_START)) {
      console.log(`\n⏱ Time budget (${timeBudget.minutes} min) reached — remaining shows deferred to next run.`);
      break;
    }
    const query = buildTicketQuery(show);
    console.log(`\n${show.id}: SERP "${query}"`);
    let results = null;
    // Sites of the results Google would not let us open: enough to go and read the theatre's own.
    const hiddenSites = [];
    try {
      // Most Google links arrive as opaque tokens (72% on 2026-12-03); without this they
      // are dropped, the theatre's own page among them.
      results = await serpQuery(query, { nbResults: 10, resolveOpaque: true, hiddenSites });
    } catch (err) {
      console.log(`  ⚠ SERP error: ${err.message}`);
    }
    results = results || [];
    if (results.length + hiddenSites.length === 0) {
      console.log('  ✗ no SERP results');
      misses++;
      continue;
    }
    const pick = pickTicketUrl(results, show);
    if (!pick) {
      // Tours have no theatre of their own; the page read needs its own time.
      const sites = show.officialUrl || show.category === 'tour' ? [] : searchedVenueSites([...results, ...hiddenSites.map((url) => ({ url }))], show);
      const page = sites.length && timeBudget.canStartItem(VENUE_WEBSITE_ITEM_WORST_MS)
        ? await discoverVenueWebsitePage(show, sites, { cache: siteCache }).catch((err) => { console.log(`  ⚠ ${err.message}`); return null; })
        : null;
      if (page && !officialUrlHolder(shows, show, page.url)) {
        console.log(`  ✓ ${show.id}: officialUrl ${page.url} (venue-site:${page.host}, found by the search)`);
        show.officialUrl = page.url;
        show.officialUrlSource = `venue-site:${page.host}`;
        officialAdded++;
        continue;
      }
      console.log('  ✗ no allowlisted, title-matched result');
      misses++;
      continue;
    }
    // BRO-6280: the SERP can return another row's TodayTix listing (a tour's Broadway
    // parent, the real row of a duplicate stub); writing it mints a shared-ticket-identity pair.
    const holder = findTicketUrlHolder(shows, show, pick.url);
    if (holder) {
      console.log(`  ✗ ${pick.url} is already ${holder.id}'s listing`);
      misses++;
      continue;
    }
    const alive = await probeUrl(pick.url);
    if (!alive) {
      console.log(`  ✗ URL failed liveness probe: ${pick.url}`);
      misses++;
      continue;
    }
    console.log(`  ✓ ${pick.platform}: ${pick.url}`);
    if (!DRY_RUN) {
      // source marks lower-confidence SERP-discovered links so a bad batch can
      // be bulk-identified and rolled back without touching curated links.
      show.ticketLinks = [{ platform: pick.platform, url: pick.url, priceFrom: null, source: 'serp-fallback' }];
    }
    added++;
    // Space SERP calls out — same 500ms pacing as enrich-ticket-platform-links.
    await new Promise((r) => setTimeout(r, 500));
  }

  console.log(`\nDone: ${added} link(s) discovered, ${officialAdded} official page(s) set, ${misses} miss(es).`);
  if (added + officialAdded > 0 && !DRY_RUN) {
    saveShows(data);
    console.log('shows.json updated.');
  } else if (DRY_RUN) {
    console.log('(dry run — nothing written)');
  }
}

// Exported for the colocated test suite; the sweep only runs when invoked
// directly (requiring this module must never trigger a live SERP run —
// the cousin --help bug class, in require() form).
module.exports = {
  probeUrl, isVenueSiteHost, collectVenueUrls, discoverVenuePage,
  needsOfficialPage, hubDetailUrl, parseHubWebsite, probeFirstPartyUrl, discoverOfficialPage,
  parseHubTicketsUrl, hubTicketsUrlMatchesTitle, probeSameSiteUrl,
  companySitePages, companySiteHosts, companySiteLinks, pickCompanySitePage, probeCompanyPage,
  discoverCompanySitePage, officialUrlHolder, discoverVenueWebsitePage, linksNamingShow, pageText, seasonPageNamingShow, OFFICIAL_PHASE_SERP_RESERVE_MS, SERP_PHASE_RESERVE_MS, officialItemWorstMs,
};

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal:', err);
    process.exit(1);
  });
}
