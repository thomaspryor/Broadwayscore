/**
 * The Stage roundups: browser-free discovery + fetch (BRO-6101).
 *
 * scrape-thestage-roundups.js used to open a Browserbase session, load the
 * saved cookies and walk the "Load more" listing. That failed twice over: the
 * account-wide Browserbase cap refused the one session it needs (recovery
 * reserve held, 200/185), and the cookie check navigated with
 * waitUntil:'networkidle' and timed out. Its last success was 2026-06-09.
 *
 * Neither is needed. The roundups are server-rendered, the saved login works
 * over plain HTTPS (check-cookie-health.yml proves it daily via the same
 * fetchWithCookiesPlain), and every roundup URL is in the public sitemap, so
 * the 20-newest listing page no longer caps discovery. Pure parsing lives
 * here so it is unit-tested on real sitemap and archived HTML.
 */

const { COOKIE_PROBES, describeAccountPage } = require('./cookie-probes.js');

const SITE = 'https://www.thestage.co.uk';
const SITEMAP_INDEX = `${SITE}/SiteMap_TheStage_index.xml`;
const LISTING_URL = `${SITE}/review-round-ups/review-round-ups`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// Logged-out registration gate (same marker as scripts/lib/cookie-probes.js).
const GATE_RE = /utm_source=Reggate|create a free account|Subscribe to continue/i;
const CHALLENGE_RE = /captcha-delivery\.com|<title>\s*(?:Verifying Device|Just a moment\.\.\.)\s*<\/title>|Access is temporarily restricted/i;

// Newer pages carry a venue suffix after the marker (...-review-round-up-old-vic-london).
const ROUNDUP_PATH_RE = /^\/review-round-ups\/([a-z0-9-]+)-review-round-up(?:-[a-z0-9-]+)?\/?$/i;

