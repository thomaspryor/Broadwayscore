'use strict';
/**
 * gap-url-find.js — find the original web address of a review we only know
 * from a quote (NO_URL), using free sources first (BRO-7171, owner challenge
 * 2026-11-09: 780 "not findable" reviews were written off after a 0/20 SERP
 * pilot on Daily Mail alone; no other method had been tried).
 *
 * Methods, in cost order (each returns candidate urls; none decides identity:
 * the gap-acceptance gate does that on the fetched text):
 *   AGG_LINK        outbound links to the outlet on the aggregator pages we
 *                   already archived for the show (data/aggregator-archive)
 *   OUTLET_SITEMAP  the outlet's own dated sitemap for the review's day
 *                   (adapters only where the outlet publishes one)
 *   WAYBACK_CDX     Wayback CDX: the outlet's host + review-section prefix
 *                   (learned from our own corpus), date window, show-title
 *                   keyword filter
 *   COMMON_CRAWL    Common Crawl url index, same filter (often overloaded)
 *   SERP            url-discovery.discoverCorrectUrl (paid)
 *   SLUG_GUESS      the outlet's url template learned from our corpus with
 *                   this show's slug put in, verified by fetch
 *
 * Pure helpers are exported for tests; IO goes through `deps`.
 */

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'your', 'our', 'a', 'an', 'of', 'to', 'at', 'in', 'on', 'is', 'it',
  'musical', 'play', 'new', 'review', 'theatre', 'theater', 'broadway', 'london', 'west', 'end', 'revival', 'tour']);

const METHODS = Object.freeze(['AGG_LINK', 'OUTLET_SITEMAP', 'WAYBACK_CDX', 'COMMON_CRAWL', 'SERP', 'SLUG_GUESS']);
// BRO-8690: the order a live URL_FIND runs them: local and one-fetch methods
// first, the slow public indexes next, the paid search last, so a review
// found cheaply never spends a paid search. METHODS keeps its order (ledger
// and progress readers iterate it).
const URL_FIND_RUN_ORDER = Object.freeze(['AGG_LINK', 'OUTLET_SITEMAP', 'SLUG_GUESS', 'WAYBACK_CDX', 'COMMON_CRAWL', 'SERP']);

function asciiFold(s) { return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, ''); }

/** Distinctive lowercase title words (>=3 chars, not stop words). */
function titleTokens(title) {
  const words = asciiFold(title).toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  const sig = words.filter((w) => w.length >= 3 && !STOP.has(w));
  return sig.length ? [...new Set(sig)] : [...new Set(words.filter((w) => w.length >= 2))];
}

/** The url path words (slug), lowercased. Never used as identity, only to rank candidates. */
function pathWords(url) {
  let p = '';
  try { p = decodeURIComponent(new URL(url).pathname); } catch { p = String(url || ''); }
  return asciiFold(p).toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
}

/** Share of the title's tokens present as whole words in the url path (0..1). */
function slugTitleScore(url, title) {
  const toks = titleTokens(title);
  if (!toks.length) return 0;
  const words = new Set(pathWords(url));
  return toks.filter((t) => words.has(t)).length / toks.length;
}

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const DAY = 86400000;

/** Fallback window from the show id's year (no date on file or show). */
function yearWindow(showId) {
  const y = (String(showId || '').match(/-(\d{4})$/) || [])[1];
  if (!y) return null;
  return { from: `${y}0101`, to: `${Number(y) + 1}0630`, anchor: `${y}0101`, anchorKind: 'showIdYear' };
}

/**
 * Wayback / sitemap date window for a review. A stored publishDate is the
 * strongest anchor; else the show's opening (press) date, else previews.
 * @returns {{from:string,to:string,anchor:string,anchorKind:string}|null} yyyymmdd
 */
function dateWindow(review, show, { wide = false } = {}) {
  const t = (v) => { const x = Date.parse(v || ''); return Number.isFinite(x) ? x : null; };
  const pd = t(review && review.publishDate);
  const od = t(show && show.openingDate);
  const pv = t(show && show.previewsStartDate);
  const anchor = pd || od || pv;
  if (!anchor) return null;
  const kind = pd ? 'publishDate' : od ? 'openingDate' : 'previewsStartDate';
  const before = pd ? 4 : 30;
  const after = wide ? 3 * 365 : (pd ? 21 : 75);
  return { from: ymd(anchor - before * DAY), to: ymd(anchor + after * DAY), anchor: ymd(anchor), anchorKind: kind };
}

/**
 * Where an outlet keeps its reviews, learned from urls already in our corpus
 * for that outlet. Pure.
 * @param {string[]} urls corpus urls of the outlet (any tier)
 * @returns {{hosts:string[], prefixes:string[]}} prefixes are "host/seg" (no scheme)
 */
function learnOutletProfile(urls) {
  const hostN = new Map();
  const preN = new Map();
  let n = 0;
  for (const u of urls) {
    let x; try { x = new URL(u); } catch { continue; }
    if (/web\.archive\.org|archive\.ph|archive\.today/.test(x.hostname)) continue;
    n++;
    const host = x.hostname.replace(/^www\./, '');
    hostN.set(host, (hostN.get(host) || 0) + 1);
    const seg = x.pathname.split('/').filter(Boolean)[0];
    // Date-first paths (/2018/06/...) and ids carry no section: use the host.
    if (seg && !/^\d+$/.test(seg) && !/\.(?:html?|asp|php)$/i.test(seg)) {
      const k = `${host}/${seg}`;
      preN.set(k, (preN.get(k) || 0) + 1);
    }
  }
  if (!n) return { hosts: [], prefixes: [] };
  const hosts = [...hostN.entries()].filter(([, c]) => c / n >= 0.1).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([h]) => h);
  const prefixes = [...preN.entries()].filter(([k, c]) => c / n >= 0.15 && hosts.includes(k.split('/')[0]))
    .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k);
  // BRO-8542: /YYYY/MM/ first paths (variety.com/2024/11/...): a month prefix
  // is a far smaller Wayback scan than the whole host with a regex filter.
  let ym = 0; let yOnly = 0;
  for (const u of urls) {
    let p; try { p = new URL(u).pathname; } catch { continue; }
    if (/^\/(?:19|20)\d{2}\/(?:0[1-9]|1[0-2])\//.test(p)) ym++; else if (/^\/(?:19|20)\d{2}\//.test(p)) yOnly++;
  }
  // 90%: a date prefix never sees the outlet's undated urls, so only outlets
  // that (almost) always date them qualify (reviews.json 2026-11-30: variety
  // 0.92, nytimes 0.99, deadline 0.99; mixed ones like nypost 0.72 and vulture
  // 0.61 keep the host-wide scan).
  const datePath = ym / n >= 0.9 ? 'ym' : (ym + yOnly) / n >= 0.9 ? 'y' : null;
  return { hosts, prefixes, ...(datePath ? { datePath } : {}) };
}

/**
 * Date-path prefixes covering the WHOLE window (never a truncated subset: an
 * empty answer is recorded as "nothing found", so a dropped month would write
 * the review off unsearched). Month prefixes when the window spans at most
 * `maxMonths` months, else year prefixes. Pure. BRO-8542.
 */
