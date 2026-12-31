// scripts/lib/four-oh-four-watch.js (BRO-7236)
//
// Pure analysis of Vercel 404 request-log rows for the daily 404 watch
// (scripts/check-404-watch.js). No I/O here so the test requires the real function.
//
// Two signals:
//   nullSlug   a path with a slug segment that is literally null / undefined / NaN / [object Object].
//              That is a dead internal link built from a missing value (seen live: /show/null,
//              /critics/outlets/null). High signal, so it is the alert.
//   routeFlood a route (Vercel's own route pattern) with many distinct 404 paths in the window.
//              Crawlers can produce this too, so it is reported in the summary and only alerts at
//              ROUTE_FLOOD_ALERT, a threshold set from a full-day dry run.
'use strict';

const BAD_SEGMENT_RE = /^(null|undefined|nan|\[object object\])$/i;

// Paths nobody can fix with a link change: browser and bot probes, PostHog's proxy, test fixtures.
const NOISE_RES = [
  /^\/favicon\.ico$/i,
  /^\/apple-touch-icon/i,
  /^\/(ingest|array)\//i,
  /^\/data\/shows\/fixture-.*\.json$/i,
  /^\/(wp-|wordpress|xmlrpc)/i,
  /\.php$/i,
  /(^|\/)\.(env|git|aws|ssh)(\/|$|\.)/i,
];

// Crawlers that run JS and build URLs from tokens in the page's RSC payload ("show", null). BRO-9026:
// all 84 daily /show/null hits were meta-externalagent / meta-webindexer; the served HTML has no such link
// and no human ever requested it. Their hits are counted but are not a dead link we emit.
const CRAWLER_UA_RE = /meta-(externalagent|webindexer)|facebookexternalhit|\b(googlebot|bingbot|applebot|gptbot|claudebot|perplexitybot|ahrefsbot|semrushbot|bytespider)\b/i;

function isCrawlerUa(ua) {
  return CRAWLER_UA_RE.test(String(ua || ''));
}

const ROUTE_FLOOD_REPORT = 20;
const ROUTE_FLOOD_ALERT = 60;
// BRO-9386: one non-crawler client guessed ~150 slugs in two one-hour bursts, each request claiming the home
// page as referer. A real dead link comes from the page that holds it, and the home page cannot hold 25 dead
// links in an hour, so such an hour is a scanner, not a batch of dead links. Counted, never alerted.
const SCANNER_BURST_MIN = 25;
const SCANNER_OTHER_MAX = 0.25; // other-referer 404s in that hour may not exceed this share of the burst's distinct paths

// BRO-9498: a steady trickle of guessed slugs (every critic name seen on a show page, tried as /critics/<name>) from
// non-crawler clients that send no referer at all. Nothing links to these paths, so they are not dead links we emit.
// Googlebot hits (crawler UA) and clicks from other pages (a referer) are never counted here, so a real batch of dead
// links like BRO-7229 still alerts. Below UNREFERRED_GUESS_MIN paths on one route nothing is excluded.
const UNREFERRED_GUESS_MIN = 25;
// Only routes whose pages nothing links to by guessable name. Email links, the app and privacy browsers send no
// referer, so on any other route an empty referer could be a real batch of dead links (BRO-7229).
const GUESSED_SLUG_ROUTES = new Set(['/critics/[slug]']);

// BRO-9498: command-line clients (our own page checks, mostly curl and node) follow no link on a page, so a missing address
// only they asked for, with no referer, is not a dead link. On 2026-12-30 they were 60 of the 130 /show/ hits.
// The iPhone app also calls itself BroadwayScorecard, followed by CFNetwork: its missing addresses are real, so they count.
const TOOL_UA_RE = /^(curl|node|undici|node-fetch|axios|wget|python|go-http-client|BroadwayScorecard(?!.*(CFNetwork|Darwin)))\b/i;

function isToolUa(ua) {
  return TOOL_UA_RE.test(String(ua || '').trim());
}

