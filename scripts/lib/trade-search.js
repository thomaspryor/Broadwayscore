// BRO-5284: free, unmetered trade-press discovery for commercial research.
//
// Five routes, none through a paid fetch vendor (four need no key):
//   Deadline + Variety   WordPress wp-json post search (full article HTML)
//   Broadway Journal     Substack archive search, then /api/v1/posts/<slug>
//   Broadway News        Ghost content API (key via BROADWAY_NEWS_GHOST_KEY, skipped without it)
//   NYT ArtsBeat         archive.nytimes.com tag pages (nytimes.com is blocked)
//
// searchTrade(title) returns [{ source, url, date, sentence }]: sentences that sit
// near the show title and say something about money (recoup, loss, investors...).
// discoverFreeFirst() runs this before any paid search and only calls the paid
// function for shows the free routes left unanswered.
//
// Plain https GETs on purpose: these are public JSON APIs, not scraping targets.
const { classifyFailedText } = require('./recoupment-ground-truth');
const { foldDiacritics } = require('./title-match');
const { createRunBreaker } = require('./trade-search-breaker');

const UA = 'Mozilla/5.0 (compatible; BroadwayScorecardBot/1.0; +https://broadwayscorecard.com)';
const GHOST_HOST = 'https://broadway-news.ghost.io';
// Broadway News needs a Ghost Content API key. It is NOT embedded here: set
// BROADWAY_NEWS_GHOST_KEY (the owner provisions it). Without it the route is
// skipped, never guessed.
const ghostKey = () => process.env.BROADWAY_NEWS_GHOST_KEY || '';

// Strong money terms only: bare "lost" or "returned" match film plots and reviews.
const MONEY = /\b(recoup\w*|(?:net |total |financial )?loss(?:es)? (?:of|to|for)|investors?|capitali[sz](?:ed|ation)|break[- ]even|weekly (?:running )?(?:costs?|nut)|operating expenses|bankroll\w*|(?:lost|losing) (?:its|the|most|all|nearly|about|an estimated|\$)|\$\d[\d.,]*\s?(?:million|m)\b.{0,60}\b(?:cost|budget|capital|loss|raised|invest\w*))/i;
const MAX_PER_SOURCE = 5;
const MAX_SENTENCES_PER_ARTICLE = 4;

const decode = (s) => String(s)
  .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;|&#8220;|&#8221;/g, '"')
  .replace(/&#8217;|&#039;|&rsquo;/g, "'").replace(/&#8211;|&#8212;/g, '-').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const stripHtml = (h) => decode(String(h || '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const slugify = (t) => foldDiacritics(String(t)).toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function defaultGet(url, { json = true, timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: json ? 'application/json' : 'text/html' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return json ? res.json() : res.text();
}

/**
 * Sentences within `window` sentences of a mention of the title that match the
 * money keywords. A sentence that states the loss itself ranks first.
 */
function extractSentences(text, title, { window = 1, max = MAX_SENTENCES_PER_ARTICLE } = {}) {
  // A sentence qualifies when it names the title and states money itself, or when
  // it states money and the sentence just before it names the title.
  const parts = foldDiacritics(String(text)).split(/(?<=[a-z0-9)%"'][.!?]["']?)\s+(?=[A-Z"'$])/);
  const titleRe = new RegExp(`(?<![A-Za-z0-9])${escapeRe(foldDiacritics(title)).replace(/\s+/g, '\\s+')}(?![A-Za-z0-9])`);
  const hit = new Set();
  parts.forEach((p, i) => {
    if (!MONEY.test(p)) return;
    if (titleRe.test(p) || (window > 0 && i > 0 && titleRe.test(parts[i - 1]))) hit.add(i);
  });
  const out = [...hit].sort((a, b) => a - b).map((i) => parts[i].trim()).filter((s) => s.length >= 25 && s.length <= 600);
  out.sort((a, b) => (classifyFailedText(b) === 'reported') - (classifyFailedText(a) === 'reported'));
  return out.slice(0, max);
}

const wpRoute = (name, host) => async (title, get) => {
  const q = encodeURIComponent(`"${title}"`);
  const posts = await get(`${host}/wp-json/wp/v2/posts?search=${q}&per_page=20&_fields=link,date,content`);
  return (Array.isArray(posts) ? posts : []).map((p) => ({ source: name, url: p.link, date: p.date, text: stripHtml(p.content && p.content.rendered) }));
};

async function broadwayJournal(title, get) {
  const list = await get(`https://www.broadwayjournal.com/api/v1/archive?sort=new&search=${encodeURIComponent(title)}&limit=25`);
  const posts = (list && list.posts) || [];
  const out = [];
  for (const p of posts.slice(0, MAX_PER_SOURCE)) {
    try {
      const full = await get(`https://www.broadwayjournal.com/api/v1/posts/${p.slug}`);
      out.push({ source: 'Broadway Journal', url: p.canonical_url || `https://www.broadwayjournal.com/p/${p.slug}`, date: p.post_date, text: stripHtml(full.body_html) });
    } catch { /* one dead post must not hide the rest */ }
  }
  return out;
}