function windowDatePrefixes(window, datePath, { maxMonths = 3 } = {}) {
  const ms = [];
  let y = Number(window.from.slice(0, 4)); let m = Number(window.from.slice(4, 6));
  const endY = Number(window.to.slice(0, 4)); const endM = Number(window.to.slice(4, 6));
  while (y < endY || (y === endY && m <= endM)) { ms.push(`${y}/${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } }
  if (datePath === 'ym' && ms.length <= maxMonths) return ms;
  return [...new Set(ms.map((x) => x.slice(0, 4)))];
}

/**
 * Directories where the outlet's review slugs START with the show title,
 * learned from our corpus (e.g. telegraph.co.uk/theatre/what-to-see/,
 * thestage.co.uk/reviews/{year}/). A prefix query on <dir><title-slug> is the
 * cheapest Wayback lookup there is (no date scan). Pure.
 * @param {Array<{url:string,title:string}>} samples
 * @returns {string[]} "host/path/" dirs, {year} where a year segment varies
 */
function learnTitleStartDirs(samples) {
  const n = new Map();
  for (const { url, title } of samples) {
    if (!title) continue;
    let x; try { x = new URL(url); } catch { continue; }
    const segs = x.pathname.split('/').filter(Boolean);
    if (segs.length < 2) continue;
    const last = segs[segs.length - 1].toLowerCase();
    const slug = slugify(title);
    if (slug.length < 3 || !last.startsWith(slug)) continue;
    const dir = `${x.hostname.replace(/^www\./, '')}/${segs.slice(0, -1).map((s) => (/^(?:19|20)\d{2}$/.test(s) ? '{year}' : s)).join('/')}/`;
    n.set(dir, (n.get(dir) || 0) + 1);
  }
  return [...n.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d);
}

/** Cheap no-date Wayback prefix queries on title-start dirs (pure). */
function titleStartQueries({ dirs, title, years }) {
  const words = slugify(title).split('-').filter(Boolean);
  if (!words.length) return [];
  const stem = words.slice(0, Math.min(words.length, 3)).join('-');
  const out = [];
  for (const d of dirs) {
    const ys = d.includes('{year}') ? years : [null];
    for (const y of ys) {
      out.push('https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({
        url: `${d.replace('{year}', y)}${stem}`, matchType: 'prefix', collapse: 'urlkey', fl: 'original,timestamp,statuscode', limit: '100',
        // BRO-8827: always bounded around the review date (an unbounded prefix scan takes minutes or 504s)
        ...(years && years.length ? { from: String(Math.min(...years)), to: String(Math.max(...years) + 1) } : {}),
      }).toString());
    }
  }
  return out;
}

/**
 * Outbound links from an aggregator page to the outlet's hosts. Pure.
 * @returns {Array<{url:string, anchor:string, context:string}>}
 */
function extractOutboundLinks(html, hosts) {
  if (!html || !hosts || !hosts.length) return [];
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*?href\s*=\s*(["'])(https?:\/\/[^"']+)\1[^>]*>([\s\S]{0,400}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    let href = m[2].replace(/&amp;/g, '&');
    const { unwrapArchiveSnapshotUrl } = require('./archive-snapshot-url');
    href = unwrapArchiveSnapshotUrl(href) || href;
    let host; try { host = new URL(href).hostname.replace(/^www\./, ''); } catch { continue; }
    if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) continue;
    let p = ''; try { p = new URL(href).pathname; } catch { /* ignore */ }
    if (!p || p === '/' || p.split('/').filter(Boolean).length < 1) continue;
    const key = href.replace(/[?#].*$/, '').replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const ctxStart = Math.max(0, m.index - 600);
    const context = html.slice(ctxStart, m.index + m[0].length + 300).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    out.push({ url: href, anchor: m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), context });
  }
  return out;
}

/** Lower-cased, accent-folded surname; the acceptance gate's rule (camel-case joins split). */
function surnameOf(name) {
  return asciiFold(require('./gap-acceptance').surnameOf(name)).toLowerCase();
}

/**
 * Rank candidate urls for one review: critic surname near the link, title
 * words in the slug, inside the date window when a capture date is known.
 * Pure. Highest first; ties keep input order.
 */
function rankCandidates(cands, { title, criticName }) {
  const sur = surnameOf(criticName);
  const scored = cands.map((c, i) => {
    let s = slugTitleScore(c.url, title) * 2;
    if (sur && sur !== 'unknown' && asciiFold(`${c.anchor || ''} ${c.context || ''}`).toLowerCase().includes(sur)) s += 1.5;
    if (sur && sur !== 'unknown' && pathWords(c.url).includes(sur)) s += 0.5;
    if (/\b(?:review|reviews|theatre|theater|stage|culture|arts|entertainment)\b/.test(pathWords(c.url).join(' '))) s += 0.3;
    return { ...c, score: Math.round(s * 100) / 100, i };
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i);
}

/** CDX regex token: the longest title token (CDX filter is server-side). */
function cdxFilterToken(title) {
  const toks = titleTokens(title).sort((a, b) => b.length - a.length);
  return toks[0] || null;
}

/** Wayback CDX query urls for a review (pure; the caller fetches). */
function waybackQueries({ profile, title, window }) {
  const tok = cdxFilterToken(title);
  if (!tok || !window) return [];
  // Section prefixes first; else date prefixes covering the whole window on
  // every host (BRO-8542: a month or year scan answers where a host-wide regex
  // scan hits the archive's 60s cutoff); else the whole host.
  const roots = profile.prefixes.length ? profile.prefixes.map((p) => `${p}/`)
    : profile.datePath ? profile.hosts.flatMap((h) => windowDatePrefixes(window, profile.datePath).map((d) => `${h}/${d}/`))
      : profile.hosts.map((h) => `${h}/`);
  return roots.map((root) => 'https://web.archive.org/cdx/search/cdx?' + new URLSearchParams({
    url: root, matchType: 'prefix', from: window.from, to: window.to,
    filter: `original:.*${tok}.*`, collapse: 'urlkey', fl: 'original,timestamp,statuscode', limit: '200',
  }).toString().replace(/filter=original%3A/, 'filter=original:'));
}

/** Parse CDX text lines into candidates whose slug matches the title. Pure. */
// BRO-8630: index entries keep the capture's port ("http://www.newyorker.com:80/..."); the
// https upgrade below then made "https://...:80/", which no browser can open (ERR_SSL_PROTOCOL_ERROR).
function stripDefaultPort(u) { return String(u).replace(/^(https?:\/\/[^/?#:]+):(?:80|443)(?=[/?#]|$)/i, '$1'); }

function parseCdxCandidates(text, title, { minScore = 0.5 } = {}) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || '').split('\n')) {
    const [raw, ts, status] = line.trim().split(/\s+/);
    if (!raw || !/^https?:/.test(raw)) continue;
    const orig = stripDefaultPort(raw);
    if (/\/(?:amp|tmg\.build|window\.JSON|ak\.[a-z0-9]+)\/?$/i.test(orig) || /\.(?:jpg|png|gif|css|js|json|xml)(?:$|\?)/i.test(orig)) continue;
    const key = orig.replace(/^https?:\/\/(?:www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '');
    if (seen.has(key)) continue;
    if (slugTitleScore(orig, title) < minScore) continue;
    seen.add(key);
    out.push({ url: orig.replace(/^http:/, 'https:'), capturedAt: ts, status });
  }
  return out;
}

/**
 * Learn a fill-in url template for the outlet from corpus urls whose path
 * holds their own show's slug words verbatim. Pure.
 * @param {Array<{url:string,title:string}>} samples
 * @returns {string[]} templates with {slug}, most common first
 */
function learnSlugTemplates(samples) {
  const n = new Map();
  for (const { url, title } of samples) {
    const slug = titleTokens(title).length ? slugify(title) : null;
    if (!slug || !url || !url.includes(`/${slug}`)) continue;
    const t = url.replace(/^http:/, 'https:').replace(`/${slug}`, '/{slug}');
    // Only a segment that is the slug (optionally "-review") is guessable; a
    // slug followed by headline words is not.
    const seg = (t.split('/').find((x) => x.includes('{slug}')) || '').replace(/\.html?$/, '');
    if (!/^\{slug\}(?:-review)?$/.test(seg)) continue;
    if (/\d{3,}/.test(t.replace(/\/(?:19|20)\d{2}\//g, '/'))) continue; // ids: not guessable
    if (/\/(?:19|20)\d{2}\//.test(t)) continue; // dated paths: not guessable without the date
    n.set(t, (n.get(t) || 0) + 1);
  }
  return [...n.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t]) => t);
}

function slugify(title) {
  return asciiFold(title).toLowerCase().replace(/&/g, 'and').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Daily Mail / Mail on Sunday day sitemaps (free, one file per day). */
const SITEMAP_ADAPTERS = Object.freeze({
  'daily-mail': (day) => `https://www.dailymail.co.uk/sitemap-articles-day~${day}.xml`,
  'mail-on-sunday': (day) => `https://www.dailymail.co.uk/sitemap-articles-day~${day}.xml`,
});

/** Days to read for a sitemap adapter: the anchor day and the few after it. */
function sitemapDays(window, { span = 4 } = {}) {
  if (!window) return [];
  const a = Date.parse(`${window.anchor.slice(0, 4)}-${window.anchor.slice(4, 6)}-${window.anchor.slice(6, 8)}`);
  const days = [];
  const start = window.anchorKind === 'publishDate' ? -1 : 0;
  for (let i = start; i < span; i++) days.push(new Date(a + i * DAY).toISOString().slice(0, 10));
  return days;
}

function parseSitemapLocs(xml) {
  const out = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/g;
  let m;
  while ((m = re.exec(String(xml || '')))) out.push(m[1].replace(/&amp;/g, '&'));
  return out;
}

// ---------------------------------------------------------------- IO side

// BRO-8808 / BRO-8822: index.commoncrawl.org refuses this Mac's IP at connect, and through ScrapingBee it
// 503/504s (live 2026-12-06), so the proxy route never answered. Common Crawl queries now fall through to the
// ZipNum index FILES on data.commoncrawl.org (cc-zipnum-index.js): after a refused connect for the rest of the
// process, and per query on a 5xx / network failure. The collection list comes from data.commoncrawl.org/crawl-data/.
let ccDirectRefused = false;
// The file route reads a static CDN (cluster.idx chunks cached on disk, so a query is mostly 1-3 block reads), not
// the overloaded index server the N x 4s sweep pacing protects: 1s between queries per process.
const CC_FILE_GAP_MS = Number(process.env.CC_FILE_GAP_MS || 1000);
const CC_PROXY_RETRY_MS = Number(process.env.CC_PROXY_RETRY_MS || 1500);
function resetCcRoute() { ccDirectRefused = false; }
/** Answer an index.commoncrawl.org url (query or collinfo.json) from data.commoncrawl.org. */
// BRO-8862: onWait/maxWaitMs reach the range reads, so time queued behind the shared data.commoncrawl.org limiter
// extends the lookup's deadline and the method clock (it is not the method's own time).
async function ccViaFiles(url, timeoutMs = 90000, { onWait = null, maxWaitMs = undefined } = {}) {
  const Z = require('./cc-zipnum-index');
  const route = defaultDeps.ccFileRoute || ((u, o) => (Z.isCollinfoUrl(u) ? Z.collinfoFromDataSite() : Z.answerIndexQuery(u, o)));
  try { return await route(url, { timeoutMs, onWait, maxWaitMs }); } catch (e) {
    e.ccFileRoute = true;
    if (e.status === 404) e.status = 502; // a missing index file is never "no captures" (runMethod reads a CC 404 as empty)
    throw e;
  }
}
const isIndexOutage = (e) => !!e && (e.status >= 500 || (!e.status && /fetch failed|aborted|timeout|ECONN|ETIMEDOUT|socket/i.test(`${e.name} ${e.message} ${(e.cause && e.cause.code) || ''}`)));

function defaultDeps() {
  return {
    proxyProbe: UFC.makeProxyProbe({ fetchViaProxy: (u, o) => require('./scraper').fetchWithScrapingBee(u, o) }), // BRO-8810: the one second-IP confirmation before a method is called down
    fetchText: async (url, { timeoutMs = 90000, onWait = null, maxWaitMs = Infinity, priority = 'high' } = {}) => {
      const AC = require('./archive-cdx');
      const RL = require('./archive-rate-limiter');
      const headers = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) BroadwayScorecard/1.0' };
      const reqHeaders = AC.archiveRequestHeaders(url, headers);
      // BRO-8822: once Common Crawl's index server has refused this IP, read its index files for the rest of the process.
      const cc = AC.isCcIndexUrl(url);
      const filesOnly = (tmo = timeoutMs) => ccViaFiles(url, tmo, { onWait, maxWaitMs });
      // BRO-9097: the CC index through the proxy (its own daily cap) before the ZipNum files, which answer S3 "SlowDown"
      // 503 to nearly every read from here. A "No Captures" 404 is the empty answer (thrown status 404); any other proxy
      // miss falls through to the files (proxyTried: fetchIndexWithRetry never pays the proxy again for it).
      const viaFiles = async (directErr = null) => {
        if (!RL.ccProxyApplies(url)) return filesOnly();
        // The CC index server itself times out heavy prefix+filter queries at ~10s under load (502/504 from every IP:
        // live 2026-12-11, 3/8 answered on the first try, every one within 3 tries), so a fast upstream miss is asked
        // again (CC_PROXY_TRIES, default 4, inside this query's time). A proxy timeout or a cap/skip is not retried.
        const tries = Math.max(1, Number(process.env.CC_PROXY_TRIES || 4));
        const end = Date.now() + timeoutMs;
        let pe = null;
        for (let t = 0; t < tries; t++) {
          const left = end - Date.now();
          try {
            return await RL.proxyIndexFetch(url, directErr, { host: RL.CC_INDEX, timeoutMs: Math.min(left, 50000), fetchViaProxy: defaultDeps.ccProxyFetch || ((u, o) => require('./scraper').fetchWithScrapingBee(u, o)) });
          } catch (e) {
            if (e.ccNoCaptures) throw e;
            pe = pe && pe.proxyCharged && !e.proxyCharged ? Object.assign(e, { proxyCharged: true }) : e;
            if (!e.proxyCharged || e.noRetry || /slower than/.test(e.message)) break; // a deterministic 404 or a timeout: asking again changes nothing
            if (t < tries - 1) await new Promise((r) => setTimeout(r, Number(process.env.CC_PROXY_RETRY_MS || CC_PROXY_RETRY_MS)));
          }
        }
        try { return await filesOnly(Math.max(5000, end - Date.now())); } catch (fe) { if (pe && pe.proxyCharged) fe.proxyTried = true; throw fe; } // the files get what the proxy tries left
      };
      if (cc && ccDirectRefused) return viaFiles();
      let r;
      // BRO-8826: every archive request (retries and confirmations included) takes a slot from the shared cross-process limiter;
      // a refused/reset connect or 503 from web.archive.org starts the shared backoff and throws a typed rate_limited error.
      // index.commoncrawl.org refusals stay the BRO-8822 file-route fallback (they never reach the Wayback backoff).
      // BRO-8862: priority 'low' = the Wayback prefix lane; the drivers' exact lookups (default 'high') go first.
      // BRO-9244: inside the nightly (ARCHIVE_URL_FIND_QUEUE_CAP_MS set) this pool's Wayback reads hold back while the shared
      // queue is deeper than the cap instead of stacking it 180-290s deep, so the ARCHIVE strategy's snapshot reads (90s
      // queue limit) are still admitted. Wayback only; Common Crawl hosts keep their own queues.
      // High priority only: the Wayback prefix lane ('low'/'normal') never takes the cap even if it inherits the env.
      const maxQueueMs = RL.governedHost(url) === RL.WAYBACK && priority === 'high' ? RL.urlFindQueueCapMs() : null;
      try { r = await RL.rateLimitedFetch(url, { headers: reqHeaders }, { maxWaitMs, maxQueueMs, onWait, timeoutMs, priority }); } catch (e) {
        if (cc && (AC.isConnectRefused(e) || (e.cause && AC.isConnectRefused(e.cause)))) { ccDirectRefused = true; return viaFiles(e); }
        if (cc && (e.rateLimited || isIndexOutage(e))) return viaFiles(e);
        // BRO-8826 (2026-12-10): web.archive.org refusing this network is not fixed by waiting; a high-priority Wayback
        // index query the limiter refused is asked once through the capped proxy lane. Any proxy miss keeps the direct error.
        // BRO-9244: a capped read refused for queue depth is our own pacing, not the host refusing us: no proxy credit;
        // it ends as out of time in fetchIndexWithRetry (waitTooLong -> timeBudget).
        if (e.rateLimited && e.queueCapped) throw e;
        if (e.rateLimited && RL.proxyLaneApplies(url, { priority })) {
          let body;
          // proxyTried: fetchIndexWithRetry does not retry it (a retry would pay the proxy again for the same miss).
          try { body = await RL.proxyIndexFetch(url, e, { timeoutMs, fetchViaProxy: (u, o) => require('./scraper').fetchWithScrapingBee(u, o) }); } catch (pe) {
            if (pe && pe.authRequired) throw pe; // BRO-9244
            if (pe && pe.indexRefused) { const he = new Error('HTTP 403'); he.status = 403; throw he; } // BRO-9328: as the direct bare 403 below
            e.proxyTried = true; throw e;
          }
          if (AC.classifyArchiveResponse(200, body)) throw AC.authRequiredError(url);
          return body;
        }
        throw e;
      }
      if (cc && r.status >= 500) return viaFiles(); // overloaded index server: the files answer the same query
      // BRO-8000: the Internet Archive's CDX 403s without auth (also as a 200 upstream_error envelope): a typed blocked route, not an outage or "no capture".
      const body = await r.text(); // a body read that times out is a failed query (transient), never an empty answer
      if (AC.isArchiveIndexUrl(url) && AC.classifyArchiveResponse(r.status, body)) throw AC.authRequiredError(url);
      if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
      return body;
    },
    readFile: (p) => require('fs').readFileSync(p, 'utf8'),
    exists: (p) => require('fs').existsSync(p),
    discoverCorrectUrl: (review, sb, opts) => require('./url-discovery').discoverCorrectUrl(review, sb, opts),
  };
}