const SITE_RE = /^https?:\/\/(?:www\.)?broadwayscorecard\.com(\/[^?#]*)?/i;

/** PURE. The path of one of our own pages from a referer, "/" for the home page, null for anything else. */
function sitePagePath(ref) {
  const m = SITE_RE.exec(String(ref || '').trim());
  return m ? (m[1] || '/').replace(/(.)\/$/, '$1') : null;
}

/** PURE. Every same-site path a page links to (no query, no trailing slash). */
function linkedPaths(html) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/href=["'](?:https?:\/\/(?:www\.)?broadwayscorecard\.com)?(\/[^"'#?]*)/gi)) out.add(m[1].replace(/&amp;/g, '&').replace(/(.)\/$/, '$1'));
  return out;
}

/**
 * PURE. Does this page show a link to path? Critic and outlet pages send only the first 100 reviews as links and the rest
 * as page data ("show more"), so a show whose slug is in that data counts too.
 */
function pageLinksTo(html, path, links = linkedPaths(html)) {
  if (links.has(path)) return true;
  const slug = (/^\/show\/([^/]+)$/.exec(path) || [])[1];
  return !!slug && (html.includes(`"${slug}"`) || html.includes(`\\"${slug}\\"`));
}

/**
 * PURE. 404s whose referer is another page of ours: each may be a dead link that page shows. The caller fetches the
 * page and keeps the ones whose link is really there (a scanner can send any referer).
 * -> [{ path, page, hits }], most hits first.
 */
function deadLinkCandidates(rows) {
  const seen = new Set();
  const byPair = new Map();
  for (const r of rows || []) {
    if (!r || Number(r.statusCode) !== 404) continue;
    const id = r.requestId || `${r.timestamp}|${r.requestPath}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const path = cleanPath(r.requestPath).replace(/(.)\/$/, '$1');
    const page = sitePagePath(r.requestReferer);
    if (!path || !page || page === path || isNoise(path) || /\.(xml|txt|md)$/i.test(page)) continue;
    const key = `${path} ${page}`;
    const e = byPair.get(key) || { path, page, hits: 0 };
    e.hits += 1; byPair.set(key, e);
  }
  return [...byPair.values()].sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path));
}

function isSiteRootReferer(ref) {
  return /^https?:\/\/(www\.)?broadwayscorecard\.com\/?$/i.test(String(ref || '').trim());
}

function cleanPath(p) {
  return String(p || '').split(/[?#]/)[0];
}

function isNoise(path) {
  return NOISE_RES.some((re) => re.test(path));
}

function badSlugSegment(path) {
  return cleanPath(path).split('/').some((seg) => {
    let s = seg;
    try { s = decodeURIComponent(seg); } catch { /* keep raw */ }
    return BAD_SEGMENT_RE.test(s);
  });
}

// Keep only printable path characters so a hostile request path cannot inject markdown or mentions.
function safe(p) {
  return cleanPath(p).replace(/[^A-Za-z0-9\-._~/%[\]]/g, '?').slice(0, 120);
}

// rows: Vercel request-log rows ({requestPath, route, statusCode, requestId}).
function analyze(rows, opts = {}) {
  const homeLinks = opts.homeLinks || null; // paths the live home page links to; null = could not read it
  const floodAlert = opts.routeFloodAlert || ROUTE_FLOOD_ALERT;
  const seen = new Set();
  const byRoute = new Map();
  const nullSlug = new Map();
  const crawlerNull = new Map();
  let total = 0; let noise = 0; let kept = 0;
  const otherRefHour = new Map(); // route|hour -> distinct paths 404ing for non-crawlers from any other referer (real traffic)
  const rootRefHour = new Map(); // route|hour -> Set of paths asked with the home page as referer, no crawler UA
  for (const r of rows || []) {
    if (!r || Number(r.statusCode) !== 404) continue;
    const key = r.requestId || `${r.timestamp}|${r.requestPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    total += 1;
    const path = cleanPath(r.requestPath);
    if (!path || isNoise(path)) { noise += 1; continue; }
    kept += 1;
    const route = r.route || '(unknown route)';
    const e = byRoute.get(route) || { route, hits: 0, crawlerHits: 0, otherHits: 0, paths: new Set(), pathHits: new Map(), scanPaths: new Map(), asideHits: new Map(), referredPaths: new Set() };
    if (isCrawlerUa(r.clientUserAgent) || String(r.requestReferer || '').trim()) e.referredPaths.add(path); // any hit that a link or a crawler could explain
    e.hits += 1; e.paths.add(path); byRoute.set(route, e);
    e.pathHits.set(path, (e.pathHits.get(path) || 0) + 1);
    const hk = `${route}|${String(r.timestamp || '').slice(0, 13) || 'no-time'}`;
    if (!isCrawlerUa(r.clientUserAgent) && !isSiteRootReferer(r.requestReferer)) (otherRefHour.get(hk) || otherRefHour.set(hk, new Set()).get(hk)).add(path); // someone else is hitting it too: real traffic
    if (isSiteRootReferer(r.requestReferer) && !isCrawlerUa(r.clientUserAgent)) {
      const set = rootRefHour.get(hk) || new Set(); set.add(path); rootRefHour.set(hk, set);
      (e.scanPaths.get(path) || e.scanPaths.set(path, []).get(path)).push(hk); // one entry per hit
    }
    // Asked for by a tool, or by a browser claiming to come from a home page that does not link there.
    const fromHome = isSiteRootReferer(r.requestReferer) && !isCrawlerUa(r.clientUserAgent);
    if ((isToolUa(r.clientUserAgent) && !String(r.requestReferer || '').trim()) || (fromHome && homeLinks && !homeLinks.has(path.replace(/(.)\/$/, '$1')))) e.asideHits.set(path, (e.asideHits.get(path) || 0) + 1);
    if (isCrawlerUa(r.clientUserAgent)) e.crawlerHits += 1;
    else e.otherHits += 1;
    if (badSlugSegment(path) && isCrawlerUa(r.clientUserAgent)) {
      const n = crawlerNull.get(path) || { path, hits: 0, route };
      n.hits += 1; crawlerNull.set(path, n);
    } else if (badSlugSegment(path)) {
      const n = nullSlug.get(path) || { path, hits: 0, route };
      n.hits += 1; nullSlug.set(path, n);
    }
  }
  const routes = [...byRoute.values()]
    .map((e) => {
      const isBurstHour = (hk) => rootRefHour.get(hk).size >= SCANNER_BURST_MIN && (otherRefHour.has(hk) ? otherRefHour.get(hk).size : 0) <= rootRefHour.get(hk).size * SCANNER_OTHER_MAX;
      // A path is scanner traffic only when EVERY hit on it was a home-page-referer hit in a burst hour.
      const scanner = new Set([...e.scanPaths].filter(([p, hks]) => hks.length === e.pathHits.get(p) && hks.every(isBurstHour)).map(([p]) => p));
      for (const [p, n] of e.asideHits) if (n === e.pathHits.get(p)) scanner.add(p); // every hit, or it stays counted
      const unreferred = [...e.paths].filter((p) => !scanner.has(p) && !e.referredPaths.has(p));
      const guessed = GUESSED_SLUG_ROUTES.has(e.route) && unreferred.length >= UNREFERRED_GUESS_MIN ? unreferred : [];
      for (const p of guessed) scanner.add(p);
      const real = [...e.paths].filter((p) => !scanner.has(p));
      return { route: e.route, hits: e.hits, crawlerHits: e.crawlerHits, otherHits: e.otherHits, distinct: real.length, scannerDistinct: scanner.size, guessedDistinct: guessed.length, samples: real.slice(0, 5).map(safe) };
    })
    .sort((a, b) => b.distinct - a.distinct || b.hits - a.hits);
  const nullPaths = [...nullSlug.values()].sort((a, b) => b.hits - a.hits).map((n) => ({ path: safe(n.path), route: n.route, hits: n.hits }));
  const crawlerNullPaths = [...crawlerNull.values()].sort((a, b) => b.hits - a.hits).map((n) => ({ path: safe(n.path), route: n.route, hits: n.hits }));
  const floods = routes.filter((r) => r.distinct >= Math.min(ROUTE_FLOOD_REPORT, floodAlert));
  const alerts = [];
  if (nullPaths.length) alerts.push({ kind: 'null-slug', routes: [...new Set(nullPaths.map((n) => n.route))].sort(), paths: nullPaths });
  for (const f of floods.filter((r) => r.distinct >= floodAlert)) alerts.push({ kind: 'route-flood', route: f.route, distinct: f.distinct, samples: f.samples });
  return { total, noise, kept, routes, nullPaths, crawlerNullPaths, floods, alerts };
}

// Markdown for GITHUB_STEP_SUMMARY and the alert body. Paths are already sanitized by analyze().
function renderSummary(result, meta = {}) {
  const lines = ['### 404 watch', ''];
  lines.push(`Window: ${meta.windowLabel || 'last 24h'}. ${result.total} 404s, ${result.noise} ignored as noise, ${result.kept} counted.`);
  if (meta.truncated) lines.push('', '**Incomplete:** the page cap was hit, so the counts below are a lower bound.');
  if (result.nullPaths.length) {
    lines.push('', '**Dead links built from a missing value (null/undefined in the slug):**');
    for (const n of result.nullPaths.slice(0, 15)) lines.push(`- \`${n.path}\` (${n.hits} hits, route \`${n.route}\`)`);
  }
  if ((result.crawlerNullPaths || []).length) {
    lines.push('', '**Null-slug requests from crawlers (not a link we emit, not alerted):**');
    for (const n of result.crawlerNullPaths.slice(0, 5)) lines.push(`- \`${n.path}\` (${n.hits} hits, route \`${n.route}\`)`);
  }
  const dl = result.deadLinks;
  if (dl) {
    lines.push('', `**Dead links on our own pages:** ${dl.found.length} (${dl.checked} suspects checked${dl.unread ? `, ${dl.unread} could not be read` : ''})`);
    for (const d of dl.found.slice(0, 20)) lines.push(`- \`${safe(d.path)}\` linked from \`${safe(d.page)}\``);
  }
  if (result.routes.length) {
    lines.push('', '| Route | Distinct paths | Hits | Request sources | Examples |', '| --- | ---: | ---: | --- | --- |');
    for (const r of result.routes.slice(0, 12)) lines.push(`| \`${r.route}\` | ${r.distinct}${r.scannerDistinct ? ` (+${r.scannerDistinct} from a scanner burst or our own checks, not counted)` : ''} | ${r.hits} | ${r.crawlerHits} crawler, ${r.otherHits} other/unknown | ${r.samples.slice(0, 3).map((s) => `\`${s}\``).join(' ')} |`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { isToolUa, sitePagePath, linkedPaths, pageLinksTo, deadLinkCandidates, UNREFERRED_GUESS_MIN, analyze, isCrawlerUa, renderSummary, safe, isNoise, badSlugSegment, ROUTE_FLOOD_REPORT, ROUTE_FLOOD_ALERT, SCANNER_BURST_MIN, isSiteRootReferer };