async function broadwayNews(title, get) {
  const key = ghostKey();
  if (!key) return [];
  const filter = encodeURIComponent(`title:~'${title.replace(/'/g, "\\'")}'`);
  const res = await get(`${GHOST_HOST}/ghost/api/content/posts/?key=${encodeURIComponent(key)}&limit=${MAX_PER_SOURCE}&fields=url,title,published_at,plaintext&filter=${filter}`);
  return ((res && res.posts) || []).map((p) => ({ source: 'Broadway News', url: p.url, date: p.published_at, text: String(p.plaintext || '').replace(/\s+/g, ' ').trim() }));
}

async function nytArtsBeat(title, get) {
  const base = 'https://archive.nytimes.com/artsbeat.blogs.nytimes.com';
  const html = await get(`${base}/tag/${slugify(title)}/`, { json: false });
  const links = [...new Set([...String(html).matchAll(/href="(https:\/\/archive\.nytimes\.com\/artsbeat\.blogs\.nytimes\.com\/\d{4}\/\d{2}\/\d{2}\/[^"#]+)/g)].map((m) => m[1]))];
  const out = [];
  for (const url of links.slice(0, MAX_PER_SOURCE)) {
    try {
      const page = await get(url, { json: false });
      out.push({ source: 'NYT ArtsBeat', url, date: null, text: stripHtml(page) }); // date comes from page markup, never the URL (CLAUDE.md s3)
    } catch { /* skip */ }
  }
  return out;
}

const ROUTES = [
  { name: 'Deadline', run: wpRoute('Deadline', 'https://deadline.com') },
  { name: 'Variety', run: wpRoute('Variety', 'https://variety.com') },
  { name: 'Broadway Journal', run: broadwayJournal },
  { name: 'Broadway News', run: broadwayNews },
  { name: 'NYT ArtsBeat', run: nytArtsBeat },
];

/**
 * Query every free route for one show. A route that errors is reported in
 * `errors` and never hides the others.
 * @returns {Promise<{ hits: {source,url,date,sentence}[], errors: {source,error}[] }>}
 */
async function searchTrade(title, { get = defaultGet, routes = ROUTES, breaker = null } = {}) {
  const hits = [];
  const errors = [];
  const results = await Promise.all(routes.map(async (r) => {
    // BRO-9021: skip routes the run breaker opened (2 straight 429s) or that already missed this title.
    if (breaker && breaker.isOpen(r.name)) { errors.push({ source: r.name, error: 'skipped: circuit open after repeated HTTP 429' }); return null; }
    if (breaker && breaker.cachedMiss(r.name, title)) return null;
    let articles = null; let err = null;
    const wrapped = breaker ? breaker.wrapGet(r.name, get) : { get, seen: { n429: 0, errors: 0 } };
    try { articles = await r.run(title, wrapped.get); } catch (e) { err = e; errors.push({ source: r.name, error: e.message }); }
    if (breaker) breaker.settle(r.name, title, err, articles, wrapped.seen);
    return err ? null : { r, articles };
  }));
  const seen = new Set();
  for (const res of results) {
    if (!res) continue;
    for (const a of res.articles) {
      for (const sentence of extractSentences(a.text, title)) {
        const key = `${a.url}|${sentence}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ source: a.source, url: a.url, date: a.date || null, sentence });
      }
    }
  }
  return { hits, errors };
}

/**
 * Free first: for each show, run the free routes; call `paidSearch(show)` only
 * when they found nothing. Returns per-show results plus the paid-call count.
 */
async function discoverFreeFirst(shows, { paidSearch = null, search = searchTrade, breaker = createRunBreaker(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), delayMs = 300 } = {}) {
  const results = [];
  let paidCalls = 0;
  for (const show of shows) {
    const title = show.title || show.name;
    let free = { hits: [], errors: [] };
    try { free = await search(title, { breaker }); } catch (e) { free.errors.push({ source: 'all', error: e.message }); }
    let paid = [];
    if (free.hits.length === 0 && paidSearch) {
      paidCalls++;
      try { paid = (await paidSearch(show)) || []; } catch { /* paid tier failing must not stop discovery */ }
    }
    results.push({ show, free: free.hits, paid, errors: free.errors });
    if (delayMs) await sleep(delayMs);
  }
  return { results, paidCalls, freeAnswered: results.filter((r) => r.free.length > 0).length };
}

module.exports = { searchTrade, createRunBreaker, discoverFreeFirst, extractSentences, stripHtml, slugify, ROUTES };