const AGG_DIRS = ['bww-roundups', 'bww-reviews', 'dtli', 'show-score', 'nyc-theatre', 'playbill-verdict', 'westendtheatre',
  'theatre-reviews', 'lbo-roundups', 'thestage-roundups', 'stagedoor'];

/** Aggregator pages we hold for a show: archive files by show id + aliases. */
function aggregatorFilesFor(showId, archiveDir, deps) {
  const path = require('path');
  const out = [];
  const base = showId.replace(/-(?:west-end|off-broadway|off-west-end|tour|regional)?-?(\d{4})$/, '-$1');
  for (const d of AGG_DIRS) {
    for (const id of [...new Set([showId, base])]) {
      for (const ext of ['.html', '.json']) {
        const p = path.join(archiveDir, d, id + ext);
        if (deps.exists(p)) out.push(p);
      }
    }
  }
  return out;
}

/**
 * Run one method for one review. Returns {method, candidates[], error?, cost}.
 * `ctx` = { review, show, title, profile, hosts, archiveDir, templates, serpKeys, allowPaid }
 */
// BRO-8721: URL_FIND's SERP retry queries (url-discovery urlFindVariantQuery).
// GAP_URL_FIND_SERP_VARIANTS=0 turns them off.
function serpQueryVariants(env = process.env) {
  return String(env.GAP_URL_FIND_SERP_VARIANTS || '1').trim() === '0' ? [] : ['surname', 'bare'];
}

async function runMethod(method, ctx, deps = defaultDeps()) {
  const { review, show, title, profile } = ctx;
  const res = { method, candidates: [], tried: [], error: null, paid: 0 };
  // BRO-8690: the method's time budget for this review (ctx.budgetMs overrides; 0 = none).
  const budget = ctx.budgetMs != null ? ctx.budgetMs : methodBudgetMs(method);
  // Mutable: time spent queued behind the archive pacing is added back (the
  // budget is the method's own time; concurrent reviews share one index queue).
  const clock = { deadlineMs: budget > 0 ? Date.now() + budget : null, maxDeadlineMs: budget > 0 ? Date.now() + 3 * budget : null };
  const outOfTime = () => clock.deadlineMs != null && Date.now() >= clock.deadlineMs - 3000;
  try {
    if (method === 'AGG_LINK') {
      const files = aggregatorFilesFor(review.showId, ctx.archiveDir, deps);
      res.tried.push(`${files.length} archived aggregator page(s)`);
      for (const f of files) {
        const links = extractOutboundLinks(deps.readFile(f), ctx.hosts);
        // Site navigation (a BWW page links to BWW everywhere): keep links whose
        // slug names the show or whose surrounding text names the critic.
        const sur = surnameOf(review.criticName);
        const relevant = (l) => slugTitleScore(l.url, title) >= 0.5
          || (sur && sur !== 'unknown' && asciiFold(`${l.anchor} ${l.context}`).toLowerCase().includes(sur));
        for (const l of links.filter(relevant)) res.candidates.push({ ...l, from: require('path').basename(require('path').dirname(f)) });
      }
    } else if (method === 'OUTLET_SITEMAP') {
      const ad = SITEMAP_ADAPTERS[review.outletId];
      if (!ad) { res.tried.push('no sitemap adapter for outlet'); return res; }
      const w = dateWindow(review, show);
      for (const day of sitemapDays(w)) {
        if (outOfTime()) { res.error = `${method} method_time_budget`; break; }
        const u = ad(day);
        res.tried.push(u);
        let xml; try { xml = await deps.fetchText(u, { timeoutMs: clock.deadlineMs != null ? Math.max(1000, Math.min(60000, clock.deadlineMs - Date.now())) : 60000 }); } catch (e) {
          // BRO-8810: classify (one cached proxy confirmation per host) so a blocked sitemap never reads as an outage.
          let tag = ''; try { const c = await UFC.confirmMethodFailure(`${method}:${new URL(u).host}`, e, { probe: deps.proxyProbe, url: u, cache: failureClassCache }); tag = UFC.classTag(c.cls); } catch (_) { /* unclassified */ }
          res.error = `sitemap ${day}: ${tag}${e.message}`; continue;
        }
        for (const loc of parseSitemapLocs(xml)) if (slugTitleScore(loc, title) >= 0.5) res.candidates.push({ url: loc.replace('dailymail.com', 'dailymail.co.uk'), via: day });
      }
    } else if (method === 'WAYBACK_CDX') {
      // BRO-8827 redesign: in budget = exact url= lookups (~1-2s) of the candidates earlier methods produced, plus
      // prefix results the slow lane already cached. A prefix query not answered yet is queued for the lane
      // (scripts/wayback-prefix-lane.js) and the method stays open (res.pending -> 'pending_index'), never an error.
      if (!profile.hosts.length) { res.tried.push('no outlet host known'); return res; }
      const w = dateWindow(review, show) || yearWindow(review.showId);
      const y = Number(w ? w.anchor.slice(0, 4) : (String(review.showId).match(/(\d{4})$/) || [])[1]);
      const main = w ? waybackQueries({ profile, title, window: w }) : [];
      const ts = ctx.titleDirs && ctx.titleDirs.length && y ? titleStartQueries({ dirs: ctx.titleDirs, title, years: [y, y + 1] }) : [];
      const prefixQs = [...main, ...ts].map((q) => WQ.boundPrefixQuery(q, w ? { from: w.from, to: w.to } : {}));
      const hostSet = new Set([...(ctx.hosts || []), ...profile.hosts].map((h) => String(h).replace(/^www\./, '').toLowerCase()));
      const lane = deps.waybackLane || WQ;
      const refused = new Set([...(deps.prefixRefusedHosts || PREFIX_REFUSED_RUN), ...lane.refusedHosts()]);
      const plan = WQ.planReview({ prefixQueries: prefixQs, priorCandidates: ctx.priorCandidates, hosts: hostSet, refused, cacheRead: (q) => lane.readPrefixCache(q) });
      const overCap = plan.overCap.length;
      if (!prefixQs.length && !plan.exact.length) { res.tried.push(w ? 'no title token to search' : 'no date to anchor the search'); return res; }
      for (const body of plan.cached) res.candidates.push(...parseCdxCandidates(body, title));
      if (plan.cached.length) res.tried.push(`${plan.cached.length} prefix result(s) from the lane cache`);
      let errors = 0; let ran = 0; let breakerErr = null;
      for (let i = 0; i < plan.exact.length; i++) {
        const x = plan.exact[i];
        if (outOfTime()) { errors++; ran++; res.error = `${method} method_time_budget`; continue; }
        res.tried.push(x.q); ran++;
        const sub = { deadlineMs: clock.deadlineMs, maxDeadlineMs: clock.maxDeadlineMs };
        if (clock.deadlineMs != null) sub.deadlineMs = Math.min(clock.deadlineMs, Date.now() + WQ.queryShareMs(clock.deadlineMs - Date.now(), plan.exact.length - i));
        const subStart = sub.deadlineMs;
        try {
          const t = await fetchIndexWithRetry(x.q, deps, { ...(deps.indexRetry || {}), method, budget: sub, timeoutMs: WQ.EXACT_QUERY_MS });
          mergeSub(clock, sub, subStart);
          if (/\s(?:200|30\d)\s*$/m.test(String(t))) res.candidates.push({ url: x.url, via: 'exact_lookup' });
        } catch (e) {
          mergeSub(clock, sub, subStart);
          if (e.kind === 'archive_auth_required') { res.error = 'archive_auth_required'; res.blocked = 'archive_auth_required'; break; }
          if (e.kind === 'index_ip_blocked') { res.error = 'index_ip_blocked'; res.blocked = 'index_ip_blocked'; break; }
          errors++;
          // BRO-8542: the failure that opened the breaker keeps its label; a later bare skip never overwrites it.
          if (e.indexDown) { if (!e.breakerSkip && !breakerErr) breakerErr = indexDownLabel(method, e); res.error = breakerErr || INDEX_SKIP_LABEL; break; }
          res.error = e.timeBudget ? `${method} method_time_budget` : `${method} exact lookup: ${e.message}`;
        }
      }
      for (const q of plan.pending) lane.enqueuePrefix(q, { showId: review.showId, outletId: review.outletId });
      if (plan.notApplicable.length) res.tried.push(`${plan.notApplicable.length} prefix quer${plan.notApplicable.length === 1 ? 'y' : 'ies'} not applicable (host-wide or section-wide scan too broad to answer): exact lookups only`);
      // BRO-8827: every query too broad and no link to look up = the index was never asked: not a "no candidates" answer.
      if (plan.notApplicable.length === prefixQs.length && !plan.exact.length) res.tried.push('nothing narrow enough to ask the archive');
      if (plan.parked.length) { res.pending = 'prefix_parked'; res.tried.push(`${plan.parked.length} prefix quer${plan.parked.length === 1 ? 'y' : 'ies'} the lane gave up on for now (re-queued after a cooldown)`); }
      if (plan.pending.length) { res.pending = 'prefix_queued'; res.tried.push(`${plan.pending.length} prefix quer${plan.pending.length === 1 ? 'y' : 'ies'} queued for the slow lane`); }
      if (plan.refused.length) { res.pending = res.pending || PREFIX_REFUSED; res.tried.push(`prefix refused for ${plan.refused.join(', ')}: exact lookups only`); }
      if (overCap > 0) { res.pending = res.pending || 'prefix_over_cap'; res.tried.push(`${overCap} prefix queries over the per-review cap: asked on a later pass`); }
      // BRO-8741: scans too heavy to ever answer (504 on every try while a sibling query answered): typed and listed,
      // never pending and never a silent "no candidates" (gap-strategies writes WAYBACK_CDX 'scan_infeasible').
      const infeasible = plan.scanInfeasible || [];
      if (infeasible.length) { res.scanInfeasible = infeasible.map((q) => WQ.queryTarget(q)); res.tried.push(`${infeasible.length} prefix scan(s) scan_infeasible (HTTP 504 on every try while sibling queries answered): ${res.scanInfeasible.join(', ')}`); }
      // BRO-9097: what the open Wayback work is. Only an all-queued pass (the lane will ask every query) may count as
      // Wayback's answer (gap-route-exhaustion archiveAnswered); parked / refused queries are not asked, over-cap ones only on a later pass.
      if (res.pending || infeasible.length) res.pendingParts = { queued: plan.pending.length, parked: plan.parked.length, refused: plan.refused.length, overCap, ...(infeasible.length ? { scanInfeasible: infeasible.length, scanInfeasibleTargets: res.scanInfeasible } : {}) };
      // Exact lookups that partly failed: the method answered; a pure failure (nothing else answered) stays the error.
      if (errors && (errors < ran || plan.cached.length) && !res.blocked && !breakerErr) res.error = `${method} partial: ${errors}/${ran} queries failed`;
    } else if (method === 'COMMON_CRAWL') {
      if (!profile.hosts.length) { res.tried.push('no outlet host known'); return res; }
      const w = dateWindow(review, show) || yearWindow(review.showId);
      const stages = [];
      if (w) stages.push(commonCrawlQueries({ profile, title, window: w }));
      if (!stages.length) { res.tried.push('no date to anchor the search'); return res; }
      let errors = 0; let ran = 0; let breakerErr = null; let indexStop = false;
      for (const qs of stages) {
        if (res.blocked || indexStop) break;
        for (let qi = 0; qi < qs.length; qi++) {
          const q = qs[qi];
          // BRO-8690: out of time: the rest of the queries are unsearched (counted as errors, so the method stays open).
          if (outOfTime()) { ran++; errors++; res.error = `${method} method_time_budget`; continue; }
          res.tried.push(q);
          ran++;
          let txt;
          const sub = { deadlineMs: clock.deadlineMs, maxDeadlineMs: clock.maxDeadlineMs };
          const subStart = sub.deadlineMs;
          try { txt = await fetchIndexWithRetry(q, deps, { ...(deps.indexRetry || {}), method, budget: sub }); mergeSub(clock, sub, subStart); } catch (e) {
            mergeSub(clock, sub, subStart);
            // BRO-8000: auth refusal blocks every query on this route; stop, and never read it as "no capture".
            if (e.kind === 'archive_auth_required') { res.error = 'archive_auth_required'; res.blocked = 'archive_auth_required'; errors++; break; }
            // BRO-8808: the index refuses our IP and no proxy answered: our access problem, never an outage or "no capture".
            if (e.kind === 'index_ip_blocked') { res.error = 'index_ip_blocked'; res.blocked = 'index_ip_blocked'; errors++; break; }
            // The Common Crawl index answers 404 for "no captures": an empty result, not an outage.
            if (e.status === 404) { txt = ''; } else if (e.indexDown) {
              // BRO-8542: the breaker is open: the rest of this review's queries would only skip. The FIRST real failure
              // (the one that opened it, or a failed probe) is the label, never overwritten by a later bare skip or a
              // 'partial' summary, so the method alert still sees it. Tag first so the 160-char slice keeps it.
              errors++; if (!e.breakerSkip && !breakerErr) breakerErr = indexDownLabel(method, e);
              res.error = breakerErr || INDEX_SKIP_LABEL; indexStop = true; break;
            } else { errors++; res.error = e.timeBudget ? `${method} method_time_budget` : `${method} ${(() => { const l = UFC.classifyLocal(e); return l.cls && !l.needsConfirm ? UFC.classTag(l.cls) : ''; /* BRO-8808: local-only guesses (blocked_us, transient) need a second IP */ })()}${e.message}`; continue; }
          }
          res.candidates.push(...parseCcCandidates(txt, title));
        }
      }
      // Some queries answered: the method ran, the errors are reported but
      // the method only counts as done when every query answered.
      if (!ran) res.tried.push('no crawl covers the review dates');
      if (errors && errors < ran && !res.blocked && !breakerErr) res.error = `${method} partial: ${errors}/${ran} queries failed`;
    } else if (method === 'SERP') {
      if (!ctx.allowPaid) { res.tried.push('paid search not allowed this run'); return res; }
      const { scrapingBeeKey = '', brightDataKey = '' } = ctx.serpKeys || {};
      if (!scrapingBeeKey && !brightDataKey) { res.error = 'no_serp_key'; return res; }
      res.paid++;
      const target = { showId: review.showId, outletId: review.outletId, outlet: review.outlet, url: '', criticName: review.criticName, source: review.source };
      // BRO-8721: urlFind resolves Google's opaque result links; when the first
      // search finds nothing usable, retry without "review"/"Broadway"/year
      // (title + critic surname, then the title alone). First hit wins.
      let found = await deps.discoverCorrectUrl(target, scrapingBeeKey, { brightDataKey, urlFind: true });
      res.tried.push('discoverCorrectUrl');
      for (const queryVariant of serpQueryVariants()) {
        if (found) break;
        res.paid++; // each variant is its own paid search
        found = await deps.discoverCorrectUrl(target, scrapingBeeKey, { brightDataKey, urlFind: true, queryVariant });
        res.tried.push(`discoverCorrectUrl:${queryVariant}`);
      }
      if (found === '__SERP_UNAVAILABLE__') res.error = 'serp_unavailable';
      else if (found) res.candidates.push({ url: typeof found === 'string' ? found : found.url });
    } else if (method === 'SLUG_GUESS') {
      const slug = slugify(title);
      for (const t of ctx.templates || []) res.candidates.push({ url: t.replace('{slug}', slug), guessed: true });
      if (!(ctx.templates || []).length) res.tried.push('no fill-in url template for outlet (ids or dates in its urls)');
    }
  } catch (e) {
    res.error = `${method}: ${String(e.message).slice(0, 120)}`;
  }
  res.candidates = rankCandidates(res.candidates, { title, criticName: review.criticName });
  return res;
}