function locs(xml) {
  return [...String(xml || '').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
}

/** Absolute roundup URLs found in a sitemap or listing body, in first-seen order, de-duplicated. */
function parseRoundupUrls(body) {
  const out = [];
  const seen = new Set();
  const candidates = [
    ...locs(body),
    ...[...String(body || '').matchAll(/href="([^"]*-review-round-up(?:-[a-z0-9-]+)?\/?)"/g)].map((m) => m[1]),
  ];
  for (const raw of candidates) {
    let u;
    try { u = new URL(raw, SITE); } catch { continue; }
    if (u.hostname.replace(/^www\./, '') !== 'thestage.co.uk') continue;
    if (!ROUNDUP_PATH_RE.test(u.pathname)) continue;
    const href = `${SITE}${u.pathname.replace(/\/$/, '')}`;
    if (!seen.has(href)) { seen.add(href); out.push(href); }
  }
  return out;
}

/** Child sitemaps worth reading: the article ones (roundups live in Articles1). */
function parseArticleSitemaps(indexXml) {
  return locs(indexXml).filter((u) => /SiteMap_TheStage_Articles\d*_v\d+\.xml$/i.test(u));
}

/**
 * Classify a fetched roundup page.
 * 'ok'        rows extracted
 * 'gated'     the registration gate is served: the saved login is dead
 * 'challenge' bot interstitial: says nothing about the login
 * 'empty'     a real page with no extractable rows (template drift)
 */
function classifyRoundupPage(html, rowCount) {
  if (rowCount > 0) return 'ok';
  const h = String(html || '');
  if (CHALLENGE_RE.test(h)) return 'challenge';
  if (GATE_RE.test(h)) return 'gated';
  return 'empty';
}

const LOGIN_EXPIRED_MESSAGE =
  'THE STAGE LOGIN EXPIRED: The Stage served its registration gate with the saved cookies. '
  + 'Only the Mac can renew it (scripts/renew-cookies.js --outlet=thestage, launchd job com.broadwayscore.cookie-renew; '
  + 'manual: --manual). CI never logs in. Stopping without spending any Browserbase session.';

async function fetchPublic(url, { timeoutMs = 30000, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-GB,en;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/** Every roundup URL The Stage publishes: public sitemaps first, the 20-newest listing as a cross-check. */
async function discoverRoundupUrlsPlain({ fetchImpl = fetch, log = console.log } = {}, budget = null) {
  const urls = [];
  const seen = new Set();
  const add = (list) => { for (const u of list) if (!seen.has(u)) { seen.add(u); urls.push(u); } };

  try {
    const idx = await fetchPublic(SITEMAP_INDEX, { fetchImpl });
    for (const sm of parseArticleSitemaps(idx)) {
      if (budget && budget.exceeded()) break;
      try { add(parseRoundupUrls(await fetchPublic(sm, { fetchImpl }))); }
      catch (err) { log(`  sitemap ${sm} failed: ${err.message}`); }
    }
  } catch (err) {
    log(`  sitemap index failed: ${err.message}`);
  }
  const fromSitemap = urls.length;
  try { add(parseRoundupUrls(await fetchPublic(LISTING_URL, { fetchImpl }))); }
  catch (err) { log(`  listing page failed: ${err.message}`); }
  log(`  Discovered ${urls.length} roundup URLs (${fromSitemap} from sitemaps, ${urls.length - fromSitemap} extra from the listing)`);
  return urls;
}

const TITLE_RE = /<title[^>]*>([^<]*)<\/title>/i;
const ROUNDUP_NAME_RE = /round[\s\u2010-\u2015-]*up/i;
/** One attribute of the first <tag> that also carries `marker`, whatever the attribute order or quotes. */
function tagAttr(html, tag, marker, attr) {
  const t = (html.match(new RegExp(`<${tag}\\b[^>]*>`, 'gi')) || []).find((x) => marker.test(x));
  const m = t && t.match(new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? (m[1] ?? m[2]) : '';
}

/**
 * On 2026-12-24 every page fetched with the saved login had the READER's name in
 * <title>, so the title guard skipped all 58 while the job stayed green (BRO-9840).
 * Two cases, told apart by the page itself:
 *   og:title still names the round-up -> only <title> is wrong; put the real one back,
 *     because the title guard and later reads of the archive both use it.
 *   no round-up title anywhere -> an account page, or one the title guard would drop unseen:
 *     a failed fetch, so a run that mostly gets these fails (zeroDataFailure).
 * The gate and challenge pages pass through: the caller reports those. The served title is
 * never in the message: it can be a person's name and the log is public.
 */
function roundupPageOrThrow(html, { viaLogin = false, finalUrl = '' } = {}) {
  const title = (html.match(TITLE_RE) || [])[1] || '';
  if (ROUNDUP_NAME_RE.test(title)) return html;
  const og = tagAttr(html, 'meta', /property\s*=\s*["']og:title["']/i, 'content');
  if (ROUNDUP_NAME_RE.test(og) && TITLE_RE.test(html)) return html.replace(TITLE_RE, () => `<title>${og}</title>`);
  const rows = require('./thestage-extract').extractReviews(html, '').length;
  const kind = classifyRoundupPage(html, rows);
  if (kind === 'gated' || kind === 'challenge') return html;
  if (viaLogin && rows === 0 && COOKIE_PROBES.thestage.accountMarker.test(html)) {
    // One such page can be a removed round-up sent to the home page; the scraper stops at three in a row.
    throw Object.assign(new Error(`THE STAGE LOGIN IS SENT TO AN ACCOUNT PAGE instead of the round-ups: ${describeAccountPage(html, finalUrl)}`), { accountPage: true });
  }
  const canonical = tagAttr(html, 'link', /rel\s*=\s*["']canonical["']/i, 'href').split(/[?#]/)[0] || 'none';
  throw new Error(`the page served is not titled as a round-up (${html.length} bytes, ${rows} rows, canonical ${canonical}, og:title ${og ? 'present' : 'missing'})`);
}

/**
 * One roundup page: saved cookies over plain HTTPS, then the shared paid chain.
 * The Stage answers GitHub's servers with HTTP 429 from the first request, and
 * with no second way in every page failed on every weekly run (BRO-9840).
 *
 * A gate or challenge served to the paid route says nothing about the saved
 * login (the provider may not have passed our cookies on), so it is a failed
 * fetch and never "login expired". Only the plain route can report that.
 */
async function fetchRoundupHtml(url, { plain, paid }) {
  const res = await plain(url);
  if (res && typeof res.content === 'string') return roundupPageOrThrow(res.content, { viaLogin: true, finalUrl: res.finalUrl });
  const alt = await paid(url);
  const html = alt && alt.format === 'html' && typeof alt.content === 'string' ? alt.content : null;
  if (!html) throw new Error('plain fetch failed; the paid route returned no html');
  const kind = classifyRoundupPage(html, require('./thestage-extract').extractReviews(html, '').length);
  if (kind === 'gated' || kind === 'challenge') {
    throw Object.assign(new Error(`plain fetch failed; the paid route was served a ${kind} page`), { paidGated: true });
  }
  return roundupPageOrThrow(html);
}

module.exports = {
  fetchRoundupHtml,
  roundupPageOrThrow,
  SITE,
  SITEMAP_INDEX,
  LISTING_URL,
  GATE_RE,
  parseRoundupUrls,
  parseArticleSitemaps,
  classifyRoundupPage,
  discoverRoundupUrlsPlain,
  fetchPublic,
  LOGIN_EXPIRED_MESSAGE,
};