/**
 * The Wayback and Common Crawl indexes answer 503/429/504 under load. Retry
 * with backoff; a final failure is the caller's non-evidence `error`, never a
 * "nothing found".
 */
const INDEX_MIN_GAP_MS = 4000;
// BRO-8690: pacing is per index (Wayback and Common Crawl are different
// servers; one shared clock made each wait on the other), and a caller
// reserves its slot before it sleeps, so concurrent URL_FIND searches queue
// at the gap instead of all waking on the same tick and bursting.
const nextIndexSlotMs = {};
// BRO-8739: the full-backlog sweep runs N driver processes, each with its own
// pacing clock; it sets GAP_URL_FIND_INDEX_GAP_MS = N x 4000 so all N together
// ask archive.org / Common Crawl no faster than one nightly process does.
function indexGapMs(env = process.env) {
  const n = Number(env.GAP_URL_FIND_INDEX_GAP_MS);
  return Number.isFinite(n) && n >= INDEX_MIN_GAP_MS ? n : INDEX_MIN_GAP_MS;
}
function reserveIndexSlot(key, now = Date.now(), gapMs = indexGapMs()) {
  const k = key || '_';
  const at = Math.max(now, nextIndexSlotMs[k] || 0);
  nextIndexSlotMs[k] = at + gapMs;
  return at - now;
}
function resetIndexPacing() { for (const k of Object.keys(nextIndexSlotMs)) delete nextIndexSlotMs[k]; }
// BRO-8690: a method's whole lookup for one review has a time budget (its own
// time: queueing behind the pacing is added back). The nightly measured ~2 min
// per review (2026-12-02: 282s, 238s, 224s); a review that runs out its budget
// leaves the method 'error' (open, retried another night), never "no capture".
// Sized 2026-12-02: the real queue averages 2.9 Wayback queries a review
// (median 2, p90 6) and archive.org answered a narrow CDX query in ~60s that
// day, so 200s is one slow round of a typical review's queries.
// SERP has none: its paid call cannot be cancelled, so a local timeout would
// abandon a search that keeps spending (ship-check 2026-12-02).
// BRO-8740: widened for the retries below (a review's typical 3 Wayback queries
// can each need a second try after a 60s 504; Common Crawl fails fast, 2-10s,
// but a review asks up to 6 crawl/host queries with up to 4 tries each).
const METHOD_BUDGET_MS = Object.freeze({ OUTLET_SITEMAP: 45000, WAYBACK_CDX: require('./wayback-query-plan').WAYBACK_BUDGET_MS, COMMON_CRAWL: 120000 });
const methodBudgetMs = (m, env = process.env) => {
  const n = Number(env[`GAP_URL_FIND_${m}_BUDGET_MS`]);
  return Number.isFinite(n) && n > 0 ? n : (METHOD_BUDGET_MS[m] || 0);
};
/** True while `method`'s index breaker is open (fail-fast window): the review skips it with no call at all. */
function indexBreakerOpen(method, { breaker = defaultIndexBreaker, now = Date.now } = {}) {
  return (breaker[method] || 0) >= INDEX_BREAKER_LIMIT && now() < (breaker[`${method}:openUntil`] || 0);
}
// Circuit breaker: after INDEX_BREAKER_LIMIT consecutive transient failures
// for a method, its index queries fail fast ('index_down_this_run', an error,
// so METHOD_DONE never counts it) for a cool-down, then ONE probe query runs:
// an answer closes the breaker, a failure reopens it for twice as long (capped).
// Any success resets everything. BRO-7966; BRO-8542: the old breaker never
// reopened, so three slow archive.org answers early in a night skipped Wayback
// for all ~500 reviews after them (510/510 errored 2026-11-30).
// BRO-8740: 3 opened it all night long. Probed 2026-12-04 from the Mac: the SAME
// tiny CDX query answered 200 (18-44s), 503 "Temporarily Offline" (5s) and 504
// (60s) on back-to-back tries, and Common Crawl alternated 502/504/answer, so
// failures are random load-shedding, not an outage. Three in a row happen many
// times a night at that rate; each opening skipped every in-flight review for
// 10+ min (2,358 of 2,702 WAYBACK_CDX errors since 11-26 were those skips).
// Eight consecutive failed tries (a dead index reaches it in two queries) is
// ~1 in 250 at a 50% try failure rate.
const INDEX_BREAKER_LIMIT = 8;
// BRO-8862: consecutive failures alone latched Common Crawl "down" in all 16 sweep processes (1,266 of 2,491 rows
// skipped as index_down_this_run) while most of each process's lookups had answered. The breaker now also needs a
// sustained failure ratio over the method's last INDEX_BREAKER_WINDOW tries: a dead index (no answers in the window)
// still opens at INDEX_BREAKER_LIMIT, a busy one keeps trying until 3 of every 4 recent tries fail.
const INDEX_BREAKER_WINDOW = 20;
const INDEX_BREAKER_MIN_RATIO = 0.75;
/** Record one try's outcome in the method's sliding window; returns the window's failure ratio. */
function breakerWindow(breaker, method, failed) {
  const k = `${method}:win`;
  const w = Array.isArray(breaker[k]) ? breaker[k] : (breaker[k] = []);
  w.push(failed ? 1 : 0);
  while (w.length > INDEX_BREAKER_WINDOW) w.shift();
  return w.reduce((a, b) => a + b, 0) / w.length;
}
const INDEX_BREAKER_COOLDOWN_MS = 10 * 60000;
const INDEX_BREAKER_MAX_COOLDOWN_MS = 60 * 60000;
const defaultIndexBreaker = {};
const UFC = require('./url-find-failure-class');
const WQ = require('./wayback-query-plan');
const PREFIX_REFUSED_RUN = new Set(); // BRO-8827: hosts whose Wayback prefix queries 403, for the life of the process (the run)
const failureClassCache = {}; // BRO-8810: method -> last second-IP confirmation
// BRO-8827: fold a per-query sub-clock's pacing extension back into the method clock, never past the 3x cap.
function mergeSub(clock, sub, subStart) { if (clock.deadlineMs == null) return; const d = clock.deadlineMs + (sub.deadlineMs - subStart); clock.deadlineMs = clock.maxDeadlineMs != null ? Math.min(d, clock.maxDeadlineMs) : d; }
function resetFailureClassCache() { for (const k of Object.keys(failureClassCache)) delete failureClassCache[k]; }
function resetIndexBreaker(b = defaultIndexBreaker) { for (const k of Object.keys(b)) delete b[k]; }
// A query that ran out its time (our timeout, or the archive's own 60s cutoff,
// a 504) was too heavy, not proof the index is down: narrow queries answered in
// 17-48s on 2026-11-30 while section-wide regex scans 504'd at exactly 60s
// (BRO-8542 probe). It counts half toward the breaker. BRO-8740: it is retried
// ONCE (HEAVY_TRIES): the same tiny query also 504s at random (2026-12-04 probe),
// and its second try usually answers; a truly heavy scan costs one extra minute.
const HEAVY_FAILURE_WEIGHT = 0.5;
const HEAVY_TRIES = 2;
// BRO-8740: tries for a fast transient failure (503 "Temporarily Offline", 502,
// 429, fetch failed): these cost seconds, and a retry a few seconds later
// usually answers. Was 2.
const INDEX_TRIES = 4;
const INDEX_RETRY_BASE_MS = 5000;
const isHeavyFailure = (e) => !!e && (e.status === 504 || e.name === 'TimeoutError' || e.name === 'AbortError' || (!e.status && /aborted|timeout/i.test(String(e.message || ''))));
const INDEX_SKIP_LABEL = 'index_down_this_run';
/** Ledger label for the failure that opened the breaker or a failed cool-down probe (a real failed lookup, not a skip). */
function indexDownLabel(method, e) { return `[${INDEX_SKIP_LABEL}] ${method} ${UFC.classTag(e.failureClass)}${e.message}`; }
function indexDownError() { const e = new Error('index_down_this_run'); e.indexDown = true; e.breakerSkip = true; return e; }
async function fetchIndexWithRetry(q, deps, { tries = INDEX_TRIES, heavyTries = HEAVY_TRIES, baseMs = INDEX_RETRY_BASE_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), method = null, now = Date.now, cooldownMs = INDEX_BREAKER_COOLDOWN_MS, maxCooldownMs = INDEX_BREAKER_MAX_COOLDOWN_MS, timeoutMs = 90000, deadlineMs = null, budget = null } = {}) {
  // budget: {deadlineMs} shared with the caller, extended by our pacing wait.
  const clock = budget || { deadlineMs };
  let last;
  const breaker = (deps && deps.indexBreaker) || defaultIndexBreaker;
  const openKey = `${method}:openUntil`;
  const coolKey = `${method}:cooldownMs`;
  let probing = false;
  if (method && (breaker[method] || 0) >= INDEX_BREAKER_LIMIT) {
    if (now() < (breaker[openKey] || 0)) throw indexDownError();
    // Cool-down over: one probe query, no retry. Reserve the slot first so an
    // overlapping caller fails fast instead of probing too.
    probing = true;
    breaker[openKey] = now() + (breaker[coolKey] || cooldownMs);
  }
  const n = probing ? 1 : tries;
  let heavySeen = 0;
  // BRO-8740 ship-check (Codex): another caller opened the breaker while this one was mid-retry.
  const openedMeanwhile = () => method && !probing && (breaker[method] || 0) >= INDEX_BREAKER_LIMIT && now() < (breaker[openKey] || 0);
  for (let i = 0; i < n; i++) {
    if (i > 0 && openedMeanwhile()) { last.indexDown = true; throw last; }
    // BRO-8690: the method's budget for this review caps the query's own time.
    // Out of time is not an index failure (the breaker is not touched; a
    // probe that never asked hands the probe back). Checked before taking a
    // pacing slot, so a dead query never holds a place in the queue.
    const outOfBudget = () => { if (probing) breaker[openKey] = now(); const e = new Error('method_time_budget'); e.timeBudget = true; return e; };
    if (clock.deadlineMs != null && clock.deadlineMs - Date.now() < 3000) throw outOfBudget();
    // Pace index calls: heavy prefix scans in a burst draw 503s.
    const wait = reserveIndexSlot(method, Date.now(), method === 'COMMON_CRAWL' && ccDirectRefused ? CC_FILE_GAP_MS : indexGapMs());
    if (wait > 0) {
      await sleep(wait);
      // Queue time is not the method's own time (capped at 3x the budget overall).
      if (clock.deadlineMs != null) clock.deadlineMs = clock.maxDeadlineMs != null ? Math.min(clock.deadlineMs + wait, clock.maxDeadlineMs) : clock.deadlineMs + wait;
    }
    let tmo = timeoutMs;
    if (clock.deadlineMs != null) {
      const left = clock.deadlineMs - Date.now();
      if (left < 3000) throw outOfBudget();
      tmo = Math.min(tmo, left);
    }
    try {
      // BRO-8826: time spent queued behind the shared cross-process limiter is not the method's own time (as with the pacing wait above);
      // a wait that cannot fit the budget (a shared backoff) is skipped, not slept.
      // BRO-8862: the wait is bounded by the 3x cap (where onWait stops extending the clock), not the current deadline:
      // under 16 drivers an exact lookup's fair share (~40s) was shorter than the Wayback queue, so 1,079 of 2,491 sweep
      // rows failed 'method_time_budget' in under 15s without sending one query.
      const capMs = clock.maxDeadlineMs != null ? clock.maxDeadlineMs : clock.deadlineMs;
      const maxWaitMs = capMs != null ? Math.max(0, capMs - Date.now() - 3000) : Infinity;
      const out = await deps.fetchText(q, { timeoutMs: tmo, maxWaitMs, onWait: (w) => { if (clock.deadlineMs != null) clock.deadlineMs = clock.maxDeadlineMs != null ? Math.min(clock.deadlineMs + w, clock.maxDeadlineMs) : clock.deadlineMs + w; } });
      if (method) { breaker[method] = 0; delete breaker[openKey]; delete breaker[coolKey]; breakerWindow(breaker, method, false); }
      return out;
    } catch (e) {
      last = e;
      // BRO-8826: the shared limiter / backoff pausing us is pacing, not index trouble: it never touches the breaker. A wait too long for
      // this review's budget ends the query as out of time (the method stays open); a refused/reset/503 retries after the shared backoff.
      // BRO-9097: a query the CC proxy lane already paid for (then the files failed) is not retried: a retry pays again.
      if (e.proxyTried && !e.rateLimited && e.status !== 404) { if (probing) breaker[openKey] = now(); throw e; }
      if (e.rateLimited) {
        if (probing) breaker[openKey] = now();
        if (e.waitTooLong) { e.timeBudget = true; throw e; }
        if (e.proxyTried) throw e; // BRO-8826: the proxy lane already missed this query; a retry would pay it again
        if (i < n - 1) continue;
        throw e;
      }
      // A timeout our own budget shortened says nothing about the index.
      if (tmo < timeoutMs && !e.status && isHeavyFailure(e)) { if (probing) breaker[openKey] = now(); e.timeBudget = true; throw e; }
      const transient = !e.status || [429, 500, 502, 503, 504].includes(e.status);
      if (!transient) throw e;
      // Admitted before the breaker opened: its failure neither re-opens nor doubles the cool-down.
      if (openedMeanwhile()) { last.indexDown = true; throw last; }
      const heavy = isHeavyFailure(e);
      if (method) breaker[method] = (breaker[method] || 0) + (heavy ? HEAVY_FAILURE_WEIGHT : 1);
      const ratio = method ? breakerWindow(breaker, method, true) : 1;
      // BRO-8862: enough in a row but not sustained (the window still holds answers): stay closed, just under the limit,
      // so the next failure re-checks (a counter left at the limit would read as an expired breaker and probe).
      // Never for a breaker that already opened this episode (openKey set until a success): that one only closes by answering.
      if (method && !probing && !breaker[openKey] && breaker[method] >= INDEX_BREAKER_LIMIT && ratio < INDEX_BREAKER_MIN_RATIO) breaker[method] = INDEX_BREAKER_LIMIT - HEAVY_FAILURE_WEIGHT;
      if (method && breaker[method] >= INDEX_BREAKER_LIMIT) {
        const cool = breaker[coolKey] ? Math.min(breaker[coolKey] * 2, maxCooldownMs) : cooldownMs;
        breaker[coolKey] = cool;
        breaker[openKey] = now() + cool;
        // BRO-8810: before the breaker says "down", ask a second IP once (cached per method): blocked_us / transient stay honest.
        // BRO-8822: a Common Crawl file-route failure is not confirmed through the proxy (its probe asks index.commoncrawl.org,
        // a different host that fails from every IP): it stays unclassified, an index-trouble night at most, never 'down'.
        if (!last.ccFileRoute) { try { const c = await UFC.confirmMethodFailure(method, last, { probe: deps && deps.proxyProbe, url: q, cache: failureClassCache }); last.failureClass = UFC.ledgerClass(c); } catch (_) { /* label stays unclassified */ } }
        last.indexDown = true; throw last;
      }
      if (heavy && ++heavySeen >= heavyTries) throw e;
      if (i < n - 1) {
        // BRO-8740 ship-check: a backoff that would run past the method's budget never gets its try; fail the query now.
        const backoff = baseMs * (i + 1) * (i + 1);
        if (clock.deadlineMs != null && Date.now() + backoff > clock.deadlineMs - 3000) throw e;
        await sleep(backoff);
      }
    }
  }
  throw last;
}

// Common Crawl: one index per crawl; pick the crawls covering the window.
let _ccCollections = null;
function setCcCollections(list) { _ccCollections = list; }
function commonCrawlQueries({ profile, title, window }) {
  const tok = cdxFilterToken(title);
  if (!tok || !window || !_ccCollections) return [];
  const from = Date.parse(`${window.from.slice(0, 4)}-${window.from.slice(4, 6)}-${window.from.slice(6, 8)}`);
  const to = Date.parse(`${window.to.slice(0, 4)}-${window.to.slice(4, 6)}-${window.to.slice(6, 8)}`);
  const cols = _ccCollections.filter((c) => Date.parse(c.to) >= from && Date.parse(c.from) <= to + 120 * DAY).slice(-3);
  // BRO-8822: date-path outlets search their window's month/year dirs (as Wayback does): a whole-host prefix is
  // hundreds of index blocks in the ZipNum files, a month dir a handful. Every dir of the window is kept (never a
  // truncated subset: an empty answer is "nothing found").
  const roots = profile.prefixes.length ? profile.prefixes.slice(0, 2)
    : profile.datePath ? profile.hosts.slice(0, 2).flatMap((h) => windowDatePrefixes(window, profile.datePath).map((d) => `${h}/${d}`))
      : profile.hosts.slice(0, 2);
  const out = [];
  for (const c of cols) for (const r of roots) out.push(`${c['cdx-api']}?url=${encodeURIComponent(`${r}/*`)}&output=json&filter=~url:.*${tok}.*&fl=url,timestamp,status&limit=200`);
  return out;
}
function parseCcCandidates(text, title) {
  const lines = String(text || '').split('\n').map((l) => { try { const j = JSON.parse(l); return `${j.url} ${j.timestamp} ${j.status}`; } catch { return ''; } });
  return parseCdxCandidates(lines.join('\n'), title);
}

// A method counts as tried only when it ran to the end: it found nothing, does
// not apply to the outlet (no sitemap adapter, no fill-in template), or every
// link it found was fetched and refused by the acceptance gate. 'error' (index
// down) and 'skipped_paid' (budget) do not count.
const METHOD_DONE = new Set(['no_candidates', 'not_applicable', 'candidates_refused']);
// BRO-8950: a link the method found, READ, and refused on its content (no more text than ours, a teaser, junk)
// is an answer: "this page has nothing better". Before this, found_unreadable on such a link reset route
// exhaustion and the complete-pass ceiling, so 846 historic reviews re-found the same page weekly forever.
// Walled codes (bot_challenge / paywalled / login_required) were NOT read: they stay waits for a login.
// multi_show_split: our record is one show's section of a multi-show piece (gap-acceptance), so every found link is refused.
// Not 'garbage': content-quality calls registration walls and subscription prompts garbage (ship-check).
const NO_GAIN_CODES = new Set(['not_longer', 'not_materially_longer', 'too_short', 'multi_show_split']);
// Gap classes whose stored text is not the review (a wrong page, junk): "no longer than ours" proves nothing there.
const NO_GAIN_UNTRUSTED_CLASSES = new Set(['URL_WRONG_PAGE', 'GARBAGE_PAGE']);
const FOUND_NO_GAIN = 'found_no_gain'; // derived only (urlFindRowMethods), never written to the ledger
// Codes a free read of a paywall teaser also produces: on a paywalled / metered outlet they prove nothing about the
// article (thetimes.co.uk free read < our print-archive text = not_longer), so they stay waits for a login read.
const TEASER_CODES = new Set(['too_short', 'not_longer', 'not_materially_longer']);
const TEASER_ACCESS_MODELS = new Set(['paywalled', 'metered']);
let accessModels = null;
/** outlet-registry accessModel for an outlet id (cached), or null. */
function outletAccessModel(outletId) {
  if (!accessModels) {
    try {
      const r = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'data', 'outlet-registry.json'), 'utf8'));
      accessModels = new Map(Object.entries(r.outlets || r).map(([id, v]) => [id, (v && v.accessModel) || null]));
    } catch { accessModels = new Map(); }
  }
  return accessModels.get(outletId) || null;
}
/** Was this found link read and refused as "nothing better than ours" (not a wall, not a teaser)? Pure given the registry. */
function noGainRefusal(code, outletId, accessModel = outletAccessModel) {
  return NO_GAIN_CODES.has(code) && !teaserWait(outletId, code, accessModel);
}
/** Is this found link's refusal only a teaser read we cannot trust as "no better text"? Pure given the registry. */
function teaserWait(outletId, code, accessModel = outletAccessModel) {
  if (!TEASER_CODES.has(code)) return false;
  return require('./gap-login-url-first').teaserHandoffCode(outletId, code) || TEASER_ACCESS_MODELS.has(accessModel(outletId));
}
/** A method that ran to the end on a urlFindRowMethods() status (METHOD_DONE, or a found link with no gain). Pure. */
// BRO-8949: WAYBACK_CDX status when the only open Wayback work is a host that refuses prefix scans. Never an answer
// (methodAnswered false); gap-route-exhaustion counts each such night as a refusal toward 'unavailable' (>= 4 nights
// over >= 14 days, never answered), the same rule a long-failing index already has.
const PREFIX_REFUSED = 'prefix_refused';
// BRO-8741: WAYBACK_CDX status when the only Wayback work left is scans too heavy to answer (wayback-scan-infeasible).
// Not METHOD_DONE: only gap-route-exhaustion (archiveAnswered) counts it as searched, and only with the row's breakdown.
const SCAN_INFEASIBLE = require('./wayback-scan-infeasible').SCAN_INFEASIBLE;
function methodAnswered(st) { return METHOD_DONE.has(st) || st === FOUND_NO_GAIN; }

/**
 * A URL_FIND row's method statuses as evidence (BRO-8950). Pure. A 'found_unreadable' method becomes 'found_no_gain'
 * only when the writer recorded nothing left open for it (detail.methodsOpen[m] is []: every candidate read in full
 * or refused, every query answered; gap-strategies) AND each of its found links was refused as no gain
 * (noGainRefusal: no wall, no teaser on a paywalled / login-first outlet). Rows written before methodsOpen existed
 * never qualify (their found_unreadable hid leftovers and errors), nor rows of a gap class whose stored text is
 * not the review (NO_GAIN_UNTRUSTED_CLASSES).
 * @param {object} row ledger row
 * @returns {Record<string,string>}
 */
function urlFindRowMethods(row, { accessModel = outletAccessModel } = {}) {
  const d = (row && row.detail) || {};
  const m = d.methods || {};
  if (!Object.values(m).includes('found_unreadable')) return m;
  const openBy = d.methodsOpen || {};
  if (NO_GAIN_UNTRUSTED_CLASSES.has(row && row.gapClass)) return m;
  const outletId = String((row && row.reviewKey) || '').split('/').pop().split('--')[0] || null;
  const fu = (d.foundUnreadable || []).filter(Boolean);
  const out = { ...m };
  for (const [k, st] of Object.entries(m)) {
    if (st !== 'found_unreadable') continue;
    const mine = fu.filter((u) => !u.method || u.method === k);
    if (!Array.isArray(openBy[k]) || openBy[k].length) continue;
    if (mine.length && mine.every((u) => noGainRefusal(u.code, outletId, accessModel))) out[k] = FOUND_NO_GAIN;
  }
  return out;
}
// The evidence rules a URL_FIND row was written under. Rows from older rules
// (2026-11-10 ship-check: timeouts counted as refusals, Wayback stopped after
// the first query, Common Crawl searched one crawl) never count as done; the
// next night re-runs those methods. Bump when what "done" means changes.
const URL_FIND_POLICY = 2;
// URL_FIND rows that carry method results (evidence or a refusal of the found link).
const URL_FIND_EVIDENCE = new Set(['no_evidence', 'rejected']);

/**
 * Which url-finding methods have run to the end for a review, from its LIVE
 * ledger rows (union across nights). Pure.
 * @returns {{done: Map<string,{status:string,ts:string,runId:string}>, missing: string[], evidence: string[]}}
 */
// A later night that FOUND a link through a method undoes that method's
// earlier "nothing found" (ship-check P1: the old union let night one's
// no_candidates outlive night two's found_unreadable). Errors undo nothing.
const METHOD_FOUND = new Set(['found', 'found_unreadable', 'more_candidates']);

// BRO-7962: rows written before REFUSAL_POLICY 1 refused links that were only
// behind a paywall or bot check. Their refusals (the links and the method's
// 'candidates_refused' status) are not trusted: those methods run once more
// and re-judge their links. Narrower than a URL_FIND_POLICY bump, which would
// rerun every finished search (~1,800 reviews) to fix the 52 that refused links.
const REFUSAL_POLICY = 1;
function refusalTrusted(row) {
  return ((row && row.detail && row.detail.refusalPolicy) || 0) >= REFUSAL_POLICY;
}
// BRO-8721: SERP "nothing found" written before SERP_POLICY 1 came from a search
// that dropped Google's opaque result links and asked one strict query. Only the
// SERP method re-runs (capped per night by GAP_URL_FIND_SERP_MAX); the free
// methods' evidence stands.
const SERP_POLICY = 1;
function serpEvidenceTrusted(row) {
  return ((row && row.detail && row.detail.serpPolicy) || 0) >= SERP_POLICY;
}

/**
 * Links earlier URL_FIND tries found and refused on trusted evidence, from a
 * review's live rows. A link whose text was READ and refused counts only when
 * the gate said it is not this review (identity refusal); "too short" or "not
 * longer" says nothing about the link (BRO-7962 review). Pure.
 */
function refusedUrlsFromRows(rows) {
  const { URL_IDENTITY_REFUSALS } = require('./gap-strategies');
  return new Set((rows || []).filter((r) => r.strategy === 'URL_FIND')
    .flatMap((r) => [...(r.outcome === 'rejected' && r.url && URL_IDENTITY_REFUSALS.has(r.reason) ? [r.url] : []), ...(refusalTrusted(r) ? (r.detail.refusedCandidates || []) : [])]));
}

/**
 * The walled link (bot check / paywall) a failed URL_FIND should hand to the
 * outlet's logged-in browser tonight, or null. Pure.
 * @param {{ok:boolean, foundUnreadable?:Array<{url:string, code:string, method?:string}>}} got
 */
function walledHandoffLink(got, { browserGateOpen, browserEnabled, hasAdapter, outletId = null }) {
  if (!got || got.ok || !browserGateOpen || !browserEnabled || !hasAdapter) return null;
  const { WALLED_REASONS } = require('./gap-strategies');
  const found = (got.foundUnreadable || []).filter((u) => u && u.url);
  // BRO-8630: on a login-url-first outlet a found link whose free read was only the teaser
  // (too_short / not_longer) is read by the login too; a real wall still goes first.
  const { teaserHandoffCode } = require('./gap-login-url-first');
  return found.find((u) => WALLED_REASONS.has(u.code)) || found.find((u) => teaserHandoffCode(outletId, u.code)) || null;
}

/**
 * Fold a failed walled-link browser read into the URL_FIND result. When the
 * logged-in browser proves the link dead (404/410), it is refused on evidence
 * (refusedCandidates, so no method re-finds it) and is no longer unreadable;
 * the method that found only that link counts as candidates_refused. Any other
 * failure (lost login, wall) leaves the link waiting. Pure.
 */
/** outcome + reason of a failed URL_FIND from its method statuses. Pure (one definition, BRO-7962). */
function urlFindOutcome(status, foundUnreadable) {
  const complete = METHODS.every((m) => (METHOD_DONE.has(status[m]) || status[m] === SCAN_INFEASIBLE));
  return { outcome: Object.values(status).some((s) => METHOD_DONE.has(s)) ? 'no_evidence' : 'non_evidence', reason: complete ? 'url_not_found_all_methods' : ((foundUnreadable || []).length ? 'url_found_unreadable' : 'url_not_found') };
}

const BROWSER_DEAD_RE = /^url_(?:not_found|dead)/;
function applyWalledBrowserResult(got, walled, b) {
  const walledBrowser = { url: walled.url, outcome: b.outcome, reason: b.reason };
  if (!BROWSER_DEAD_RE.test(String(b.reason || ''))) return { ...got, walledBrowser };
  const foundUnreadable = (got.foundUnreadable || []).filter((u) => u.url !== walled.url);
  const methods = { ...(got.methods || {}) };
  // The method takes the status it had with its walled links set aside (more
  // candidates, a timed-out sibling, a query error all stay undone); with no
  // record of that, it stays found_unreadable (never guessed done).
  const m = walled.method;
  const after = m && got.methodsIfWalledRefused && got.methodsIfWalledRefused[m];
  if (after && methods[m] === 'found_unreadable' && !foundUnreadable.some((u) => u.method === m)) methods[m] = after;
  // BRO-8950: the dead link no longer keeps its method open (methodsOpen); its no-gain siblings may now answer.
  const methodsOpen = got.methodsOpen && m && got.methodsOpen[m] ? { ...got.methodsOpen, [m]: got.methodsOpen[m].filter((e) => e !== `walled ${walled.url}`) } : got.methodsOpen;
  return { ...got, ...urlFindOutcome(methods, foundUnreadable), walledBrowser, foundUnreadable, methods, ...(methodsOpen ? { methodsOpen } : {}), refusedCandidates: [...new Set([...(got.refusedCandidates || []), walled.url])] };
}

// A walled link seen this many URL_FIND nights without a login reading it waits
// for the outlet's browser instead of re-buying the same search and fetch weekly.
const WALLED_PARK_AFTER = 2;

/** How many URL_FIND rows found `url` walled and could not read it. Pure. */
function walledSightings(tries) {
  const { WALLED_REASONS } = require('./gap-strategies');
  const n = new Map();
  for (const t of tries || []) {
    if (t.strategy !== 'URL_FIND') continue;
    for (const u of (t.detail && t.detail.foundUnreadable) || []) if (u && WALLED_REASONS.has(u.code)) n.set(u.url, (n.get(u.url) || 0) + 1);
  }
  return n;
}

/** BRO-8741: WAYBACK_CDX scan_infeasible counts as searched only on the archiveAnswered rule (no error, nothing else left). Pure. */
function scanInfeasibleDone(m, status, row) {
  const d = (row && row.detail) || {};
  return m === 'WAYBACK_CDX' && status === SCAN_INFEASIBLE && !((d.methodErrors || {})[m]) && require('./wayback-scan-infeasible').onlyScanInfeasibleLeft(d.waybackQueue);
}
function urlFindProgress(tries, methods = METHODS) {
  const done = new Map();
  for (const t of tries || []) {
    if (t.strategy !== 'URL_FIND') continue;
    const ms = urlFindRowMethods(t); // BRO-8950: a found link with no better text is an answer
    for (const [m, status] of Object.entries(ms)) {
      if (METHOD_FOUND.has(status)) done.delete(m);
      else if ((methodAnswered(status) || scanInfeasibleDone(m, status, t)) && URL_FIND_EVIDENCE.has(t.outcome) && (t.detail && t.detail.policy) === URL_FIND_POLICY
        && (status !== 'candidates_refused' || refusalTrusted(t))
        && (m !== 'SERP' || serpEvidenceTrusted(t))) done.set(m, { status, ts: t.ts, runId: t.runId });
    }
  }
  const missing = methods.filter((m) => !done.has(m));
  const evidence = methods.filter((m) => done.has(m)).map((m) => `${m}: ${done.get(m).status} ${String(done.get(m).ts || '').slice(0, 10)} run ${done.get(m).runId || '?'}`);
  return { done, missing, evidence };
}

const URL_FIND_MAX_COMPLETE_PASSES = 6;

/**
 * Route exhausted (K clean passes), or the ceiling of COMPLETE passes (every method has a status, SERP
 * answered) since the last pass that found a link. Pure.
 */
function urlFindDone(tries) {
  if (require('./gap-route-exhaustion').routeExhaustion(tries, 'URL_FIND').exhausted) return true;
  const uf = (tries || []).filter((t) => t && t.strategy === 'URL_FIND');
  let complete = 0;
  for (const t of uf) {
    const m = urlFindRowMethods(t); // BRO-8950: found-but-no-better-text is a complete answer, not a find
    if (Object.values(m).some((st) => METHOD_FOUND.has(st))) { complete = 0; continue; } // a found link restarts the count
    if (!URL_FIND_EVIDENCE.has(t.outcome) || (t.detail && t.detail.policy) !== URL_FIND_POLICY) continue;
    // BRO-8827: a pass with Wayback prefix work still pending (queued, parked, host-refused) is not complete.
    if (methodAnswered(m.SERP) && METHODS.every((k) => k in m) && !Object.values(m).includes('pending_index') && !Object.values(m).includes(PREFIX_REFUSED)) complete++;
  }
  return complete >= URL_FIND_MAX_COMPLETE_PASSES;
}

/**
 * Driver eligibility for URL_FIND. Pure.
 *   every method done AND route exhausted (2 clean passes, or 6 evidence passes) -> url_find_exhausted (permanent)
 *   last attempt under cooldownH ago  -> url_find_cooldown (waiting)
 */
// A review whose last try found its link but could not read it (paywall, too
// short) waits a week, so the same few cannot take every nightly slot and
// re-buy Bright Data each night (ship-check P1).
const UNREADABLE_COOLDOWN_H = 7 * 24;

/**
 * Park URL_FIND for this review (BRO-7962 review) when a walled link was found
 * and left unread on WALLED_PARK_AFTER nights, every method still missing has
 * already found a walled link (re-running them only re-finds it), and either
 * the outlet has no login reader or that reader failed on the link that often.
 * Not permanent and not NOT_FINDABLE: a working login (or --outlets) reopens it.
 */
function hasAdapterWait(tries, { loginReader = false, missing = [] } = {}) {
  const { WALLED_REASONS } = require('./gap-strategies');
  const uf = (tries || []).filter((t) => t.strategy === 'URL_FIND');
  const foundWalled = new Set();
  for (const t of uf) {
    for (const u of (t.detail && t.detail.foundUnreadable) || []) if (u && WALLED_REASONS.has(u.code) && u.method) foundWalled.add(u.method);
  }
  if (!missing.every((m) => foundWalled.has(m))) return false;
  for (const [url, n] of walledSightings(tries)) {
    if (n < WALLED_PARK_AFTER) continue;
    if (!loginReader) return true;
    const browserFailed = uf.filter((t) => t.detail && t.detail.walledBrowser && t.detail.walledBrowser.url === url).length;
    if (browserFailed >= WALLED_PARK_AFTER) return true;
  }
  return false;
}

/**
 * BRO-8880: the latest URL_FIND pass left only Wayback prefix work open (WAYBACK_CDX pending_index, every other
 * method answered with nothing). Re-running it before the slow lane answers those queries re-buys SERP for the
 * same answer (12-07: 269 searches, 0 recovered, Wayback pending on 314/334 rows). Pure.
 */
function onlyWaybackLanePending(latest) {
  const m = (latest && latest.detail && latest.detail.methods) || {};
  const errs = (latest && latest.detail && latest.detail.methodErrors) || {};
  // BRO-8949: 'prefix_refused' is deliberately not held here: a refused host's queries are never queued (planReview),
  // so there is no lane work to wait for, and each pass is a refusal night the 'unavailable' rule needs.
  if (m.WAYBACK_CDX !== 'pending_index' || errs.WAYBACK_CDX) return false;
  return METHODS.every((k) => k === 'WAYBACK_CDX' || (METHOD_DONE.has(m[k]) && !errs[k]));
}

function urlFindEligibility(tries, { nowMs = Date.now(), cooldownH = 20, loginReader = false, gapClass = null, waybackLaneWaiting = false, unreadableCooldownH = null } = {}) {
  const prog = urlFindProgress(tries);
  // BRO-8739: every method answering once is not enough. gap-terminal writes a review off only
  // when the route is exhausted (gap-route-exhaustion: K=2 clean passes); stopping at one
  // complete pass left non-NO_URL rows "given up" yet never closable. Keep searching until K
  // clean passes, with a ceiling (URL_FIND_MAX_COMPLETE_PASSES evidence passes) so passes that
  // can never count as clean (untrusted refusals) do not repeat forever.
  // NO_URL keeps the one-complete-pass rule: gap-terminal closes those as NOT_FINDABLE on urlFindProgress alone.
  if (!prog.missing.length && (gapClass === 'NO_URL' || urlFindDone(tries))) return { ok: false, reason: 'url_find_exhausted' };
  // BRO-7962 review: found, behind a wall, unread twice -> wait for a login (not permanent, not "not findable").
  // A login reader keeps trying (URL_FIND hands it the link, weekly cooldown) until it too fails twice.
  if (hasAdapterWait(tries, { loginReader, missing: prog.missing })) return { ok: false, reason: 'url_find_walled_waiting_login' };
  const uf = (tries || []).filter((t) => t.strategy === 'URL_FIND' && Number.isFinite(Date.parse(t.ts || '')));
  if (uf.length) {
    const latest = uf.reduce((a, b) => (Date.parse(b.ts) >= Date.parse(a.ts) ? b : a));
    const unreadable = ((latest.detail && latest.detail.foundUnreadable) || []).length > 0;
    // BRO-9487: a settled closed show waits 5 days (unreadableCooldownH from gap-settled-retry-gap), not 7.
    const unreadableH = Number(unreadableCooldownH) > 0 ? Number(unreadableCooldownH) : UNREADABLE_COOLDOWN_H;
    const h = unreadable && cooldownH > 0 ? Math.max(cooldownH, unreadableH) : cooldownH; // 0 = manual override, no wait
    if (nowMs - Date.parse(latest.ts) < h * 3600000) return { ok: false, reason: unreadable ? 'url_find_unreadable_cooldown' : 'url_find_cooldown' };
  }
  // BRO-8880: wait for the Wayback prefix lane (caller: the queue still holds a query this review waits on); eligible again once it answers.
  // BRO-9097: not when that pass already counts as a clean pass (a queued Wayback query is an answer): the next pass is
  // progress toward K, and holding it would deadlock K=2 behind the ~13-day lane.
  if (waybackLaneWaiting && uf.length) {
    const latest = uf.reduce((a, b) => (Date.parse(b.ts) >= Date.parse(a.ts) ? b : a));
    if (onlyWaybackLanePending(latest) && !require('./gap-route-exhaustion').cleanAttempt(latest).clean) return { ok: false, reason: 'url_find_waiting_wayback_lane' };
  }
  return { ok: true, reason: `url_find_missing:${prog.missing.join('+')}` };
}

/**
 * Corpus index: per outlet, the urls we already hold and (url, show title)
 * pairs, to learn where the outlet keeps reviews. Reads every review file once.
 */
function buildCorpusIndex(dir, showTitleOf) {
  const fs = require('fs');
  const path = require('path');
  const idx = new Map();
  for (const showId of fs.readdirSync(dir)) {
    if (showId.startsWith('.') || showId.startsWith('_')) continue;
    let files; try { files = fs.readdirSync(path.join(dir, showId)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue;
      let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, showId, f), 'utf8')); } catch { continue; }
      if (!d || !d.url || !d.outletId || d.wrongShow || d.wrongProduction) continue;
      if (!idx.has(d.outletId)) idx.set(d.outletId, { urls: [], samples: [] });
      const e = idx.get(d.outletId);
      e.urls.push(d.url);
      e.samples.push({ url: d.url, title: showTitleOf(showId) || '' });
    }
  }
  return idx;
}

/** Hosts an outlet publishes on: corpus-learned + registry domain + aliases. */
function outletHosts(outletId, profile, registry) {
  const hosts = new Set(profile.hosts);
  const r = registry && registry[outletId];
  if (r && r.domain) hosts.add(String(r.domain).replace(/^www\./, ''));
  for (const a of (r && r.domainAliases) || []) hosts.add(String(a).replace(/^www\./, ''));
  try { const d = require('./url-discovery').OUTLET_DOMAINS[outletId]; if (d) hosts.add(d); } catch { /* none */ }
  return [...hosts];
}

/**
 * Fetch a found url's text: free fetchPage tiers, then the earliest Wayback
 * captures, then (only when allowed) Bright Data. Returns the longest text.
 * @returns {Promise<{ok:boolean, rawText?:string, html?:string, via?:string, url:string, tried:string[], paid:number}>}
 */
/**
 * Every fetch route answered with evidence about the PAGE: gone (404/410), no
 * archive capture, or fetched but nothing extractable. A timeout, 403, 402 or
 * fetch_error is a blocked route, not an answer (ship-check P1: those are
 * classed no_evidence by the fetch policy but say nothing about the link). Pure.
 */
// BRO-7962: a bot check or a declared paywall (gap-strategies WALLED_REASONS) is
// a page we may not read, not an answer about the link: the correct Times link
// for a review was refused this way and skipped by every later night.
const FETCH_EVIDENCE_RE = /^[a-z]+:(?:rejected\/(?!bot_challenge$|paywalled$|login_required$)|no_evidence\/(?:url_dead|url_not_found|archive_empty))/;
const WALLED_FETCH_RE = /^[a-z]+:rejected\/(bot_challenge|paywalled|login_required)$/;
/** The methodErrors text for a candidate whose fetch left no evidence (timeout, cap, blocked route). Pure. */
function candidateFetchOpenReason(method, tried) {
  const last = (tried || []).filter((t) => !/:ok /.test(String(t))).slice(-2).join('; ');
  return `${method} candidate fetch open: ${last || 'no route answered'}`.slice(0, 160);
}

function fetchRefusedOnEvidence(tried) {
  return (tried || []).length > 0 && tried.every((t) => FETCH_EVIDENCE_RE.test(t));
}

/** The first walled answer ('bot_challenge' | 'paywalled') among the routes tried, else null. Pure. */
function walledFetchReason(tried) {
  for (const t of tried || []) { const m = WALLED_FETCH_RE.exec(t); if (m) return m[1]; }
  return null;
}

/** A method that had nothing to search with (no host, no date, no crawl for the years). Pure. */
function methodNotApplicable(method, r, ctx) {
  const t = (r.tried || []).join(' | ');
  if (method === 'OUTLET_SITEMAP') return /no sitemap adapter/.test(t);
  if (method === 'SLUG_GUESS') return !(ctx.templates || []).length;
  if (method === 'WAYBACK_CDX' || method === 'COMMON_CRAWL') return /no outlet host known|no date to anchor the search|no crawl covers|no title token to search|nothing narrow enough to ask/.test(t);
  return false;
}

const { urlFindMethodErrorRates } = require('./url-find-method-health');

const DEAD_FREE_RE = /^free:no_evidence\/url_dead/;

/**
 * @param {string} url
 * @param {{allowBd?:boolean, minChars?:number, onPaid?:Function, subscriberOutlet?:boolean}} [opts]
 *   subscriberOutlet: the outlet has a logged-in browser adapter (adapterFor).
 */
// Below this many chars a free read still goes to Bright Data when paid fetching is allowed (BRO-8690: also the paid step's teaser re-read).
const CANDIDATE_MIN_CHARS = 1500;
/**
 * Is the body fetchCandidateText returned Bright Data's own read (`via` 'brightdata': its read was strictly longer than
 * the free and Wayback bodies, so it is the body the gate judged)? Pure.
 * BRO-8950 (2026-12-16 measure): a short read is a 'retry' wait only while a paid read is still owed. Once the body
 * judged IS Bright Data's read and it is still short, the page is short: 95 historic reviews re-found the same short
 * page weekly, each seeded paid re-read wrote 'retry' again, and the method never finished. A failed, walled or skipped
 * paid fetch, or one no longer than the free body (Codex ship-check: provenance from `via`, never from the tried
 * trail's lengths), leaves a free body: still a wait. Callers also exclude 'too_short' (an absolutely short body is
 * more likely a JS shell or consent stub). One such read is one clean pass; route exhaustion needs K separate passes.
 */
function judgedPaidRead(got) {
  return !!got && got.ok === true && got.via === 'brightdata';
}
async function fetchCandidateText(url, { allowBd = false, minChars = CANDIDATE_MIN_CHARS, onPaid = null, subscriberOutlet = false } = {}, deps = null) {
  url = require('./wp-attachment-url').wpAttachmentParentUrl(url); // BRO-9521: photo-wrapper page -> the review post
  const S = require('./gap-strategies');
  const d = deps || S.defaultDeps();
  const tried = [];
  let best = null;
  let paid = 0;
  const take = (r, label) => {
    tried.push(`${label}:${r.ok ? `ok ${r.rawText.length}` : `${r.outcome}/${r.reason}`}`);
    if (r.ok && (!best || r.rawText.length > best.rawText.length)) best = r;
  };
  take(await S.refetchFree({ url }, d), 'free');
  if (!best || best.rawText.length < minChars) take(await S.archive({ url }, d), 'wayback');
  // A free fetch that got a hard 404 and no capture: the link is dead, do not pay for it.
  const dead = !best && DEAD_FREE_RE.test(tried[0] || '') && /^wayback:no_evidence\//.test(tried[1] || '');
  // BRO-8099 (BRO-7997 class), decided: walled detection goes through the free
  // tier first. Bright Data cannot log in (0/19 on subscriber outlets), so once
  // the free tier has shown the wall (paywall or bot check) on an outlet with a
  // logged-in browser adapter, paying only buys the same wall: the link is
  // already handed to that browser (walledFetchReason). Bright Data stays when
  // the free tier proved nothing (timeout, 403, fetch error): its walled answer
  // is what routes the link to the browser instead of leaving the method open.
  const walledFree = subscriberOutlet && !best && walledFetchReason(tried);
  if (walledFree && allowBd) tried.push(`brightdata:skipped/subscriber_walled_free_${walledFree}`);
  // BRO-8690: allowBd may be a function that reserves a paid slot; it is asked
  // only here, at the moment of paying, so a slot is never held through the
  // free tiers while concurrent reviews are refused one.
  if (allowBd && !dead && !walledFree && (!best || best.rawText.length < minChars) && (typeof allowBd !== 'function' || allowBd())) {
    paid++;
    if (onPaid) onPaid();
    try {
      const res = await d.fetchPage(url, { tiers: ['brightdata'] });
      take(S.fromHtml(res && res.content, url, 'brightdata', d), 'brightdata');
    } catch (e) {
      const w = S.walledFetchError(e);
      if (w) take(w, 'brightdata'); else tried.push(`brightdata:error ${String(e.message).slice(0, 60)}`);
    }
  }
  return best ? { ...best, url, tried, paid } : { ok: false, url, tried, paid };
}

/**
 * One attempts-ledger row for a read-only probe of one review (BRO-7171
 * 2026-11-10: a 30-file probe left no ledger trace). Strategy URL_FIND_PROBE
 * and outcome non_evidence, so it never cools down URL_FIND or counts as
 * write-off evidence; detail.methods carries each method's status. Pure.
 */
function probeMethodStatus(mr) {
  if (!mr) return 'not_run';
  if (mr.verified) return 'verified';
  if (mr.blocked) return mr.blocked;
  if (mr.error) return 'error';
  if (mr.found > 0) return 'candidates_refused';
  if ((mr.tried || []).some((t) => /^no (sitemap|fill-in)|not applicable/i.test(String(t)))) return 'not_applicable';
  return 'no_candidates';
}

function probeLedgerRow(rec, { runId = null, ts = null } = {}) {
  const methods = {};
  let verifiedUrl = null;
  let foundAny = false;
  for (const [m, mr] of Object.entries(rec.methods || {})) {
    methods[m] = probeMethodStatus(mr);
    if (mr && mr.verified && !verifiedUrl) verifiedUrl = mr.verified;
    if (mr && mr.found > 0) foundAny = true;
  }
  return {
    ...(ts ? { ts } : {}),
    reviewKey: rec.reviewKey,
    gapClass: 'NO_URL',
    strategy: 'URL_FIND_PROBE',
    outcome: 'non_evidence',
    reason: verifiedUrl ? 'probe:verified' : foundAny ? 'probe:candidates_refused' : 'probe:none',
    url: verifiedUrl,
    runId,
    detail: { methods, foundBy: verifiedUrl ? Object.keys(methods).find((m) => methods[m] === 'verified') : null, readOnly: true },
  };
}

/**
 * URL_FIND order: recent shows first, then the highest-tier outlet (tier 1
 * best; unknown last), then the newest show, then a stable key. Pure.
 */
const { isMajorFulltextOutlet, isRecentProductionShow } = require('./outlet-fulltext');
const { bandOf } = require('./gap-plan-order');
// A gap the full-text floor counts: a major outlet on a 2025/26 production (BRO-7702).
const isFloorGap = (c) => isMajorFulltextOutlet(c.outletId) && isRecentProductionShow(String(c.showId || String(c.reviewKey || '').split('/')[0]));
function urlFindPriority(tierOf) {
  const t = (c) => { const n = Number(tierOf(c.outletId)); return Number.isFinite(n) && n > 0 ? n : 9; };
  const d = (c) => { const x = Date.parse(c.showDate || ''); return Number.isFinite(x) ? x : 0; };
  return (a, b) => {
    // BRO-7942: the shared band order (floor+recent, other recent, floor+historic, rest).
    const ba = bandOf(a); const bb = bandOf(b);
    if (ba !== bb) return ba - bb;
    const ma = isFloorGap(a); const mb = isFloorGap(b);
    if (ma !== mb) return ma ? -1 : 1;
    // BRO-7922: never-tried (0) before tried, least recently tried first. Without
    // this the same top-N by tier/date were retried every night after the
    // cooldown (each ending no_evidence) and 35 floor gaps behind them were
    // never attempted for 28+ days.
    const la = Number(a.urlFindLastTryMs) || 0; const lb = Number(b.urlFindLastTryMs) || 0;
    if (la !== lb) return la - lb;
    if (t(a) !== t(b)) return t(a) - t(b);
    if (d(a) !== d(b)) return d(b) - d(a);
    return String(a.reviewKey).localeCompare(String(b.reviewKey));
  };
}

/**
 * Which URL_FIND candidates run tonight, and how (BRO-7171 item c). The top
 * `paidSlots` by urlFindPriority take the places URL_FIND already held in the
 * run order (so they stay interleaved with the cheap re-fetches) and may use
 * every method; paid SERP and Bright Data stay inside their own per-run caps.
 * The next `freeSlots` run the free methods only (urlFindFreeOnly) and go to
 * the END of the run, after everything else. The rest wait. Pure: returns a
 * new array (with .skippedUrlFind), never mutates the input.
 */
function planUrlFindWork(work, { paidSlots, freeSlots = 0, tierOf, freeInPlace = false, freshFirst = false, noSlot = null }) {
  // BRO-8277: the driver's --fresh-first order also decides who gets a URL_FIND slot.
  const PO = require('./gap-plan-order');
  // No intake lane here (Codex ship-check): it would let ~12 new arrivals a day take every paid slot from retries.
  const prio = freshFirst ? PO.freshFirst(urlFindPriority(tierOf)) : urlFindPriority(tierOf);
  const uf = work.filter((c) => c.strategy === 'URL_FIND').sort(prio);
  const paid = uf.slice(0, Math.max(0, paidSlots));
  const free = uf.slice(paid.length, paid.length + Math.max(0, freeSlots));
  const out = [];
  if (freeInPlace) {
    // BRO-7942: free-only slots keep their own place in the run order (the end of the
    // night was never reached, so floor gaps in free slots starved); the URL_FIND time
    // slice, not the position, bounds what they cost.
    const paidSet = new Set(paid); const freeSet = new Set(free);
    for (const c of work) {
      if (c.strategy !== 'URL_FIND') out.push(c);
      else if (paidSet.has(c)) out.push({ ...c, urlFindFreeOnly: false });
      else if (freeSet.has(c)) out.push({ ...c, urlFindFreeOnly: true });
      else if (noSlot) { const f = noSlot(c); if (f) out.push(f); } // BRO-8630: keep its other route tonight
    }
    out.skippedUrlFind = uf.length - paid.length - free.length;
    return out;
  }
  let k = 0;
  const slotted = new Set([...paid, ...free]);
  for (const c of work) {
    if (c.strategy !== 'URL_FIND') { out.push(c); continue; }
    if (k < paid.length) out.push({ ...paid[k++], urlFindFreeOnly: false });
    if (noSlot && !slotted.has(c)) { const f = noSlot(c); if (f) out.push(f); } // BRO-8630
  }
  for (const c of free) out.push({ ...c, urlFindFreeOnly: true });
  out.skippedUrlFind = uf.length - paid.length - free.length;
  return out;
}

/**
 * A URL_FIND the driver reaches by falling back from another strategy (a
 * failed BROWSER_SESSION's reselect) was never planned, so it never took a
 * paid slot. It takes one while any are left, else it runs free-only. Pure.
 * BRO-9198: null when the run has no URL_FIND at all (both caps 0, a catch-up round): do not search.
 * @returns {{freeOnly:boolean, paidUsed:number}|null}
 */
function fallbackUrlFindSlot({ plannedStrategy, freeOnly, paidUsed, paidMax, freeMax = Infinity }) {
  if (paidMax <= 0 && freeMax <= 0) return null;
  if (freeOnly === true) return { freeOnly: true, paidUsed };
  if (plannedStrategy === 'URL_FIND') return { freeOnly: false, paidUsed }; // counted when planned
  if (paidUsed >= paidMax) return { freeOnly: true, paidUsed };
  return { freeOnly: false, paidUsed: paidUsed + 1 };
}


// ---- BRO-8529: paid-SERP yield and the budget it earns ------------------------
/**
 * Measured yield of the paid SERP step over a window (BRO-8529), on the corrected
 * denominator (BRO-8631): rows written while the free index was down
 * (index_down_this_run), paid-skipped rows and SERP outages are left out; the old
 * raw numbers ride along as rawRan/rawAccepted/rawYield. One definition:
 * scripts/lib/url-find-yield-report.js. Pure.
 * @param {Array} rows ledger rows
 * @param {{nowMs?:number, days?:number}} [o]
 * @returns {{ran:number, accepted:number, yield:number|null, foundUnreadable:number, days:number, rawRan:number, rawAccepted:number, rawYield:number|null, excludedIndexDown:number, skippedPaid:number, serpOutage:number}}
 */
function urlFindSerpYield(rows, o = {}) {
  return require('./url-find-yield-report').serpYieldCorrected(rows, o);
}

const URL_FIND_BASE_BUDGET = Object.freeze({ slots: 12, serpInvocations: 15, serpQueries: 60 });
/**
 * Budget the measured yield earns (BRO-8529). Spend more only when the backlog is large AND the
 * paid step has proven itself on a real sample: >= 40 SERP runs, yield >= 10% -> 2x, never more.
 * Below that: the base budget. Pure; the nightly applies it only with GAP_URL_FIND_ADAPTIVE=1.
 * @param {{backlog:number|null, serpYield:{ran:number, yield:number|null}}} a
 * @returns {{multiplier:number, why:string, slots:number, serpInvocations:number, serpQueries:number}}
 */
function recommendUrlFindBudget({ backlog, serpYield, minSample = 40, floor = 0.10, minBacklog = 500 }) {
  const base = URL_FIND_BASE_BUDGET;
  const y = serpYield || { ran: 0, yield: null };
  let multiplier = 1; let why;
  if (!(backlog >= minBacklog)) why = `backlog ${backlog == null ? 'unknown' : backlog} < ${minBacklog}`;
  else if (y.ran < minSample) why = `sample ${y.ran} < ${minSample} SERP runs`;
  else if (!(y.yield >= floor)) why = `yield ${(100 * y.yield).toFixed(1)}% < ${100 * floor}% floor`;
  else { multiplier = 2; why = `yield ${(100 * y.yield).toFixed(1)}% >= ${100 * floor}% on ${y.ran} runs, backlog ${backlog}`; }
  return { multiplier, why, slots: base.slots * multiplier, serpInvocations: base.serpInvocations * multiplier, serpQueries: base.serpQueries * multiplier };
}

module.exports = { PREFIX_REFUSED, SCAN_INFEASIBLE, onlyWaybackLanePending,
  stripDefaultPort, urlFindSerpYield, recommendUrlFindBudget, URL_FIND_BASE_BUDGET,
  urlFindPriority, serpQueryVariants,
  planUrlFindWork,
  fallbackUrlFindSlot,
  probeLedgerRow,
  CANDIDATE_MIN_CHARS, judgedPaidRead, buildCorpusIndex, outletHosts, fetchCandidateText, fetchRefusedOnEvidence, candidateFetchOpenReason, walledFetchReason, refusedUrlsFromRows, walledHandoffLink, applyWalledBrowserResult, urlFindOutcome, walledSightings, WALLED_PARK_AFTER, REFUSAL_POLICY, methodNotApplicable, urlFindProgress, urlFindEligibility, urlFindDone, URL_FIND_MAX_COMPLETE_PASSES, METHOD_DONE, NO_GAIN_CODES, FOUND_NO_GAIN, TEASER_CODES, teaserWait, noGainRefusal, NO_GAIN_UNTRUSTED_CLASSES, urlFindRowMethods, methodAnswered, URL_FIND_POLICY, SERP_POLICY, serpEvidenceTrusted, refusalTrusted, fetchIndexWithRetry, indexDownLabel, INDEX_SKIP_LABEL, INDEX_BREAKER_WINDOW, INDEX_BREAKER_MIN_RATIO, urlFindMethodErrorRates, resetIndexBreaker, INDEX_BREAKER_LIMIT, INDEX_BREAKER_COOLDOWN_MS, HEAVY_FAILURE_WEIGHT, windowDatePrefixes, INDEX_TRIES, HEAVY_TRIES,
  resetFailureClassCache, resetCcRoute, ccViaFiles, METHODS, URL_FIND_RUN_ORDER, METHOD_BUDGET_MS, methodBudgetMs, indexBreakerOpen, reserveIndexSlot, resetIndexPacing, INDEX_MIN_GAP_MS, indexGapMs, SITEMAP_ADAPTERS, titleTokens, pathWords, slugTitleScore, dateWindow, learnOutletProfile, extractOutboundLinks,
  rankCandidates, cdxFilterToken, waybackQueries, learnTitleStartDirs, titleStartQueries, yearWindow, parseCdxCandidates, learnSlugTemplates, slugify, sitemapDays,
  parseSitemapLocs, aggregatorFilesFor, runMethod, defaultDeps, commonCrawlQueries, parseCcCandidates, setCcCollections,
};
