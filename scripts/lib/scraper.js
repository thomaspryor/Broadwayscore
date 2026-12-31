#!/usr/bin/env node
/**
 * Universal Web Scraper with Fallback
 *
 * Tries multiple scraping services with smart ordering:
 * - Public sites (IBDB, Broadway.com): Playwright first (free), then BD/SB
 * - BroadwayWorld: Playwright first (complex JS rendering)
 * - DTLI homepage and show pages: direct fetch (free), then the provider chain on failure
 * - All other sites: Scrapingdog → Bright Data → ScrapingBee → Playwright
 *
 * Usage:
 *   const { fetchPage } = require('./lib/scraper');
 *   const content = await fetchPage('https://example.com');
 *
 * Environment variables:
 *   BRIGHTDATA_TOKEN - Bright Data API token (primary)
 *   BRIGHTDATA_ZONE - Bright Data zone name (default: web_unlocker2)
 *   SCRAPINGBEE_API_KEY - ScrapingBee API key (fallback)
 */

const { isTransientScrapingdogError, parseScrapingdogHttpError } = require('./sd-transient-error');

const https = require('https');
const { scrapingBeeKey } = require('./sb-switch'); // BRO-8330: global ScrapingBee off switch
require('./cloud-proxy'); // BRO-6258: route ScrapingBee through the cloud egress proxy
require('./ipv4-connections'); // BRO-6872: no 250 ms happy-eyeballs cut-off (runners cannot reach IPv6)
const path = require('path');
const fs = require('fs');
// playwright is lazy-loaded inside fetchWithPlaywright() so that merely
// requiring this module never needs the package. Several lightweight scraper
// workflows (update-lbo/seatplan/ltd) run without `npm ci` and only ever use
// the Bright Data / ScrapingBee HTTP paths — a top-level require('playwright')
// crashed them with MODULE_NOT_FOUND the moment they imported scraper.js,
// even though they never reach the browser fallback. See feedback memory.
let chromium = null;
const {
  loadCookiesForDomain,
  buildCookieHeaderForUrl,
  hasCookiesForUrl,
} = require('./cookie-loader');
const { fetchWithCookiesPlain } = require('./fetch-plain');
const { isStageAccountPage } = require('./archive-first');
const { isBrowserOnlyUrl } = require('./wsj-route');
const { readEnvKeys } = require('./load-env');
const { recordBdCall, recordSbCall, recordSdCall } = require('./bd-telemetry');
const { sdBilledCredits, RUN_MEMO_SKIP } = require('./provider-telemetry');
const { shouldSkipScrapingdogAtRuntime, isSdQuotaHttpStatus } = require('./scrapingdog-ack');
const { consultBrightData, getBrightDataRunStats } = require('./brightdata-caps');
const { consultScrapingdog, getScrapingdogCapStats, pressNightCapStatus } = require('./scrapingdog-caps');
const { consultScrapingbee } = require('./scrapingbee-caps');
const { sbHostCooldown } = require('./scrapingbee-host-cooldown');
const { creditsFor } = require('./provider-credits');
const { usdFor } = require('./provider-pricing');
const { fallbackFromLabel } = require('./fallback-attribution');
const { createRunMemo } = require('./scraper-run-memo');
const { skipSbAggregator } = require('./sb-market-gate');

// BRO-4296: paid tiers that keep failing on a host in THIS process are skipped
// for the rest of it (see scraper-run-memo.js for the counting rule).
// Kill switch: SCRAPER_RUN_MEMO_DISABLED=true.
const RUN_MEMO_DISABLED = process.env.SCRAPER_RUN_MEMO_DISABLED === 'true';
let _runMemo = createRunMemo();
const _RUN_MEMO_RECORDERS = { scrapingdog: recordSdCall, brightdata: recordBdCall, scrapingbee: recordSbCall };

// --- Domain-tier-skip: skip providers known to fail for specific domains ---
// Sourced from collect-review-texts.js empirical data (30K+ collection results).
const { getSkippedTiers } = require('./domain-tier-skip');
const { sbUsageFields } = require('./provider-billing'); // BRO-3010: SB /usage field names live in one place
let _domainTierSkip = null;
// BRO-7816: the tier ids domain-tier-skip.json may name, so a typo in ignoreDomainSkips throws instead of doing nothing.
const DOMAIN_SKIP_TIER_IDS = new Set(['cookies-plain', 'direct-cookies', 'amp-variant', 'archive-cdx', 'archive-first', 'browserbase', 'playwright', 'scrapingdog', 'brightdata', 'scrapingbee']);

/**
 * PURE. The learned domain skips minus the tiers a caller opts back into (BRO-7816). domain-tier-skip.json is
 * learned from article-page fetches; a different resource on the same host (washingtonpost.com's sitemap XML,
 * which Bright Data reads while its articles fail) can opt back in. Only the static config is overridden: the
 * caller applies the run memo after this, so a tier that fails in this run still latches off.
 */
function effectiveDomainSkips(skips, ignore) {
  const out = new Set(skips);
  for (const t of ignore || []) {
    if (!DOMAIN_SKIP_TIER_IDS.has(t)) throw new Error(`ignoreDomainSkips: unknown tier id "${t}"`);
    out.delete(t);
  }
  return out;
}

function _getDomainSkips(url, kind) {
  if (!_domainTierSkip) {
    try {
      const skipPath = path.join(__dirname, '..', 'config', 'domain-tier-skip.json');
      _domainTierSkip = JSON.parse(fs.readFileSync(skipPath, 'utf8'));
    } catch { _domainTierSkip = {}; }
  }
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    return getSkippedTiers(_domainTierSkip, hostname, kind);
  } catch { return new Set(); }
}

// --- Domain alias groups ---
// Sites that legitimately redirect between each other
// (e.g., Penske Media properties, NY Mag network). Both directions are checked.
const DOMAIN_ALIAS_GROUPS = [
  ['vulture.com', 'nymag.com', 'thecut.com', 'grubstreet.com'], // NY Mag network
  ['variety.com', 'deadline.com', 'indiewire.com', 'rollingstone.com', 'hollywoodlife.com'], // Penske Media
  ['ew.com', 'people.com'], // Dotdash Meredith
  ['usatoday.com', 'northjersey.com', 'azcentral.com', 'jsonline.com'], // Gannett/USA Today Network
  ['newyorktheatreguide.com', 'broadwayworld.com'], // NYTG merged into BWW
  // Newsquest London titles share one article store: a London Now review's
  // canonical is the same article id on News Shopper (BRO-6742, Martin Guerre).
  ['london-now.co.uk', 'newsshopper.co.uk'],
];

const DOMAIN_ALIASES = new Map();
for (const group of DOMAIN_ALIAS_GROUPS) {
  for (const domain of group) {
    if (!DOMAIN_ALIASES.has(domain)) DOMAIN_ALIASES.set(domain, new Set());
    for (const alias of group) {
      if (alias !== domain) DOMAIN_ALIASES.get(domain).add(alias);
    }
  }
}
// Publisher host moves (independent.co.uk -> the-independent.com, thetimes.co.uk
// -> thetimes.com). The new-host pages still declare the old host as canonical,
// so without these pairs verifyFetchedUrl rejected every Independent fetch as
// url_mismatch and the lane scored the 0-char aggregator excerpt (BRO-6872).
// One list: review-normalization's URL_HOST_ALIASES, which dedupe already uses.
for (const [a, b] of require('./review-normalization').URL_HOST_ALIASES) {
  for (const [x, y] of [[a, b], [b, a]]) {
    if (!DOMAIN_ALIASES.has(x)) DOMAIN_ALIASES.set(x, new Set());
    DOMAIN_ALIASES.get(x).add(y);
  }
}

// --- Public sites that should try free Playwright before paid APIs ---
// Only includes domains that actually flow through scraper.js's fetchPage().
// BWW already has separate Playwright-first handling (line ~203).
const PLAYWRIGHT_FIRST_DOMAINS = new Set([
  // ibdb.com REMOVED 2026-08-05 — IBDB is now behind Cloudflare (task #712).
  // Playwright can't solve the challenge and _checkAndReturn had no challenge
  // detection on the Playwright path, so a 4.3KB "Attention Required!" page
  // was accepted as Success and wiped all 29 open-show casts twice (Jul 29 +
  // Aug 5 cron). BD web_unlocker2 fetches IBDB fine — let it go straight there.
  'broadway.com',       // Schedule/runtime pages — public, needs JS for some content
  'broadway.org',       // Playbill/closing dates — public HTML
  'playbill.com',       // Production pages — public static HTML. Its ad/analytics
                         // XHRs never let networkidle settle (BRO-2023, when the
                         // Playwright tier still waited for it and timed out at
                         // 30s); fast domcontentloaded skips even the bounded
                         // settle that replaced that wait (BRO-2729).
  'web.playbill.com',   // Same site, alternate hostname seen in cached URLs
                         // (data/playbill-urls.json) — same fix applies.
  'whatsonstage.com',   // Star ratings rendered via client-side JS (yellow.png/star-grey.png)
  'dailymail.co.uk',    // Star ratings rendered via client-side JS (rating-star CSS classes)
  // talkinbroadway.com removed — behind Cloudflare managed challenge since ~2026-04;
  // Playwright (headless, even with stealth) cannot solve it. BrightData goes first.
  'stagebuddy.com',     // WordPress blog — free Playwright works reliably
  'londontheatre.co.uk', // React SPA (Material-UI) — BD returns empty, Playwright renders JS
  'bachtrack.com',      // review body (.pcm-walled-full) renders only in a real browser; BD/SB (even render_js) get a shell with meta description only. Verified Playwright renders full body 2026-07-13 (Met opera backfill). From GitHub (403) Scrapingdog renders it with a wait: scrapingdog-render-plan.js
  'sfchronicle.com',    // F5 "Client Challenge" wall answers SD/BD/SB with a 3KB JS page (BRO-9103); Playwright renders the full review (verified 2026-12-13)
  'todaytix.com',       // Public server-rendered show pages (run time, metadata) — no anti-bot; keeps bulk runtime audits off BD/SB credits
]);

// --- Domains where ScrapingBee MUST use render_js=true (JS-rendered content) ---
// Most review pages are static HTML and work fine with render_js=false (1 credit vs 5).
// Only add domains here where render_js=false returns broken/empty content.
// NOTE: whatsonstage.com and dailymail.co.uk are already in PLAYWRIGHT_FIRST_DOMAINS,
// so SB never reaches them — no need to list here.
const JS_REQUIRED_DOMAINS = new Set([
  'show-score.com',     // React SPA — requires JS rendering
  'theatermania.com',   // Dynamic content loading
  'timeout.com',        // Star ratings rendered via client-side SVG (_ratingStars_ CSS classes)
]);

/**
 * Detect a Cloudflare (or similar) challenge/interstitial page that a scraper
 * tier accepted as a normal 200 response. Shared by every tier's success check
 * — Scrapingdog/Bright Data had this already; Playwright didn't (task #712:
 * a valid-but-content-free "Attention Required!" IBDB page was returned as
 * Success and wiped 29 shows' cast data twice).
 */
function _isChallengeOrGarbage(content) {
  // BRO-7158: Scrapingdog served web.archive.org id_ snapshots as raw zstd/gzip bytes decoded as
  // text ("(\uFFFD/\uFFFD" zstd frame, "\x1f\uFFFD" gzip member). Unrecoverable, and no extractor
  // can read it, so the chain must fall through to the next provider instead of stopping.
  if (typeof content === 'string' && /^(?:\(\uFFFD\/\uFFFD|\x1f\uFFFD)/.test(content)) return true;
  // BRO-7612: Bright Data's unlocker answers an unsolved bot wall (1883magazine.com,
  // Cloudflare) with a 200 whose whole body is a tiny JSON error object,
  // {"error":"challenge_required",...}. Not HTML, so no check below sees it; the chain
  // stopped on "Success (Bright Data)" before ScrapingBee, which reads the page.
  if (isProviderChallengeJson(content)) return true;
  // BRO-5725: the full Cloudflare managed-challenge page is ~29KB (inline JS), so
  // the <10KB gate below let it through as "Success (Playwright)". Its <title> is
  // always exactly "Just a moment..." and no real article is titled that, so this
  // check is size-independent.
  if (content && /<title[^>]*>\s*(?:Just a moment(?:\.\.\.|…)|Attention Required!)/i.test(content)) return true;
  // Both Cloudflare managed-challenge script markers together never appear in a real article (same rule as bww-roundup-validator.js).
  if (content && content.includes('cf_chl_opt') && content.includes('challenge-platform')) return true;
  // BRO-7090: a host bot-verification page ("One moment, please..." / "Please wait while
  // your request is being verified", wsidchk script, reloads after 5s). theatreweekly.com
  // served Scrapingdog a 12.7KB copy, over the <10KB gate below, so the chain stopped and
  // the review was saved with no text. Title plus one page marker, so size-independent.
  if (content && /<title[^>]*>\s*One moment, please(?:\.\.\.|…)?\s*<\/title>/i.test(content)
    && (content.includes('wsidchk') || /request is being verified/i.test(content))) return true;
  // BRO-9103: an F5 "Client Challenge" bot wall (sfchronicle.com, 2026-12). Scrapingdog,
  // Bright Data and ScrapingBee all answered with this 3KB page as a 200 "Success", so
  // ingest saved 0 chars ("pattern may be missing") on 8 SF Chronicle reviews. Title plus
  // its /_fs-ch- asset path, so size-independent; Playwright renders the real article.
  if (content && /<title[^>]*>\s*Client Challenge\s*<\/title>/i.test(content) && content.includes('/_fs-ch-')) return true;
  // BRO-5874: a rendered HTML shell with almost no text (bachtrack.com served CI runners a
  // 175-char page that Playwright reported as Success, so the chain stopped before BD/SB).
  if (isNearEmptyHtmlShell(content)) return true;
  return (!!content && content.length < 10000 && (
    content.includes('Just a moment...') ||
    content.includes('cf_chl_opt') ||
    content.includes('challenge-platform') ||
    content.includes('Enable JavaScript and cookies to continue') ||
    content.includes('Attention Required!') ||
    // Anubis proof-of-work bot wall — a 200 whose body is only the interstitial.
    content.includes('Protected by Anubis') ||
    content.includes('anubis_challenge') ||
    // thetimes.com device-verification interstitial (toadmash/Monocle) served as a
    // 200 by Scrapingdog; without this the chain stops on a 1.4KB page (BRO-4450).
    content.includes('<title>Verifying Device</title>') ||
    content.includes('p.toadmash.net')
  )) || isRobotBlockPage(content) || isTollbitGate(content);
}

/**
 * BRO-7612: a scraping provider's "bot wall not solved" answer sent as a JSON error object
 * instead of the page, e.g. Bright Data's {"error":"challenge_required","message":"Bot
 * challenge required. ..."}. Also matched when a browser tier wraps it in <pre>. Exact error
 * codes only (plus the "bot challenge" message), so an API's own unrelated error string
 * ("not_found", "unblocked", "ip_blocked") is never mistaken for one.
 */
const PROVIDER_CHALLENGE_ERRORS = /^(?:challenge_required|captcha_required|bot_challenge)$/i;
function isProviderChallengeJson(content) {
  if (typeof content !== 'string' || content.length >= 4000) return false;
  let body = content.replace(/^﻿/, '').trim();
  const pre = body.startsWith('<') && body.match(/^(?:<[^>]*>\s*)*<pre[^>]*>([\s\S]*?)<\/pre>/i);
  if (pre) body = pre[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
  if (!body.startsWith('{')) return false;
  let j;
  try { j = JSON.parse(body); } catch { return false; }
  if (!j || typeof j !== 'object') return false;
  const err = typeof j.error === 'string' ? j.error : (j.error && typeof j.error.code === 'string' ? j.error.code : '');
  if (PROVIDER_CHALLENGE_ERRORS.test(err.trim())) return true;
  return !!err && typeof j.message === 'string' && /\bbot challenge\b/i.test(j.message);
}

/**
 * An HTML document under 5KB whose visible text (scripts, styles and tags stripped) is under
 * ~100 chars. No real article, listing or cast page is that empty; a bot wall or a failed
 * render is. Non-HTML content (JSON, markdown) is never judged by this.
 */
function isNearEmptyHtmlShell(content) {
  if (!content || typeof content !== 'string' || content.length >= 5000) return false;
  if (!/<(?:!doctype\s+html|html|body)\b/i.test(content)) return false;
  // Redirect wrappers (Google News) and Chrome's <pre> view of JSON/text carry their payload outside visible text.
  if (/http-equiv\s*=\s*["']?refresh|location\.(?:replace|href)|<pre\b|rel=["']canonical/i.test(content)) return false;
  const text = content
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length < 100;
}

/**
 * TollBit paywall-for-bots (BRO-5222). THR, Variety and Deadline answer an
 * AI-crawler user agent with a 307 to tollbit.<domain>, which returns a 402
 * JSON body: [{"message":"You are not authorized to access this content
 * without a valid TollBit Token...","url":"https://tollbit.dev"}]. A tier
 * that follows the redirect gets a short 200-looking body with no article;
 * it must count as blocked so the chain moves on.
 */
function isTollbitGate(content) {
  return !!content && content.length < 5000 &&
    (content.includes('valid TollBit Token') ||
      (content.includes('tollbit.dev') && /not authorized to access this content/i.test(content)));
}

// isRobotBlockPage (WAF / Akamai "Access Denied", BRO-5133, BRO-716) lives in cookie-probes.js
// so the bot-check detector there (isBotChallenge) and this chain share one definition (BRO-7962).
const { isRobotBlockPage } = require('./cookie-probes');
const { sdRenderPlan } = require('./scrapingdog-render-plan');

function _isJsRequiredDomain(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    return JS_REQUIRED_DOMAINS.has(hostname);
  } catch { return false; }
}

/**
 * Check if a URL's domain is in the Playwright-first set.
 */
function _isPlaywrightFirstDomain(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    return PLAYWRIGHT_FIRST_DOMAINS.has(hostname);
  } catch { return false; }
}

// Upper bound on the post-DOMContentLoaded networkidle settle (BRO-2729).
// Pages that go idle return as soon as they do; pages that never do proceed
// after this. 15s keeps goto (30s) + settle well inside
// PLAYWRIGHT_TIER_DEADLINE_MS.
const PLAYWRIGHT_SETTLE_MS = 15000;

/** How fetchWithPlaywright navigates (BRO-2729): always DOMContentLoaded,
 * then a bounded networkidle settle unless the caller asked for speed or
 * waits on its own selector. */
function playwrightNavigationPlan(options = {}) {
  const settle = !options.playwrightWaitForSelector && !options.fast;
  return { waitUntil: 'domcontentloaded', settleMs: settle ? PLAYWRIGHT_SETTLE_MS : 0 };
}

/** The bounded networkidle settle after a DOMContentLoaded goto (BRO-2729).
 * A settle TimeoutError means "read what rendered"; any other error (target
 * closed, crash) is rethrown so fetchPage falls through to the next tier. */
async function settleAfterNavigation(page, nav, url) {
  if (!(nav.settleMs > 0)) return;
  try {
    await page.waitForLoadState('networkidle', { timeout: nav.settleMs });
  } catch (e) {
    if (e?.name !== 'TimeoutError') throw e;
    console.log(`  ⏱️  Playwright: network still busy after ${nav.settleMs / 1000}s at ${url} — reading the DOMContentLoaded page`);
  }
}

// --- Domains whose pages never reach networkidle (BRO-2763) ---
// Ad/analytics-heavy WordPress sites that never go network-idle. Before
// BRO-2729 the default networkidle goto timed out at 30s on every call; now
// listing them only skips the 15s bounded settle, which they always use up.
const NEVER_IDLE_DOMAINS = new Set([
  'westendtheatre.com',
  'britishtheatreguide.info',
]);

function _isNeverIdleDomain(url) {
  try {
    return NEVER_IDLE_DOMAINS.has(new URL(url).hostname.replace(/^www\./, ''));
  } catch { return false; }
}

// --- Listing/index pages whose canonical legitimately differs (BRO-2763) ---
// A requested section index can canonicalise to a sibling path on the SAME
// host (whatsonstage /reviews/ -> /news/, westendtheatre /category/reviews/ ->
// /category/news/reviews/, britishtheatreguide /reviews/index -> /reviews?q=index).
// Every provider returned the real page and verifyFetchedUrl rejected all of
// them, burning an SD + BD + SB credit per call (BRO-2763). EXACT paths only:
// britishtheatreguide.info publishes articles at /reviews/<slug>, so any prefix
// or depth rule would switch the wrong-page guard off for real review URLs.
const SAME_HOST_INDEX_REDIRECTS = {
  'whatsonstage.com': ['/reviews'],
  'westendtheatre.com': ['/category/reviews'],
  'britishtheatreguide.info': ['/reviews', '/reviews/index'],
};

function _isSameHostIndexRedirect(expectedUrl) {
  try {
    const u = new URL(expectedUrl);
    const paths = SAME_HOST_INDEX_REDIRECTS[u.hostname.replace(/^www\./, '')];
    return !!paths && paths.includes(u.pathname.replace(/\/$/, ''));
  } catch { return false; }
}

/**
 * Check if an actual domain matches the expected domain, accounting for
 * subdomains (amp.nytimes.com vs nytimes.com) and known alias groups
 * (vulture.com → nymag.com). Domains should be pre-stripped of www. prefix.
 */
function domainMatchesExpected(expectedDomain, actualDomain) {
  if (actualDomain === expectedDomain) return true;
  // Subdomain match (e.g., amp.nytimes.com vs nytimes.com)
  if (actualDomain.endsWith('.' + expectedDomain) || expectedDomain.endsWith('.' + actualDomain)) return true;
  // Known alias from DOMAIN_ALIAS_GROUPS (e.g., vulture.com → nymag.com)
  const aliases = DOMAIN_ALIASES.get(expectedDomain);
  if (aliases && aliases.has(actualDomain)) return true;
  // Registry domain aliases (e.g., oneminutecritic.com ↔ 1minutecritic.com).
  // Subdomain-aware on the alias itself: an outlet's real content can live on
  // a subdomain of a registered alias (Daily Mail's e-edition publishes at
  // newspaper.dailymail.com, a subdomain of the registered alias
  // dailymail.com, not dailymail.com itself) — a bare Set.has() only matched
  // the literal alias string, so those hosts were silently dropped by every
  // caller of this gate (SERP host validation, URL-mismatch verification).
  // Found via issue #908; validate-review-submission.js's parallel
  // findMatchingOutletByDomain() already does this suffix check.
  if (_registryDomainAliases) {
    const regAliases = _registryDomainAliases[expectedDomain];
    if (regAliases && [...regAliases].some(a => actualDomain === a || actualDomain.endsWith('.' + a))) {
      return true;
    }
    const regAliases2 = _registryDomainAliases[actualDomain];
    if (regAliases2 && [...regAliases2].some(a => expectedDomain === a || expectedDomain.endsWith('.' + a))) {
      return true;
    }
  }
  return false;
}

// Registry domain aliases injected by url-discovery.js at load time
let _registryDomainAliases = null;
function setRegistryDomainAliases(aliases) {
  _registryDomainAliases = aliases;
}

// .env top-up, scoped to exactly these 3 keys — NOT the mutating loadEnv(),
// which would publish all ~75 .env keys process-wide. scraper.js is required
// by ~90 scripts including ones claude-cli.js spawns as untrusted "implementer"
// subprocesses with a 7-key stripped env specifically so Notion/Resend/Vercel
// secrets never reach them (Codex P0 on commit fc4999cfc71, 2026-08-01) — a
// mutating loadEnv() here would silently reopen that containment gap one hop
// removed. SCRAPINGDOG_API_KEY is deliberately excluded: it lives only in GH
// Actions secrets, never in local .env (see USE_SCRAPINGDOG comment below).
const _envTopUp = readEnvKeys(['BRIGHTDATA_TOKEN', 'BRIGHTDATA_ZONE', 'SCRAPINGBEE_API_KEY']);
const BRIGHTDATA_TOKEN = process.env.BRIGHTDATA_TOKEN || _envTopUp.BRIGHTDATA_TOKEN;
const BRIGHTDATA_ZONE = process.env.BRIGHTDATA_ZONE || _envTopUp.BRIGHTDATA_ZONE || 'web_unlocker2';
/**
 * BRO-9244: true when a transparent_status_code ScrapingBee response is the TARGET's own non-200 (SB stamps
 * spb-initial-status-code on every relayed answer and leaves it off its own errors). Pure.
 */
function isTransparentTargetStatus(options, statusCode, headers) {
  if (!options || !options.transparentStatus || statusCode === 200) return false;
  // Presence, not equality: the header is the target's INITIAL status, and transparent mode returns the status after
  // redirects, so a redirect ending in a 403 would carry 301/302 here (ship-check, Codex).
  const h = headers && headers['spb-initial-status-code'];
  return h != null && String(h).trim() !== '';
}
const SCRAPINGBEE_KEY = scrapingBeeKey(process.env, _envTopUp.SCRAPINGBEE_API_KEY); // BRO-8330: '' when SCRAPINGBEE_DISABLED=1, also blocks the .env top-up

// Scrapingdog — cheap tier inserted AHEAD of Bright Data. BD Web Unlocker is
// ~$1.50/1k req; Scrapingdog plain HTML is ~$0.09/1k (1 credit), dynamic
// ~$0.45/1k (5cr). Bake-off (2026-06-21) confirmed content-identical results
// on the dominant BD hosts (DTLI/Playbill/BWW) + working Google SERP; task
// #213 (2026-07) hardened SD's own failure handling so BD no longer silently
// absorbs its overflow at 3x cost. 71+ workflows already opt in explicitly —
// default ON now that it's proven; set SCRAPER_USE_SCRAPINGDOG=0 to opt out
// (e.g. a workflow that intentionally wants BD/SB only). No effect without
// SCRAPINGDOG_API_KEY set (only in GH secrets, not local .env). Bright Data
// stays in the chain as the fallback for the hard sites Scrapingdog can't
// unblock.
const SCRAPINGDOG_API_KEY = process.env.SCRAPINGDOG_API_KEY;
const USE_SCRAPINGDOG = process.env.SCRAPER_USE_SCRAPINGDOG !== '0';

// --- SB credit pre-check ---
let _sbCreditCheckDone = false;
let _sbCreditsLow = false;

// --- SB page-fetch reactive circuit breaker ---
// checkScrapingBeeCredits() (below) is a proactive precheck, but nothing calls
// it automatically — it must be invoked explicitly by a script's setup code,
// and most callers don't. fetchWithScrapingBee() had no fallback for that: with
// the account genuinely over its monthly cap (2026-07-20 incident, #224), every
// single call did a full HTTP round-trip before dying on a 401, for the entire
// duration of every run, across every script, all day. url-discovery.js's SERP
// path already self-heals this way (_scrapingBeeSerpExhausted, set on first
// 401/403/429) — this mirrors that same pattern for the page-fetch path so ONE
// failed call disables SB for the rest of the process instead of all of them.
let _scrapingBeePageExhausted = false;

/**
 * Check ScrapingBee remaining credits. Call once per process.
 * Returns true if credits are available, false if low/exhausted/missing key.
 * Sets _sbCreditsLow flag which fetchPage() and SERP functions check.
 */
async function checkScrapingBeeCredits() {
  if (_sbCreditCheckDone) return !_sbCreditsLow;
  _sbCreditCheckDone = true;

  if (!SCRAPINGBEE_KEY) return false;

  return new Promise((resolve) => {
    const req = https.get(
      `https://app.scrapingbee.com/api/v1/usage?api_key=${SCRAPINGBEE_KEY}`,
      { timeout: 5000 },
      (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('error', () => resolve(true)); // BRO-7758: dropped mid-body, 'end' never comes
        res.on('end', () => {
          try {
            const sbFields = sbUsageFields(JSON.parse(body));
            const used = sbFields.used || 0;
            const max = sbFields.max || 1;
            const remaining = max - used;
            const pctRemaining = (remaining / max) * 100;

            if (remaining <= 0 || pctRemaining < 5) {
              console.warn(`⚠️  ScrapingBee credits low: ${remaining} remaining (${pctRemaining.toFixed(1)}%) — skipping SB`);
              _sbCreditsLow = true;
              resolve(false);
            } else {
              console.log(`[SB Credits] ${remaining} remaining (${pctRemaining.toFixed(1)}%)`);
              resolve(true);
            }
          } catch {
            resolve(true); // Can't parse, assume OK
          }
        });
      }
    );
    req.on('error', () => resolve(true)); // Network error, assume OK
    req.on('timeout', () => { req.destroy(); resolve(true); });
  });
}

// --- SD quota pre-check (actual-exhaustion circuit breaker) ---
// History: task #213 A3 originally tripped this on a PACE PROJECTION
// (daysUntilExhaustion < daysToRenewal), reasoning SD "bills PAYG" and should
// be paced. Both halves were wrong (2026-07-26 BD recharge incident): the
// account is a prepaid monthly plan whose credits expire at renewal, and the
// projection tripped while 87% of the pool was unspent — rerouting every
// request to Bright Data at ~$1.50/1k while paid-for SD credits
// (~$0.09-0.45/1k) sat idle. The skip decision now lives in
// scrapingdog-ack.js's shouldSkipScrapingdogAtRuntime (§15 extraction) and
// trips ONLY on actual exhaustion, where skipping saves a doomed round-trip
// per call. Pace projections stay health-check-only (they alert, never route).
let _sdQuotaCheckPromise = null;
let _sdQuotaExceeded = false;

function _checkScrapingdogQuotaOnce() {
  if (_sdQuotaCheckPromise) return _sdQuotaCheckPromise;
  _sdQuotaCheckPromise = (async () => {
    if (!SCRAPINGDOG_API_KEY) return;
    try {
      const body = await new Promise((resolve, reject) => {
        const req = https.get(
          `https://api.scrapingdog.com/account?api_key=${SCRAPINGDOG_API_KEY}`,
          { timeout: 8000 },
          (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
            res.on('end', () => resolve(data));
          }
        );
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
      });
      const acct = JSON.parse(body);
      // BRO-4215: timestamped balance reading in every CI log (mirrors "[SB Credits]").
      // Sampling these across job logs vs ledger rows per interval is how an
      // attribution gap gets traced to the workflow causing it.
      if (Number.isFinite(acct.requestUsed)) console.log(`[SD Credits] ${acct.requestUsed} used of ${acct.requestLimit}`);
      const { skip, logLine } = shouldSkipScrapingdogAtRuntime(acct);
      if (logLine) console.warn(`  ⚠️  ${logLine}`);
      if (skip) {
        _sdQuotaExceeded = true;
        recordSdCall({ host: 'account', fn: 'quota-check', success: false, status: 'quota', credits: 0 });
      }
    } catch {
      // Pre-check failure must never block scraping — fall through to normal SD flow.
    }
  })();
  return _sdQuotaCheckPromise;
}

let playwright = null; // Lazy load only if needed

// --- Per-run SB credit budget ---
// Default 250: allows ~250 render_js=false calls or ~50 render_js=true calls.
// Gather-reviews with 5 shows uses ~30-50 SB fallback calls; opening night ~100.
// For bulk runs (backfills, large dispatches), override via env:
//   SB_CREDIT_BUDGET=1000 node scripts/gather-reviews.js ...
// or in a workflow step:  env: { SB_CREDIT_BUDGET: '1000' }
const SB_CREDIT_BUDGET = parseInt(process.env.SB_CREDIT_BUDGET || '250', 10);

// Scrapingdog per-run credit budget. Unlike SB (a fixed monthly plan we ration
// per run), Scrapingdog is the new cheap primary, so default to no cap (0 =
// unlimited). Set SD_CREDIT_BUDGET=N to ration bulk runs.
const SD_CREDIT_BUDGET = parseInt(process.env.SD_CREDIT_BUDGET || '0', 10);

// --- Per-run cost tracking ---
const _scraperStats = {
  bdRequests: 0,
  sbRequests: 0,
  sbCredits: 0,
  sbBudgetExceeded: false,
  sdRequests: 0,
  sdCredits: 0,
  sdBudgetExceeded: false,
  pwAttempts: 0,
  pwSuccess: 0,
  // Incremented every time a Playwright launch fails because no browser is
  // installed in this environment (missing `npx playwright install`), as
  // opposed to a real navigation/scrape failure. A COUNTER, not a sticky
  // boolean: a caller that wants to know whether THIS SPECIFIC fetch hit a
  // missing-browser error (vs. an earlier, unrelated show in the same
  // process) must snapshot this before its own fetchPage() call and compare
  // after — a boolean that never resets would misattribute every later
  // total-fetch-failure (a real 404, a real block, exhausted paid providers)
  // to "missing browser" just because it happened once earlier in the run
  // (BRO-2560 review finding, both the Claude and Codex ship-check
  // reviewers). See getScraperStats().
  pwBrowserMissingCount: 0,
  pwDeadlineHits: 0, // BRO-4401: Playwright tiers abandoned at PLAYWRIGHT_TIER_DEADLINE_MS
  pwIdleCloses: 0, // BRO-4623: shared browser closed after PLAYWRIGHT_IDLE_CLOSE_MS with no fetch in flight
};

// Matches ONLY the two known "no usable Playwright browser in this
// environment" shapes: the missing-executable launch error, and the
// module-not-installed error thrown above (whose message tells the operator
// to run `npx playwright install`). Deliberately NOT a bare
// `browserType\.launch` match — that alternative also matches unrelated
// launch failures (timeout, OOM, sandbox/EPERM) that have nothing to do with
// a missing browser and would send an operator to run an install that won't
// fix anything (ship-check review finding).
const PLAYWRIGHT_MISSING_BROWSER_RE = /Executable doesn't exist|playwright install/i;
function isPlaywrightMissingBrowserError(message) {
  return PLAYWRIGHT_MISSING_BROWSER_RE.test(message || '');
}

function getScraperStats() {
  const bd = getBrightDataRunStats();
  const sd = getScrapingdogCapStats();
  return {
    ..._scraperStats,
    // Bright Data cap telemetry (S2-T3). bdBlocked > 0 means at least one BD
    // request was withheld by the daily breaker or the per-run budget — the
    // collector reads this to record such a miss as budget_capped rather than
    // as a failure that counts toward permanent retirement.
    bdBlocked: bd.blocked,
    bdBlockedByBreaker: bd.blockedByBreaker,
    bdBlockedByBudget: bd.blockedByBudget,
    // Scrapingdog daily-breaker telemetry (card #1252) — same shape as BD's,
    // one counter narrower (SD has no separate per-run bulk/exempt pools;
    // SD_CREDIT_BUDGET already covers that role).
    sdBlockedByBreaker: sd.blockedByBreaker,
  };
}

/**
 * Fetch page using Bright Data Web Unlocker API (raw HTML output)
 */
async function fetchWithBrightData(url, opts = {}) {
  // opts.fallbackFrom (BRO-3009 S1-T8) is telemetry only — it never affects
  // whether or how the request is made, just which tier's failure gets the
  // blame in the spend ledger. Optional, so the direct callers outside
  // fetchPage (scrape-alltime.ts, fetchJSON) keep working unchanged.
  const fallbackFrom = opts.fallbackFrom || null;
  const onSkip = typeof opts.onSkip === 'function' ? opts.onSkip : () => {};
  if (!BRIGHTDATA_TOKEN) {
    return null;
  }

  // Press-night per-show cap (BRO-5914): check-only, paid tier only. The free
  // fetchPage routes (direct, cookie-plain, Playwright) are untouched.
  if (pressNightCapStatus().exceeded) {
    onSkip('press-night-cap');
    return null;
  }

  // Daily circuit breaker + per-run request budget (Scraping cost v3 S2-T3).
  // This helper is the ONLY place a Web Unlocker request is issued, which is
  // why the check lives here rather than at fetchPage()/fetchJSON(): outer-gate
  // placement is what left BD SERP spend 99% unattributed, and it would let
  // every direct caller bypass the cap. Blocking returns null so the tier
  // simply falls through, exactly like the domain-tier-skip path above.
  const bdVerdict = consultBrightData({ zone: BRIGHTDATA_ZONE });
  if (!bdVerdict.allowed) {
    // One ledger row per process, not per withheld call: a capped backfill can
    // attempt thousands, and each row would push a genuine spend row out of the
    // rotating ledger. Per-call totals live in getScraperStats().bdBlocked.
    if (bdVerdict.firstBlock) {
      recordBdCall({ url, fn: 'web-unlocker', success: false, status: 'budget_capped', purpose: 'budget_capped', fallbackFrom });
    }
    onSkip('bd-budget');
    return null;
  }

  const startedAt = Date.now();
  try {
    const apiUrl = 'https://api.brightdata.com/request';
    const bodyObj = {
      zone: BRIGHTDATA_ZONE,
      url: url,
      format: 'raw',
    };
    // Attach subscriber cookies (WSJ/FT/NYT/etc.) so BD's proxied request carries them
    const cookieHeader = buildCookieHeaderForUrl(url);
    if (cookieHeader) {
      bodyObj.headers = { Cookie: cookieHeader };
    }
    const body = JSON.stringify(bodyObj);

    const response = await new Promise((resolve, reject) => {
      const options = {
        method: 'POST',
        // Explicit timeout — matches SD's 45s. Previously unbounded; harmless
        // while BD was only ever the last tier fetchPage() tried, but fetchJSON
        // (task #203 reopen) now reaches it on the hot path too, where a hung
        // request would otherwise block indefinitely with no way out.
        timeout: 45000,
        headers: {
          'Authorization': `Bearer ${BRIGHTDATA_TOKEN}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      };

      const req = https.request(apiUrl, options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
        res.on('end', () => {
          if (res.statusCode === 200) {
            // BRO-4665: BD answered youtube.com with 200 + an empty body; keep
            // its error headers so the "empty content" log says why.
            const hdrs = res.headers || {};
            const brdError = hdrs['x-brd-error'] || hdrs['x-luminati-error'] || null;
            resolve({ data, status: 200, brdError });
          } else {
            const err = new Error(`Bright Data HTTP ${res.statusCode}: ${data.slice(0, 200)}`);
            err.bdStatus = res.statusCode;
            reject(err);
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Bright Data request timeout')); });
      req.end(body);
    });

    _scraperStats.bdRequests++;
    recordBdCall({ url, fn: 'web-unlocker', success: true, status: response.status, fallbackFrom, elapsed_ms: Date.now() - startedAt });
    return {
      content: response.data,
      format: 'html',
      source: 'brightdata',
      brdError: response.brdError,
    };
  } catch (error) {
    console.error(`⚠️  Bright Data failed: ${error.message}`);
    recordBdCall({ url, fn: 'web-unlocker', success: false, status: error.bdStatus || error.message?.slice(0, 80) || 'error', fallbackFrom, elapsed_ms: Date.now() - startedAt });
    return null;
  }
}

/**
 * Fetch page using Scrapingdog API (HTML output).
 * Credit model mirrors ScrapingBee: plain=1, dynamic(JS)=5, premium proxy=10.
 * stealth_mode (options.stealthMode) is a heavier anti-bot bypass tier
 * (billed like premium, 10cr) — Scrapingdog's own 400 response body on a
 * WAF-protected host literally recommends "try enabling stealth_mode=true"
 * (task #203 reopen: westendtheatre.com wp-json 400s from the plain tier).
 * render/dynamic default is domain-aware (same JS_REQUIRED_DOMAINS as SB) unless
 * options.renderJs is explicitly set. premium proxy only when options.premium.
 * options.throwOn400: throw (instead of swallowing to null) when SD returns
 * HTTP 400, with `err.sdStatus = 400` set — lets a caller (fetchJSON) detect
 * "this specific request was refused, try the next tier" vs. other failure
 * modes (budget/quota/network) where escalating tiers wouldn't help.
 */
async function fetchWithScrapingdog(url, options = {}) {
  // options.onSkip(reason) (BRO-3009 S1-T8) lets the caller learn WHY this
  // function declined to make the call, without changing what it RETURNS —
  // every path below still returns null exactly as before, so routing is
  // untouched. Reported per call, so it cannot be confused with another
  // concurrent request's skip the way a shared counter could.
  const onSkip = typeof options.onSkip === 'function' ? options.onSkip : () => {};
  if (!SCRAPINGDOG_API_KEY) {
    onSkip('sd-unavailable');
    return null;
  }

  // Fire-and-forget (not awaited): a live /account HTTP round-trip must never
  // add latency to the scraping hot path, especially opening-night polling.
  // The very first SD call in a process may proceed before the check resolves
  // — acceptable: it only skips on ACTUAL exhaustion, and a truly dry account
  // also trips the reactive HTTP-status latch below on the first failure.
  _checkScrapingdogQuotaOnce();
  if (_sdQuotaExceeded) {
    onSkip('sd-quota');
    return null;
  }

  // Daily circuit breaker (card #1252) — mirrors fetchWithBrightData's
  // consultBrightData() check. Blocking here returns null, same shape as
  // every other SD miss in this function, so fetchPage()'s fallback chain
  // (SD -> BD -> SB -> Playwright) routes around it automatically.
  const sdBreakerVerdict = consultScrapingdog();
  if (!sdBreakerVerdict.allowed) {
    if (sdBreakerVerdict.reason === 'press-night-cap') {
      // Per-show press-night cap (BRO-5914), not the daily breaker: no breaker ledger row.
      onSkip('press-night-cap');
      return null;
    }
    if (sdBreakerVerdict.firstBlock) {
      recordSdCall({ host: 'breaker', fn: 'day-cap', success: false, status: 'budget_capped', credits: 0, fallbackFrom: options.fallbackFrom || null });
    }
    onSkip('sd-breaker');
    return null;
  }

  // BRO-8696: a page whose body loads after the page does (Bachtrack reviews) needs a rendered fetch that waits.
  options = { ...options, ...sdRenderPlan(url, options) };
  const renderJs = options.renderJs === true ? true :
                   options.renderJs === false ? false :
                   _isJsRequiredDomain(url);
  const premium = options.premium === true;
  const stealthMode = options.stealthMode === true;
  // premium and stealth_mode both imply a heavier anti-bot bypass (10cr); dynamic/JS is 5cr; plain is 1cr.
  // sdMode also feeds recordSdCall's telemetry `fn` field below (BRO-3057:
  // computed once and reused, instead of 3 independent copies of this ternary).
  const sdMode = stealthMode ? 'stealth' : (premium ? 'premium' : (renderJs ? 'render' : 'page'));
  const creditCost = creditsFor('sd', sdMode);

  // Per-run budget guard (0 = unlimited).
  if (SD_CREDIT_BUDGET > 0 && _scraperStats.sdCredits + creditCost > SD_CREDIT_BUDGET) {
    if (!_scraperStats.sdBudgetExceeded) {
      console.log(`  ⚠️  Scrapingdog credit budget exhausted (${_scraperStats.sdCredits}/${SD_CREDIT_BUDGET}) — skipping SD for remaining requests`);
    }
    _scraperStats.sdBudgetExceeded = true;
    onSkip('sd-budget');
    return null;
  }

  const params = new URLSearchParams({
    api_key: SCRAPINGDOG_API_KEY,
    url,
    dynamic: renderJs ? 'true' : 'false',
  });
  if (premium) params.set('premium', 'true');
  if (stealthMode) params.set('stealth_mode', 'true');
  for (const [k, v] of new URLSearchParams(_providerPassthroughParams(options, 'sd', renderJs))) params.set(k, v);
  // Attach subscriber cookies so the proxied request carries them (same as SB/BD).
  const cookieHeader = buildCookieHeaderForUrl(url);
  if (cookieHeader) params.set('cookies', cookieHeader);
  const apiUrl = `https://api.scrapingdog.com/scrape?${params}`;

  // Retry once on transient failures (timeouts, socket errors, 5xx) before
  // giving up — the A0 billing probe confirmed SD failures are free, and these
  // often clear on a second attempt. 4xx (e.g. DTLI's structural "URL does not
  // exist") is NOT transient — retrying just adds latency; domain-tier-skip
  // handles those domains instead (task #213 A2).
  // options.sdMaxAttempts: 1 for a caller with a hard per-fetch deadline that must leave time for the next tier
  // (StubHub, BRO-9801: two 45s attempts would spend its whole 90s window before Bright Data could start).
  const MAX_ATTEMPTS = options.sdMaxAttempts === 1 ? 1 : 2;
  let lastError = null;
  let attemptsMade = 0;
  const callStartedAt = Date.now(); // elapsed_ms is end-to-end across retries, matching credits
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Budget guard + credit accounting per attempt (not once up front) — a
    // retried call can bill twice, and the local ledger/SD_CREDIT_BUDGET must
    // reflect the worst case, not just the first attempt (codebase-review finding).
    if (SD_CREDIT_BUDGET > 0 && _scraperStats.sdCredits + creditCost > SD_CREDIT_BUDGET) {
      if (!_scraperStats.sdBudgetExceeded) {
        console.log(`  ⚠️  Scrapingdog credit budget exhausted (${_scraperStats.sdCredits}/${SD_CREDIT_BUDGET}) — skipping SD for remaining requests`);
      }
      _scraperStats.sdBudgetExceeded = true;
      if (attemptsMade === 0) { onSkip('sd-budget'); return null; }
      break;
    }
    _scraperStats.sdRequests++;
    _scraperStats.sdCredits += creditCost;
    attemptsMade++;
    try {
      const response = await new Promise((resolve, reject) => {
        // Explicit timeout: without one, a hung SD request waits indefinitely —
        // and now that a transient failure retries once, an unbounded first
        // attempt could block the retry from ever running. 45s matches the
        // longest observed SD render/premium latency.
        const req = https.get(apiUrl, { timeout: 45000 }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
          res.on('end', () => {
            if (res.statusCode === 200) resolve(data);
            else reject(new Error(`Scrapingdog HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Scrapingdog request timeout')); });
      });

      recordSdCall({ url, fn: sdMode, success: true, status: 200, credits: creditCost * attemptsMade, fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - callStartedAt });
      return {
        content: response,
        format: 'html',
        source: 'scrapingdog'
      };
    } catch (error) {
      lastError = error;
      
      // BRO-6492: SD's "Something went wrong" 400 is a provider hiccup and
      // gets the one retry too; other 4xx (and the stealth hint) stay final.
      const _sdHttp = parseScrapingdogHttpError(error.message);
      const isTransient = _sdHttp ? isTransientScrapingdogError(_sdHttp) : true;
      if (isTransient && attempt < MAX_ATTEMPTS) continue;
      break;
    }
  }

  const hostname = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'unknown'; } })();
  // BRO-9801: a GUESSED theatre.reviews round-up slug that does not exist is an answer, not a failure: return it like
  // ScrapingBee's transparent 404 (below) so the chain stops instead of paying Bright Data for the same 404. Opt-in
  // (options.trGuessedSlug, set only by tr-roundup-discover's slug guesses): a confirmed or stored round-up URL keeps
  // its paid fallback in case Scrapingdog's 404 is wrong. TR_SD_404_PAID=1 turns this off.
  if (options.trGuessedSlug === true && process.env.TR_SD_404_PAID !== '1') {
    let sdPath = '';
    try { sdPath = new URL(url).pathname; } catch { /* malformed: no special case */ }
    if (require('./free-first-fetch').scrapingdogRoundupNotFound(hostname, sdPath, lastError && lastError.message)) {
      recordSdCall({ host: hostname, fn: sdMode, success: true, status: 404, credits: sdBilledCredits(false, creditCost * attemptsMade), fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - callStartedAt });
      console.log(`  ℹ️  theatre.reviews has no round-up at this slug (Scrapingdog 404), paid fallback skipped`);
      return { content: '', status: 404, notFound: true, format: 'html', source: 'scrapingdog' };
    }
  }
  // SD bills only successful requests (A0 billing probe; BRO-3325).
  recordSdCall({ host: hostname, fn: sdMode, success: false, status: lastError.message?.slice(0, 80) || 'error', credits: sdBilledCredits(false, creditCost * attemptsMade), fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - callStartedAt });
  console.error(`⚠️  Scrapingdog failed (dynamic=${renderJs}${premium ? ', premium' : ''}${stealthMode ? ', stealth_mode' : ''}, domain=${hostname}): ${lastError.message}`);

  // Auto-escalate to stealth_mode on SD's own "try stealth_mode=true" 400
  // (scraping cost v3, S1-T2). Live parity retest (2026-08-03, 30 URLs) found
  // this exact signature accounted for ~1/3 of didtheylikeit.com's failures,
  // and every one of them succeeded on a stealth_mode retry — production was
  // treating this 400 as terminal (§ "4xx is NOT transient" above, which is
  // true for STRUCTURAL 4xx like DTLI's "URL does not exist", but this one
  // is SD explicitly telling the caller how to fix it) and falling straight
  // through to a Bright Data call ~17x the cost. One extra attempt, only when
  // not already in stealth_mode, so premium/stealth callers can't recurse.
  // throwOn400 is deliberately dropped on the recursive call (ship-check
  // finding): fetchJSON's own SD block already does its own "plain 400 ->
  // try stealth_mode" escalation via that flag. Without stripping it here, a
  // stealth attempt that ALSO 400s would throw sdStatus=400 back up through
  // this same call chain, and fetchJSON's catch would think it just saw the
  // PLAIN tier fail and fire a second, redundant stealth_mode attempt —
  // ~40 credits on one URL instead of the intended ~11. Returning null lets
  // fetchJSON's `if (raw && raw.content)` fall through without a throw, so
  // its manual escalation never redundantly re-fires.
  // sdMaxAttempts: 1 (BRO-9801) means one Scrapingdog request in total, so no stealth retry either.
  if (!stealthMode && !premium && options.sdMaxAttempts !== 1 && /stealth_mode\s*=\s*true/i.test(lastError.message || '')) {
    return fetchWithScrapingdog(url, { ...options, stealthMode: true, throwOn400: false });
  }
  // Reactive quota latch (mirrors _scrapingBeePageExhausted): the /account
  // pre-check is memoized once per process, so credits hitting 0 MID-RUN would
  // otherwise leave every later call paying a doomed SD round-trip (up to 45s)
  // before falling to BD/SB. 401/403/429 from the scrape endpoint means
  // out-of-credits/auth — disable SD for the rest of the process. The exported
  // sdQuotaExceeded getter carries this to url-discovery's SERP path too.
  {
    const failStatus = /Scrapingdog HTTP (\d+)/.exec(lastError.message || '')?.[1];
    if (failStatus && isSdQuotaHttpStatus(failStatus) && !_sdQuotaExceeded) {
      _sdQuotaExceeded = true;
      console.warn(`  ⚠️  Scrapingdog disabled for the rest of this process (HTTP ${failStatus} — credits exhausted or auth failure)`);
    }
  }
  if (options.throwOn400) {
    const statusMatch = /Scrapingdog HTTP (\d+)/.exec(lastError.message || '');
    if (statusMatch && statusMatch[1] === '400') {
      const err = new Error(lastError.message);
      err.sdStatus = 400;
      throw err;
    }
  }
  return null;
}

/**
 * Scrapingdog's dedicated YouTube APIs (BRO-4665). YouTube bot-walls runner
 * IPs, Scrapingdog's /scrape returns a watch page without the player response,
 * and Bright Data's web unlocker answers youtube.com with HTTP 200 + empty
 * body. These endpoints return parsed JSON instead:
 *   kind 'transcripts' -> /youtube/transcripts (1 credit): {transcripts:[{text,start,duration}]}
 *   kind 'video'       -> /youtube/video (5 credits): {published_time, thumbnail, ...}
 * Same quota latch, daily breaker, per-run budget and ledger rows as
 * fetchWithScrapingdog. Returns {data} (parsed JSON) on success, {error}
 * when the request failed, or null when SD is unavailable/capped.
 */
const SD_YOUTUBE_KINDS = { transcripts: 'youtube-transcripts', video: 'youtube-video' };
let _sdYouTubeBudgetLogged = false;
async function fetchScrapingdogYouTube(kind, videoId, options = {}) {
  const sdMode = SD_YOUTUBE_KINDS[kind];
  if (!sdMode) throw new Error(`fetchScrapingdogYouTube: unknown kind "${kind}"`);
  if (!SCRAPINGDOG_API_KEY || !USE_SCRAPINGDOG) return null;
  _checkScrapingdogQuotaOnce();
  if (_sdQuotaExceeded) return null;
  const breaker = consultScrapingdog();
  if (!breaker.allowed) {
    if (breaker.firstBlock) {
      recordSdCall({ host: 'breaker', fn: 'day-cap', success: false, status: 'budget_capped', credits: 0 });
    }
    return null;
  }
  const creditCost = creditsFor('sd', sdMode);
  const params = new URLSearchParams({ api_key: SCRAPINGDOG_API_KEY, v: videoId });
  if (options.language) params.set('language', options.language);
  const apiUrl = `https://api.scrapingdog.com/youtube/${kind}?${params}`;

  const MAX_ATTEMPTS = 2;
  let lastError = null;
  let attemptsMade = 0;
  const callStartedAt = Date.now(); // elapsed_ms is end-to-end across retries, matching credits
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (SD_CREDIT_BUDGET > 0 && _scraperStats.sdCredits + creditCost > SD_CREDIT_BUDGET) {
      _scraperStats.sdBudgetExceeded = true;
      break;
    }
    _scraperStats.sdRequests++;
    _scraperStats.sdCredits += creditCost;
    attemptsMade++;
    try {
      const body = await new Promise((resolve, reject) => {
        const req = https.get(apiUrl, { timeout: 45000 }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
          res.on('end', () => {
            if (res.statusCode === 200) resolve(data);
            else reject(new Error(`Scrapingdog HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Scrapingdog request timeout')); });
      });
      const json = JSON.parse(body);
      recordSdCall({ host: 'youtube.com', fn: sdMode, success: true, status: 200, credits: creditCost * attemptsMade, elapsed_ms: Date.now() - callStartedAt });
      return { data: json };
    } catch (error) {
      lastError = error;
      
      const isTransient = !/Scrapingdog HTTP 4\d\d/.test(error.message || '') && !(error instanceof SyntaxError);
      if (isTransient && attempt < MAX_ATTEMPTS) continue;
      break;
    }
  }
  if (!lastError) {
    if (_scraperStats.sdBudgetExceeded && !_sdYouTubeBudgetLogged) {
      _sdYouTubeBudgetLogged = true;
      console.log(`  ⚠️  Scrapingdog credit budget exhausted (${_scraperStats.sdCredits}/${SD_CREDIT_BUDGET}) — skipping SD YouTube calls`);
    }
    return null;
  }
  // A 200 with an unparseable body was still billed; other failures are not.
  const billed = lastError instanceof SyntaxError ? creditCost : sdBilledCredits(false, creditCost * attemptsMade);
  recordSdCall({ host: 'youtube.com', fn: sdMode, success: false, status: lastError.message?.slice(0, 80) || 'error', credits: billed, elapsed_ms: Date.now() - callStartedAt });
  const failStatus = /Scrapingdog HTTP (\d+)/.exec(lastError.message || '')?.[1];
  // 403 is not latched here: the YouTube endpoints may answer 403 for one
  // private/region-locked video, which must not disable SD for the whole run.
  if (failStatus && failStatus !== '403' && isSdQuotaHttpStatus(failStatus) && !_sdQuotaExceeded) {
    _sdQuotaExceeded = true;
    console.warn(`  ⚠️  Scrapingdog disabled for the rest of this process (HTTP ${failStatus} — credits exhausted or auth failure)`);
  }
  return { error: lastError.message };
}

/**
 * Fetch page using ScrapingBee API (HTML output)
 */
async function fetchWithScrapingBee(url, options = {}) {
  const onSkip = typeof options.onSkip === 'function' ? options.onSkip : () => {};
  if (require('./sb-switch').isScrapingBeeOff() || !SCRAPINGBEE_KEY || _scrapingBeePageExhausted) { // BRO-9399
    onSkip('sb-unavailable');
    return null;
  }

  // Fire-and-forget (not awaited): mirrors _checkScrapingdogQuotaOnce (SD) —
  // a live /usage HTTP round-trip must never add latency to the scraping hot
  // path. checkScrapingBeeCredits() was previously only invoked by scripts
  // that opted in explicitly (most don't), so _sbCreditsLow stayed false for
  // the whole process even with the account genuinely exhausted at the
  // monthly-plan level — every call paid a full doomed round-trip until the
  // reactive 401/403/429 latch (_scrapingBeePageExhausted) happened to trip
  // (2026-08-03 cost investigation: SB attempted 86 times at 0% success).
  // The very first SB call in a process may still proceed before this
  // resolves — acceptable, matches the SD pattern exactly.
  checkScrapingBeeCredits();
  if (_sbCreditsLow) {
    onSkip('sb-credits-low');
    return null;
  }

  // Press-night per-show cap (BRO-5914): check-only, paid tier only.
  if (pressNightCapStatus().exceeded) {
    onSkip('press-night-cap');
    return null;
  }

  // Daily circuit breaker (BRO-3010) — mirrors fetchWithScrapingdog's
  // consultScrapingdog() check. Only an ENFORCED trip blocks (shadow mode
  // never sets trippedAt); null lets fetchPage()'s chain move on to
  // Playwright/Browserbase, SB being the last paid tier.
  const sbBreakerVerdict = consultScrapingbee();
  if (!sbBreakerVerdict.allowed) {
    if (sbBreakerVerdict.firstBlock) {
      recordSbCall({ host: 'breaker', fn: 'day-cap', success: false, status: 'budget_capped', credits: 0, fallbackFrom: options.fallbackFrom || null });
    }
    onSkip('sb-breaker');
    return null;
  }

  // Resolve render_js: explicit true/false honored, otherwise domain-aware default.
  // Most pages are static HTML → render_js=false (1 credit) unless domain needs JS (5 credits).
  const renderJs = options.renderJs === true ? true :
                   options.renderJs === false ? false :
                   _isJsRequiredDomain(url);
  // premium_proxy (10cr) is opt-in only — task #5/B0. options.premium:true is
  // meant to reach Scrapingdog's premium tier (~$0.90/1k) and Bright Data
  // ($1.50/1k) FIRST via fetchPage()'s earlier tiers; ScrapingBee's own
  // premium_proxy costs $2.48/1k, the most expensive of the three, so it's
  // only worth paying for as the last-resort tier — but it must still be a
  // REAL premium request when it gets there, not a silent non-premium
  // downgrade that could return a blocked/garbage page unflagged.
  const premium = options.premium === true;
  // sbMode also feeds recordSbCall's telemetry `fn` field below (BRO-3057:
  // computed once and reused, instead of 3 independent copies of this ternary).
  const sbMode = premium ? 'premium' : (renderJs ? 'render' : 'page');
  const creditCost = creditsFor('sb', sbMode);

  // Per-run budget guard — skip SB if budget would be exceeded
  if (_scraperStats.sbCredits + creditCost > SB_CREDIT_BUDGET) {
    if (!_scraperStats.sbBudgetExceeded) {
      console.log(`  ⚠️  SB credit budget exhausted (${_scraperStats.sbCredits}/${SB_CREDIT_BUDGET}) — skipping SB for remaining requests`);
    }
    _scraperStats.sbBudgetExceeded = true;
    onSkip('sb-budget');
    return null;
  }

  // Count credit spend BEFORE the call — SB charges even for 404/error responses
  const hostVerdict = sbHostCooldown.consult(url);
  if (!hostVerdict.allowed) {
    onSkip('sb-host-cooldown');
    return null;
  }
  _scraperStats.sbRequests++;
  _scraperStats.sbCredits += creditCost;

  const startedAt = Date.now();
  try {
    if (require('./sb-switch').isScrapingBeeOff()) return null; // BRO-9399: checked again at the request
    let apiUrl = `https://app.scrapingbee.com/api/v1/?api_key=${SCRAPINGBEE_KEY}&url=${encodeURIComponent(url)}&render_js=${renderJs}`;
    if (premium) apiUrl += '&premium_proxy=true';
    apiUrl += _providerPassthroughParams(options, 'sb', renderJs);
    if (options.transparentStatus) apiUrl += '&transparent_status_code=true'; // BRO-8808: the target's own status comes back (a CC index 404 = no captures)
    // Attach subscriber cookies so SB's proxied request carries them. SB expects
    // semicolon-separated "name=value" pairs URL-encoded as one value. WSJ cookie
    // payloads can be large (~1-2KB); SB caps URL length around 8KB so this is fine.
    const cookieHeader = buildCookieHeaderForUrl(url);
    if (cookieHeader) {
      apiUrl += `&cookies=${encodeURIComponent(cookieHeader)}`;
    }

    const response = await new Promise((resolve, reject) => {
      // Explicit timeout — same class of gap as fetchWithBrightData's (task
      // #203 what-else finding): previously unbounded, so a hung SB connection
      // would stall the whole fetchPage()/fetchJSON() chain indefinitely.
      const req = https.get(apiUrl, { timeout: 45000 }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
        res.on('end', () => {
          if (res.statusCode === 200) {
            resolve(data);
          } else if (options.transparentStatus && res.statusCode === 404) {
            resolve({ notFound: true, body: data }); // BRO-9097: the body says WHY (CC "No Captures" vs a bad collection path)
          } else if (isTransparentTargetStatus(options, res.statusCode, res.headers)) {
            // BRO-9244: the TARGET's own non-200 (SB stamps spb-initial-status-code on a relayed answer; its own errors
            // carry none). An answer, not an SB failure: no breaker trip (a relayed IA 403 read as SB's plan 403 would
            // stop SB for the whole process), and the caller reads the body (IA's "requires authorization").
            resolve({ targetStatus: res.statusCode, body: data });
          } else {
            const err = new Error(`ScrapingBee HTTP ${res.statusCode}: ${data.slice(0, 200)}`);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('ScrapingBee request timeout')); });
    });

    if (response && response.targetStatus) {
      // A relayed target non-200 is neither an SB success (no cooldown reset, no 200 in the spend log) nor an SB failure.
      recordSbCall({ url, fn: sbMode, success: false, status: `target HTTP ${response.targetStatus}`, credits: creditCost, fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - startedAt });
      return { content: '', status: response.targetStatus, targetBody: String(response.body || ''), format: 'html', source: 'scrapingbee' };
    }
    sbHostCooldown.record(url, true);
    recordSbCall({ url, fn: sbMode, success: true, status: 200, credits: creditCost, fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - startedAt });
    if (response && response.notFound) return { content: '', status: 404, notFoundBody: String(response.body || ''), format: 'html', source: 'scrapingbee' };
    return {
      content: response,
      format: 'html',
      source: 'scrapingbee'
    };
  } catch (error) {
    const hostname = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'unknown'; } })();
    sbHostCooldown.record(url, false);
    recordSbCall({ host: hostname, fn: sbMode, success: false, status: error.message?.slice(0, 80) || 'error', credits: creditCost, fallbackFrom: options.fallbackFrom || null, elapsed_ms: Date.now() - startedAt });
    try { if (typeof options.onSbError === 'function') options.onSbError(error); } catch { /* caller hook, never fatal */ }
    console.error(`⚠️  ScrapingBee failed (render_js=${renderJs}${premium ? ', premium' : ''}, domain=${hostname}): ${error.message}`);
    // Same trigger set as url-discovery.js's _serpViaScrapingBee circuit breaker:
    // 401 (auth/limit), 403 (forbidden/plan), 429 (rate limit) all mean "stop
    // asking SB for the rest of this process" — a monthly-cap 401 doesn't
    // resolve itself mid-run, so retrying it per-call just burns time.
    if ([401, 403, 429].includes(error.statusCode)) {
      _scrapingBeePageExhausted = true;
      console.warn(`  ⚠️  ScrapingBee page-fetch disabled for the rest of this process (HTTP ${error.statusCode})`);
    }
    return null;
  }
}

/**
 * Fetch page using Playwright (browser automation)
 * @param {string} url
 * @param {object} [options]
 * @param {boolean} [options.fast] - Use domcontentloaded instead of networkidle (for simple public sites)
 */
// BRO-4401: the Playwright tier is bounded END TO END. page.goto() has its
// own 30s timeout, but the first run of fetch-all-image-formats.yml with a
// real browser (36655690883, 2026-09-30) sat for 2.5 hours on one
// google.com/search fetch with a live chrome-headless-shell orphan — some
// step between launch and page.content() never returned, and nothing above
// it had a clock. The wrapper races the whole tier against
// PLAYWRIGHT_TIER_DEADLINE_MS; on expiry it abandons the page, resets the
// browser so the next call relaunches cleanly, and returns null exactly like
// any other Playwright failure (the caller falls through to the paid tiers).
const PLAYWRIGHT_TIER_DEADLINE_MS = 90 * 1000;

// Bumped on every reset. An abandoned tier that resumes later (its launch
// or navigation finally returning) compares the generation it started under
// with the current one and must never touch a browser it did not launch.
let playwrightGeneration = 0;

/**
 * Close a browser with a bound, and SIGKILL its process if close() does not
 * settle in time. Promise.race alone only abandons the JS await: a genuinely
 * hung Chromium keeps its own stdio pipes open, and THOSE are what keep
 * node's event loop alive (task #438: 44 minutes of dead air after the real
 * work finished). Shared by cleanup(), the BRO-4401 deadline reset and the
 * BRO-4623 idle close so no close path can leave an orphan holding the
 * process open. The timer is cleared once the race settles, so a fast close
 * never holds the loop open for the full bound either.
 */
async function _closeBrowserBounded(target, timeoutMs) {
  if (!target) return true;
  let closed = false;
  let timer;
  await Promise.race([
    Promise.resolve().then(() => target.close()).then(() => { closed = true; }, () => { closed = true; }),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  if (!closed) {
    try {
      const proc = target.process && target.process();
      if (proc && !proc.killed) proc.kill('SIGKILL');
    } catch (_) { /* best-effort */ }
  }
  return closed;
}

async function _resetPlaywrightBrowser() {
  const b = playwright;
  playwright = null;
  playwrightGeneration++;
  _cancelIdleClose();
  if (!b) return;
  // browser.close() can itself hang on a wedged renderer — bound it too.
  await _closeBrowserBounded(b, 5000);
}

// BRO-4623: idle auto-close of the shared browser. Every caller is supposed
// to call cleanup() (or process.exit()) once its work is done, but 2 of the
// commercial entry points did not, and the audit that should have caught
// them (audit-fetchpage-cleanup.js) counted an early-exit guard as coverage.
// A successful Playwright fetch leaves the module-level browser open, its
// pipes keep the event loop alive, and the script hangs until the CI job
// timeout cancels it and discards its output: commercial-friday has been
// `cancelled` every week since 2026-08-26, batch-commercial-research too.
// So the library no longer depends on every caller remembering: once no
// Playwright fetch has been in flight for PLAYWRIGHT_IDLE_CLOSE_MS, the
// browser is closed, and a script that forgot cleanup() exits on its own
// that long after its last page. The next fetch simply relaunches (~1s).
// The timer is unref()'d: it must never keep a process alive by itself, and
// it still fires while the browser's own handles keep the loop running,
// which is exactly the hang case. SCRAPER_PLAYWRIGHT_IDLE_CLOSE_MS=0 turns
// it off.
const PLAYWRIGHT_IDLE_CLOSE_MS = (() => {
  const raw = process.env.SCRAPER_PLAYWRIGHT_IDLE_CLOSE_MS;
  if (raw === undefined || raw === '') return 60 * 1000;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 60 * 1000;
})();
let _pwInFlight = 0;
let _pwIdleTimer = null;
// The launch in progress ({generation, promise}), shared by concurrent first
// fetches of the same generation; see _fetchWithPlaywrightInner.
let _pwLaunch = null;

function _cancelIdleClose() {
  if (_pwIdleTimer) {
    clearTimeout(_pwIdleTimer);
    _pwIdleTimer = null;
  }
}

function _armIdleClose() {
  _cancelIdleClose();
  if (!PLAYWRIGHT_IDLE_CLOSE_MS || !playwright || _pwInFlight > 0) return;
  _pwIdleTimer = setTimeout(() => {
    _pwIdleTimer = null;
    if (_pwInFlight > 0 || !playwright) return;
    const target = playwright;
    playwright = null;
    playwrightGeneration++;
    _scraperStats.pwIdleCloses++;
    _closeBrowserBounded(target, 10000).catch(() => {});
  }, PLAYWRIGHT_IDLE_CLOSE_MS);
  if (typeof _pwIdleTimer.unref === 'function') _pwIdleTimer.unref();
}

/**
 * Race a tier against a deadline. Resolves the tier's own value, or
 * `{ timedOut: true }` when `ms` elapses first. Pure control flow, exported
 * for its test; the Playwright-specific reset happens in fetchWithPlaywright.
 */
function raceTierAgainstDeadline(tierPromise, ms) {
  let timer;
  // Deliberately NOT unref()'d: the timer is what guarantees the race ends.
  // It is cleared the moment the tier settles, so it never holds a finished
  // run open; unref'ing it let a hung tier with nothing else on the loop
  // exit the process before the deadline could fire (test finding).
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), ms); });
  return Promise.race([tierPromise, deadline]).finally(() => clearTimeout(timer));
}

// BRO-7756: headless Chromium announces itself as "HeadlessChrome/<v>" in its
// User-Agent. bachtrack.com started answering that UA with a 175-byte
// "403 Forbidden" (2026-12), so the free Playwright tier read as a challenge
// page, Bright Data returned the registration-walled shell (meta description
// only, 188 chars) and ingest refused Matthew Bourne's Cinderella. Every
// scraper page now presents a desktop Chrome UA; any site that blocks on the
// headless token is covered, not just bachtrack.
const PLAYWRIGHT_DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
function playwrightPageOptions() {
  return { userAgent: PLAYWRIGHT_DESKTOP_UA };
}

async function fetchWithPlaywright(url, options = {}) {
  // BRO-4623: counted from here (not inside the inner tier) so an abandoned,
  // deadline-expired inner can never pin the count above zero and block the
  // idle close forever.
  _pwInFlight++;
  _cancelIdleClose();
  try {
    const inner = _fetchWithPlaywrightInner(url, options);
    // A tier that times out is abandoned, not awaited: if it later rejects
    // (browser closed under it), that rejection must not surface as unhandled.
    inner.catch(() => {});
    const result = await raceTierAgainstDeadline(inner, PLAYWRIGHT_TIER_DEADLINE_MS);
    if (result && result.timedOut) {
      _scraperStats.pwDeadlineHits = (_scraperStats.pwDeadlineHits || 0) + 1;
      console.error(`⚠️  Playwright tier exceeded ${PLAYWRIGHT_TIER_DEADLINE_MS / 1000}s at ${url} — abandoning the page and resetting the browser (BRO-4401)`);
      await _resetPlaywrightBrowser();
      return null;
    }
    return result;
  } finally {
    _pwInFlight--;
    _armIdleClose();
  }
}

async function _fetchWithPlaywrightInner(url, options = {}) {
  _scraperStats.pwAttempts++;
  let context = null;
  const myGeneration = playwrightGeneration;
  let myBrowser = null;
  try {
    if (!chromium) {
      try {
        ({ chromium } = require('playwright'));
      } catch (e) {
        // No browser fallback available in this environment (workflow ran
        // without devDeps installed). Surface a clear, catchable error rather
        // than a raw MODULE_NOT_FOUND so callers degrade gracefully.
        throw new Error(
          'Playwright fallback unavailable — playwright package not installed. ' +
          'Run `npm ci` (includes devDeps) or add `npx playwright install chromium`. ' +
          `Underlying: ${e.message}`
        );
      }
    }
    if (!playwright) {
      // BRO-4623: concurrent first fetches share ONE launch per generation.
      // Each used to launch its own browser and the last assignment below
      // won, leaving the others with no reference for cleanup() or the idle
      // close to reach, so their pipes held the process open forever.
      let launch = _pwLaunch;
      if (!launch || launch.generation !== myGeneration) {
        const pending = { generation: myGeneration, promise: chromium.launch({ headless: true, ...require('./playwright-exe').launchExtras(chromium) }) };
        const clear = () => { if (_pwLaunch === pending) _pwLaunch = null; };
        pending.promise.then(clear, clear);
        _pwLaunch = pending;
        launch = pending;
      }
      const launched = await launch.promise;
      if (playwrightGeneration !== myGeneration) {
        // A deadline reset happened while this launch was pending: this tier
        // has been abandoned, so its browser must not become the shared one
        // (that would orphan whatever the newer generation launched).
        // Bounded: nothing else references this browser, so a hung close
        // would hold the process open forever.
        await _closeBrowserBounded(launched, 5000);
        throw new Error('Playwright tier abandoned by deadline during launch');
      }
      if (!playwright) {
        playwright = launched;
      } else if (playwright !== launched) {
        // Defensive: never leave a second live browser without an owner.
        await _closeBrowserBounded(launched, 5000);
      }
    }
    myBrowser = playwright;

    // Attach subscriber cookies (WSJ/FT/NYT/etc.) when available. Cookie-loader
    // returns Playwright-compatible objects {name, value, domain, path, ...}.
    const cookieDomain = hasCookiesForUrl(url);
    const pageOptions = playwrightPageOptions();
    if (cookieDomain) {
      context = await playwright.newContext(pageOptions);
      const cookies = loadCookiesForDomain(cookieDomain);
      if (cookies && cookies.length > 0) {
        await context.addCookies(cookies);
      }
    }

    const page = context ? await context.newPage() : await playwright.newPage(pageOptions);
    // When caller asks us to wait for a specific selector, use
    // domcontentloaded (not networkidle) — pages that need selector-waiting
    // typically have ongoing analytics/ad XHRs that never let networkidle
    // settle (Signature Theatre being the canonical example — networkidle
    // times out at 45s; domcontentloaded + waitForSelector('.type-event')
    // returns in ~3s).
    // BRO-2729: never navigate with waitUntil 'networkidle'. On ad/analytics-
    // heavy pages (hollywoodreporter.com, wordpress.com blogs, timeout.com on
    // press nights) it never settles, goto throws at 30s, and fetchPage
    // reported 'All scraping methods failed' for a page that had loaded.
    // Navigate to DOMContentLoaded, then give JS-rendered pages a BOUNDED
    // networkidle settle; a settle timeout means "read what rendered".
    // fast/never-idle/selector callers keep no settle, as before.
    const nav = playwrightNavigationPlan(options);
    await page.goto(url, { waitUntil: nav.waitUntil, timeout: 30000 });
    await settleAfterNavigation(page, nav, url);
    // Optional: wait for a specific selector to appear before reading content.
    // Required when networkidle times out (e.g. Signature Theatre's
    // /productions/ — see scripts/lib/venue-listing-discover.js for the
    // venue that needs this). If the selector never appears within 15s,
    // log a warning and proceed with whatever rendered — partial content
    // is still useful for selector-tolerant parsers.
    if (options.playwrightWaitForSelector) {
      try {
        await page.waitForSelector(options.playwrightWaitForSelector, { timeout: 15000 });
      } catch (e) {
        // Only swallow TimeoutError — real Playwright failures (Target closed,
        // navigation crash, invalid selector) bubble up so the outer catch
        // can fall back to Bright Data / ScrapingBee / last-resort path.
        if (e?.name !== 'TimeoutError') throw e;
        console.warn(`  ⚠️  Playwright waitForSelector "${options.playwrightWaitForSelector}" timed out at ${url} — proceeding with partial content`);
      }
    }
    // Dismiss any GDPR/consent banner so we read the article, not the consent
    // wall. Best-effort: never throws. Fixes the recurring whatsonstage.com
    // false "not a review" flag (Sinatra/Much Ado/Misanthrope opening nights).
    // Skip via options.skipConsentDismiss if a caller already has its content.
    if (!options.skipConsentDismiss) {
      try {
        const { dismissConsent } = require('./cookie-consent');
        const r = await dismissConsent(page);
        if (r.clicked && !r.navigatedAway) console.log(`  🍪 dismissed consent banner (${r.clicked})`);
        // If the consent click navigated off-page, try to return to the article
        // so page.content() captures the review, not the redirect target.
        if (r.navigatedAway) {
          try { await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }); } catch (_) {}
        }
      } catch (_) { /* best-effort — proceed with whatever rendered */ }
    }
    // BRO-6084: anti-bot interstitials (theatre.reviews CleanTalk) keep navigating after
    // domcontentloaded, and page.content() throws "page is navigating". Let the navigation
    // settle and retry a few times before giving up on the tier.
    let content;
    for (let attempt = 0; ; attempt++) {
      try { content = await page.content(); break; } catch (e) {
        if (attempt >= 3 || !/navigating and changing the content/i.test(String(e && e.message))) throw e;
        try { await page.waitForLoadState('load', { timeout: 8000 }); } catch (_) {}
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    const finalUrl = page.url();
    await page.close();
    if (context) {
      try { await context.close(); } catch (_) {}
    }

    _scraperStats.pwSuccess++;
    return {
      content,
      format: 'html',
      source: 'playwright',
      finalUrl,
    };
  } catch (error) {
    console.error(`⚠️  Playwright failed: ${error.message}`);
    if (isPlaywrightMissingBrowserError(error.message)) {
      _scraperStats.pwBrowserMissingCount++;
      // BRO-4326: a workflow that forgot ./.github/actions/setup-playwright
      // hides behind the paid fallbacks — every attempt logs this error and
      // then succeeds on Bright Data / Scrapingdog, so the job stays green
      // and nobody sees the 50+ wasted launches per run. One GitHub
      // annotation per process makes the missing step visible in the run
      // summary of ANY workflow with the gap, not just the ones a test lists.
      if (_scraperStats.pwBrowserMissingCount === 1 && process.env.GITHUB_ACTIONS === 'true') {
        console.log(`::warning title=Playwright browser missing::${process.env.GITHUB_WORKFLOW || 'this workflow'} runs a fetchPage() scraper with no Playwright browser installed — every Playwright tier falls straight through to paid providers. Add "- uses: ./.github/actions/setup-playwright" after "npm ci" (BRO-4326).`);
      }
    }
    if (context) {
      try { await context.close(); } catch (_) {}
    }
    // If the browser is in a bad state (e.g. after a timeout), close and
    // reset so the next call can relaunch a fresh instance — but only the
    // browser THIS tier used. An abandoned tier failing late ("Target
    // closed" after a deadline reset) must not close a browser a newer call
    // has since launched (review finding, BRO-4401).
    // _resetPlaywrightBrowser bounds the close (SIGKILL on a hang), like every
    // other close path.
    if (playwright && playwright === myBrowser) {
      await _resetPlaywrightBrowser();
    }
    return null;
  }
}

/**
 * Unwrap Google redirect wrappers (e.g. `https://www.google.com/url?q=<real>&sa=D&...`),
 * which appear when a URL is scraped from Google Docs/Sheets/editors exports or a SERP
 * link that escaped the discovery-time unwrap in url-discovery.js. Such a URL fetches the
 * Google chrome rather than the article (→ scraper_garbage), silently dropping a real
 * review (e.g. grace-pervades / The Stage, 2026-06). Idempotent and no-op for normal URLs.
 *
 * @param {string} url
 * @returns {string} the unwrapped target URL, or the input unchanged
 */
function unwrapRedirectUrl(url) {
  if (typeof url !== 'string') return url;
  if (!/\/\/(www\.)?google\.[^/]+\/url\?/.test(url)) return url;
  try {
    const params = new URL(url).searchParams;
    const target = params.get('q') || params.get('url');
    if (target && /^https?:\/\//.test(target)) return target;
  } catch (_) { /* malformed URL — fall through */ }
  return url;
}

/**
 * Fetch a page with automatic fallback
 *
 * @param {string} url - URL to fetch
 * @param {object} options - Options
 * @param {boolean} options.renderJs - Whether to render JavaScript (default: false unless domain is in JS_REQUIRED_DOMAINS)
 * @param {boolean} options.preferPlaywright - Skip APIs and go straight to Playwright (e.g. for BroadwayWorld)
 * @returns {Promise<{content: string, format: 'html'|'markdown', source: string}>}
 */
/**
 * Pure: query-string suffix (leading '&', or '') carrying fetchPage's
 * `wait` / `countryCode` options to a provider (BRO-6008).
 *   wait        ms to settle after load. Only meaningful with JS rendering, so
 *               it is dropped when renderJs is false. SB `wait`; SD `wait`.
 *   countryCode 2-letter geo pin. SB `country_code` (SB honors it reliably only
 *               with premium:true); SD `country`.
 * Invalid values are dropped silently rather than sent to a billed endpoint.
 */
function _providerPassthroughParams(options, provider, renderJs) {
  const out = new URLSearchParams();
  const wait = Number(options && options.wait);
  if (renderJs && Number.isFinite(wait) && wait > 0 && wait <= 35000) out.set('wait', String(Math.round(wait)));
  const cc = options && typeof options.countryCode === 'string' ? options.countryCode.trim().toLowerCase() : '';
  if (/^[a-z]{2}$/.test(cc)) out.set(provider === 'sd' ? 'country' : 'country_code', cc);
  const q = out.toString();
  return q ? '&' + q : '';
}

/**
 * Pure decision function: ordered tier names for fetchPage's fallback chain.
 * Extracted for testability (CLAUDE.md rule 15), mirroring serpChainOrder in
 * url-discovery.js. Reproduces fetchPage's if-chain EXACTLY — each condition
 * here is copied from the branch it replaces; see page-chain-order.test.mjs
 * for the enumerated flag combinations this is checked against.
 *
 * flags: { hasCookies, preferPlaywright, isBroadwayWorld, isPublicSite,
 *   skips (Set), useScrapingdog, hasBdToken, sbAllowed }
 * useScrapingdog/hasBdToken/sbAllowed are pre-computed by the caller from the
 * same key+budget+quota checks the original branches used — this function
 * only decides ORDER, never whether a key/budget/quota check itself passes.
 */
function pageChainOrder(flags) {
  const skips = flags.skips || new Set();
  const order = [];
  // BRO-8813: WSJ never takes the plain-HTTPS cookie route: it only ever returns the
  // paywall teaser (or a 401) there, even with valid subscriber cookies.
  if (flags.hasCookies && !flags.preferPlaywright && !skips.has('cookies-plain') && !isBrowserOnlyUrl(flags.url)) {
    order.push('cookies-plain');
  }
  if ((flags.preferPlaywright || flags.isBroadwayWorld || flags.isPublicSite) && !skips.has('playwright')) {
    order.push('playwright-first');
  }
  if (flags.useScrapingdog && !skips.has('scrapingdog')) {
    order.push('scrapingdog');
  }
  if (flags.hasBdToken && !skips.has('brightdata')) {
    order.push('brightdata');
  }
  if (flags.sbAllowed && !skipSbAggregator(flags.url) && !skips.has('scrapingbee')) {
    order.push('scrapingbee');
  }
  if (!flags.preferPlaywright && !flags.isPublicSite && !flags.isBroadwayWorld && !skips.has('playwright')) {
    order.push('playwright-last');
  }
  return order;
}

// Hosts behind a Cloudflare managed challenge that no free tier solves.
const CF_MANAGED_HOSTS = ['talkinbroadway.com'];
function hostMatches(url, host) {
  try { const h = new URL(url).hostname.toLowerCase(); return h === host || h.endsWith('.' + host); } catch { return false; }
}

/**
 * The FREE tiers fetchPage would run for `url` (cookies-plain, playwright-*),
 * from the same flags and domain-tier-skip config fetchPage reads, without
 * fetching. An empty list means a free-only fetch of this url cannot make a
 * single request (BroadwayWorld: Playwright tier-skipped, no cookie jar), so
 * a caller should not record its failure as evidence about the page
 * (BRO-7171: the gap engine logged 31 such "fetch_error" rows a night).
 * Per-run memo skips are left out: they are transient.
 * @param {string} url
 * @returns {string[]}
 */
function freeTiersForUrl(url) {
  const FREE = new Set(['cookies-plain', 'playwright-first', 'playwright-last']);
  let chain;
  try {
    // the same url normalisation fetchPage applies first (google.com/url?q=... -> target)
    url = require('./review-url-entity-decode').decodeUrlEntities(unwrapRedirectUrl(url));
    chain = pageChainOrder({
      url,
      hasCookies: !!hasCookiesForUrl(url),
      preferPlaywright: false,
      isBroadwayWorld: String(url).includes('broadwayworld.com'),
      isPublicSite: _isPlaywrightFirstDomain(url),
      skips: _getDomainSkips(url),
      useScrapingdog: false,
      hasBdToken: false,
      sbAllowed: false,
    });
  } catch { return []; }
  // BRO-7943: Cloudflare managed-challenge hosts defeat every free tier (the
  // chain still lists playwright-last), so a "free" refetch is a guaranteed
  // fetch_error (Talkin' Broadway: 107 rows, 59 fetch_errors). No free tier
  // means the gap planner goes straight to the capped paid route.
  const cfManaged = CF_MANAGED_HOSTS.some((h) => hostMatches(url, h));
  return cfManaged ? [] : chain.filter((t) => FREE.has(t));
}

/** BRO-8949: why the paid tier is off for this url: 'no_token' (credential outage, waits), 'host_skipped' (domain config, permanent while it holds), 'error' (url did not parse, waits), null = available. */
function paidTierSkipReason(url) {
  if (!BRIGHTDATA_TOKEN) return 'no_token';
  try {
    const u = require('./review-url-entity-decode').decodeUrlEntities(unwrapRedirectUrl(url));
    return _getDomainSkips(u).has('brightdata') ? 'host_skipped' : null;
  } catch { return 'error'; } // never a settled skip
}

/**
 * Can fetchPage(url, {tiers:['brightdata']}) issue a request at all? False with
 * no token or a domain-tier-skip on brightdata for the host (broadway.news,
 * thebroadwayblog.com, ...): then a paid fetch makes zero requests and its
 * failure is not evidence (BRO-7171 ship-check). Budget is checked per call.
 * @param {string} url
 * @returns {boolean}
 */
function paidTierAvailable(url) {
  if (!BRIGHTDATA_TOKEN) return false;
  try {
    url = require('./review-url-entity-decode').decodeUrlEntities(unwrapRedirectUrl(url));
    return !_getDomainSkips(url).has('brightdata');
  } catch { return false; }
}

/**
 * Fetch a page through the provider chain (see pageChainOrder).
 *
 * RETURNS `{ content, format, source }` — NOT `{ html }` / `{ body }`. Read
 * `result.content` (string), `result.format` ('html' | 'markdown' | ...) and
 * `result.source` (tier label). Reading r.html/r.body yields undefined, which
 * looked like "length 0 = blocked" for six opening-night passes (BRO-2763).
 * Throws Error('All scraping methods failed') when every tier misses.
 * Playwright results also include `finalUrl`, the destination after redirects.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {boolean} [options.skipVerify] - skip the canonical/url_mismatch guard
 * @param {boolean} [options.preferPlaywright]
 * @param {string} [options.playwrightWaitForSelector]
 * @param {string[]} [options.tiers] - only run these chain tiers (e.g. ['brightdata'])
 * @param {string[]} [options.ignoreDomainSkips] - re-enable tiers domain-tier-skip.json skips for this host (BRO-7816); the run memo still applies
 * @param {boolean} [options.directOnly] - free HTTP only, no paid or browser fallback (section indexes)
 * @param {number} [options.wait] - ms settle time (SD/SB, JS-render only)
 * @param {string} [options.countryCode] - 2-letter geo pin (SD country / SB country_code)
 * @returns {Promise<{content: string, format: string, source: string}>}
 */
/** The name every free (direct) request sends: plain, identifying, never a browser's (BRO-6872). */
const DIRECT_USER_AGENT = 'BroadwayScorecard/1.0';

async function fetchPage(url, options = {}) {
  _lastUrlMismatchUrl = null; // BRO-6089: per-call state, never leaks from an earlier fetch
  url = require('./review-url-entity-decode').decodeUrlEntities(unwrapRedirectUrl(url)); // BRO-4403
  // Direct-only reads share the provider chain's verification and explicit exemptions (BRO-7282).
  const shouldVerify = options.skipVerify !== true && (() => {
    try { return new URL(url).pathname.length > 1 || !!_postShortlinkId(url); } catch { return false; }
  })();
  if (options.directOnly) {
    // Our own name, as tryDirect sends: with none (undici's "node") The Stage answers 200 with an empty page, which read
    // as "blocked" on all 193 lane reads of its reviews page in the 2026-11-04 replays (BRO-6872).
    const response = await fetch(url, { headers: { 'User-Agent': DIRECT_USER_AGENT }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Direct fetch failed: ${response.status}`);
    const content = await response.text();
    if (!content.trim() || _isChallengeOrGarbage(content)) throw new Error('Direct fetch returned empty or blocked content');
    const checked = _checkAndReturn({ content, format: 'html', source: 'direct', finalUrl: response.url || url }, 'Direct');
    if (!checked) throw new Error('Direct fetch returned wrong page');
    return checked;
  }
  // EDGAR XML needs an identifying admin contact, and must retain its tags.
  // Keep SEC access behind the same fetchPage entry point as other sources.
  let requestedUrl = null;
  try { requestedUrl = new URL(url); } catch { /* malformed URLs fall through to the provider chain, as before */ }
  if (requestedUrl && requestedUrl.protocol === 'https:' && (requestedUrl.hostname === 'sec.gov' || requestedUrl.hostname.endsWith('.sec.gov'))) {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'BroadwayScorecard Research (contact@broadwayscorecard.com)', Accept: 'application/xml, text/html' },
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`SEC fetch failed: ${response.status}`);
    const content = await response.text();
    if (!content.trim()) throw new Error('SEC returned an empty page');
    return { content, format: 'html', source: 'sec' };
  }
  const preferPlaywright = options.preferPlaywright || false;
  const isPublicSite = _isPlaywrightFirstDomain(url);
  const isBroadwayWorld = url.includes('broadwayworld.com');
  const skips = effectiveDomainSkips(_getDomainSkips(url), options.ignoreDomainSkips);
  let memoHost = null;
  try { memoHost = new URL(url).hostname.replace(/^www\./, ''); } catch { /* malformed: no memo */ }
  if (!RUN_MEMO_DISABLED && memoHost) {
    for (const tier of _runMemo.skippedTiers(memoHost)) skips.add(tier);
  }
  const cookieDomain = hasCookiesForUrl(url);

  console.log(`Fetching: ${url}`);

  /**
   * Run verifyFetchedUrl and escalate if the result is a known-bad page.
   * Returns the result unchanged if verified (or if verification is skipped).
   * Returns null to signal "try next provider" on failure.
   */
  function _checkAndReturn(result, source) {
    // BRO-10119: before skipVerify, so no tier hands a reader's account page to a caller.
    if (isStageAccountPage(url, result.content)) {
      console.log(`  ⚠️  ${source} returned The Stage's account page, trying next provider...`);
      return null;
    }
    if (!shouldVerify) {
      console.log(`  ✅ Success (${source}, ${result.format})`);
      return result;
    }
    const vr = verifyFetchedUrl(result.content, url, result.finalUrl);
    if (vr.verified) {
      console.log(`  ✅ Success (${source}, ${result.format})`);
      if (vr.resolvedUrl) result.resolvedUrl = vr.resolvedUrl;
      return result;
    }
    if (vr.reason === 'url_mismatch') {
      _lastUrlMismatchUrl = url;
      try {
        const hostname = new URL(url).hostname;
        recordUrlMismatch(url, vr.actual, source, hostname);
      } catch { /* never crash the scrape */ }
    }
    console.log(`  ⚠️  ${source} returned wrong page (${vr.reason}${vr.actual ? ': ' + vr.actual.slice(0, 80) : ''}); ${options.directOnly ? 'direct-only fetch refused' : 'trying next provider...'}`);
    return null;
  }

  // BRO-4244, BRO-8920: DTLI serves its homepage and complete review HTML
  // without a proxy. Other listings, sitemaps and hosts keep their routes.
  // Cloudflare can still block runner IPs, so a failed or incomplete direct
  // response must fall through to the normal provider chain.
  if (!preferPlaywright && requestedUrl && requestedUrl.protocol === 'https:' &&
      ['didtheylikeit.com', 'www.didtheylikeit.com'].includes(requestedUrl.hostname) &&
      (requestedUrl.pathname === '/' || /^\/shows\/[^/]+\/?$/.test(requestedUrl.pathname))) {
    console.log('  → Trying direct DTLI fetch...');
    try {
      const response = await fetch(url, { headers: { 'User-Agent': DIRECT_USER_AGENT }, signal: AbortSignal.timeout(10000) });
      const content = response.status === 200 || response.status === 404 ? await response.text() : '';
      // Homepage URL verification is normally skipped. A redirect to a login
      // page or another host must not suppress the paid fallback.
      const finalUrl = new URL(response.url || url);
      const homepageRedirectOk = requestedUrl.pathname !== '/' ||
        (finalUrl.protocol === 'https:' && finalUrl.pathname === '/' &&
          ['didtheylikeit.com', 'www.didtheylikeit.com'].includes(finalUrl.hostname));
      // BRO-7532: a genuine DTLI "Page not found" (show page not created yet) is
      // the same document the paid chain would return as a success; answer with
      // it instead of paying. Every other non-page answer still falls through.
      const outcome = !homepageRedirectOk || _isChallengeOrGarbage(content) ? 'fallback'
        : require('./free-first-fetch').dtliDirectOutcome(response.status, content, requestedUrl.pathname);
      if (outcome === 'page' || (outcome === 'not-found' && process.env.DTLI_DIRECT_404_PAID !== '1')) {
        if (outcome === 'not-found') console.log('  ℹ️  DTLI has no page for this show yet (direct 404), paid chain skipped');
        const checked = _checkAndReturn({ content, format: 'html', source: 'direct' }, 'Direct');
        if (checked) return checked;
      } else {
        console.log(`  ⚠️  Direct DTLI fetch not usable (HTTP ${response.status}), trying provider chain...`);
      }
    } catch (error) {
      console.log(`  ⚠️  Direct DTLI fetch failed: ${error.message}`);
    }
  }

  // BRO-7532: theatre.reviews round-ups are static pages that answer a plain GET.
  // One free direct attempt before the paid chain; anything but a real round-up
  // (403, 404, interstitial, no star marker, error) falls through unchanged.
  if (!preferPlaywright && requestedUrl && requestedUrl.protocol === 'https:' &&
      process.env.TR_DIRECT_FIRST_DISABLED !== '1' &&
      require('./free-first-fetch').isTheatreReviewsHost(requestedUrl.hostname) &&
      /^\/reviews-roundup\//.test(requestedUrl.pathname)) {
    console.log('  → Trying direct theatre.reviews fetch...');
    try {
      const response = await fetch(url, { headers: { 'User-Agent': DIRECT_USER_AGENT }, signal: AbortSignal.timeout(10000) });
      const content = await response.text();
      // A redirect off the requested host/path (login wall, parked page) is not the round-up.
      let finalOk = true;
      try { const fu = new URL(response.url || url); finalOk = fu.hostname === requestedUrl.hostname && fu.pathname === requestedUrl.pathname; } catch (_) {}
      if (finalOk && !_isChallengeOrGarbage(content) &&
          require('./free-first-fetch').theatreReviewsDirectAcceptable(requestedUrl.pathname, response.status, content)) {
        const checked = _checkAndReturn({ content, format: 'html', source: 'direct' }, 'Direct');
        if (checked) return checked;
      } else if (finalOk && process.env.TR_DIRECT_404_PAID !== '1' &&
          require('./free-first-fetch').theatreReviewsDirectNotFound(requestedUrl.pathname, response.status, content)) {
        // BRO-9801: the site's own 404 for a guessed slug is the answer; the paid chain returned the same page.
        console.log('  ℹ️  theatre.reviews has no round-up at this slug (direct 404), paid chain skipped');
        return { content, status: 404, notFound: true, format: 'html', source: 'direct' };
      } else {
        console.log(`  ⚠️  Direct theatre.reviews fetch not usable (HTTP ${response.status}), trying provider chain...`);
      }
    } catch (error) {
      console.log(`  ⚠️  Direct theatre.reviews fetch failed: ${error.message}`);
    }
  }

  // BRO-8455 item 2: Stage West (davidcoddon.com) answers a plain GET with the full review; the paid chain
  // timed out on it. One free direct attempt; anything unusable falls through to the normal chain.
  if (!preferPlaywright && requestedUrl && /^https?:$/.test(requestedUrl.protocol) &&
      process.env.STAGE_WEST_DIRECT_DISABLED !== '1' &&
      require('./free-first-fetch').isStageWestHost(requestedUrl.hostname)) {
    console.log('  → Trying direct Stage West fetch...');
    try {
      const response = await fetch(url, { headers: { 'User-Agent': DIRECT_USER_AGENT }, signal: AbortSignal.timeout(15000), redirect: 'follow' });
      const content = await response.text();
      if (!_isChallengeOrGarbage(content) &&
          require('./free-first-fetch').stageWestDirectAcceptable(requestedUrl.pathname, response.status, content)) {
        const checked = _checkAndReturn({ content: require('./free-first-fetch').stageWestArticleHtml(content), format: 'html', source: 'direct' }, 'Direct');
        if (checked) return checked;
      } else {
        console.log(`  ⚠️  Direct Stage West fetch not usable (HTTP ${response.status}), trying provider chain...`);
      }
    } catch (error) {
      console.log(`  ⚠️  Direct Stage West fetch failed: ${error.message}`);
    }
  }

  // Live re-check at chain-build time — matches the original code's gate
  // conditions exactly, reproduced again (unchanged) inside the scrapingdog/
  // scrapingbee tier functions below. Scrapingdog/ScrapingBee gate on
  // module-level mutable state (budgets, quotas, the SB credits-low latch)
  // that a CONCURRENT fetchPage() call or a fire-and-forget credits check can
  // flip while THIS call is still awaiting an earlier tier (cookies/
  // Playwright/SD/BD) — a window that's now as long as those earlier tiers'
  // combined latency, not "immediately before" as it was pre-refactor. Each
  // tier's own fetchWithScrapingdog/fetchWithScrapingBee already re-checks
  // its budget/quota/breaker internally, so a stale "allowed" chain entry
  // can never overspend — but re-evaluating live here (rather than trusting
  // the chain's snapshot) keeps the log lines and dispatch decision honest.
  const chain = pageChainOrder({
    url,
    hasCookies: !!cookieDomain,
    preferPlaywright,
    isBroadwayWorld,
    isPublicSite,
    skips,
    // Scrapingdog (flag-gated cheap tier — tried BEFORE Bright Data to avoid BD's
    // ~$1.50/1k cost on the many hosts Scrapingdog handles for ~$0.09-0.45/1k).
    useScrapingdog: USE_SCRAPINGDOG && !!SCRAPINGDOG_API_KEY && !_scraperStats.sdBudgetExceeded && !_sdQuotaExceeded,
    // Bright Data: primary for non-public sites, fallback for public.
    hasBdToken: !!BRIGHTDATA_TOKEN,
    // ScrapingBee: skip if credits exhausted, budget exceeded, or page-exhausted.
    sbAllowed: !!SCRAPINGBEE_KEY && !_sbCreditsLow && !_scraperStats.sbBudgetExceeded && !_scrapingBeePageExhausted,
  });

  // options.tiers (BRO-6008): restrict the chain to the named tiers, in chain
  // order. For callers that must stay on one provider (e.g. BD-only audience
  // scrapers) but still want fetchPage's budget/breaker/telemetry. An empty
  // result throws 'All scraping methods failed' like any exhausted chain.
  if (Array.isArray(options.tiers)) {
    const allowed = new Set(options.tiers);
    for (let i = chain.length - 1; i >= 0; i--) if (!allowed.has(chain[i])) chain.splice(i, 1);
  }

  // Original code logged this the instant it decided to skip Playwright for a
  // domain-tier-skipped host; pageChainOrder just omits the tier, so log it
  // here from the same condition to keep that observable behavior identical.
  if ((preferPlaywright || isBroadwayWorld || isPublicSite) && skips.has('playwright')) {
    console.log('  → Skipping Playwright (domain-tier-skip)');
  }

  // Each tier function returns the final result to hand back from fetchPage,
  // or null/undefined to fall through to the next tier in `chain`. Bodies are
  // copied verbatim from the branches pageChainOrder replaces — behavior is
  // unchanged, only the ordering/gating moved into the pure function above.
  //
  // Each takes `fallbackFrom`: the label of the tier that ran and came back
  // empty immediately before it (BRO-3009 S1-T8). Purely a telemetry
  // passenger — no tier branches on it — so the spend ledger can say WHY this
  // provider was reached, not just what it cost.
  // BRO-7962: keep the last bot-check / wall page a tier refused, so a chain that
  // every tier answered with a challenge says so on its error (err.challengeHtml)
  // instead of reading like a broken fetch. Callers that do not look at it see
  // the same 'All scraping methods failed' error as before.
  let lastChallengeHtml = null;
  // BRO-8629: a subscriber outlet's cookie-plain answer of 401/402 (WSJ refuses
  // an article the jar cannot read with a bare 401) rides on the final error as
  // err.authRefusedStatus, so URL_FIND hands the link to the logged-in browser
  // instead of reading it as a broken fetch. Callers that ignore it see no change.
  let authRefusedStatus = null;
  const challengeSeen = (content) => {
    const bad = _isChallengeOrGarbage(content);
    if (bad && typeof content === 'string') lastChallengeHtml = content;
    return bad;
  };
  const tiers = {
    // Cookie-gated outlets (WSJ, FT, NYT, Telegraph, etc.): try plain HTTPS
    // with subscriber cookies FIRST. WSJ's DataDome blocks BD/Playwright even
    // with cookies, but plain HTTP + subscriber cookies bypasses it (the
    // recover-wsj-subscriber.js pattern). For non-WSJ cookie outlets this
    // just skips one proxy hop — cheap.
    'cookies-plain': async (fallbackFrom) => {
      console.log(`  → Trying plain HTTPS with ${cookieDomain} cookies...`);
      const raw = await fetchWithCookiesPlain(url, { onHttpStatus: (st) => { if (st === 401 || st === 402) authRefusedStatus = st; } });
      // BRO-7962: same challenge check as every other tier. thetimes.com answers a
      // plain fetch with its 1.3 KB "Verifying Device" page; reported as Success it
      // stopped the chain before the Playwright tiers could read the article.
      if (raw && raw.content && challengeSeen(raw.content)) {
        console.log('  ⚠️  Cookie-plain returned a challenge page, trying next tier...');
      } else if (raw && raw.content && raw.content.length > 0) {
        const checked = _checkAndReturn(raw, 'Cookie-plain');
        if (checked) return checked;
      }
      return null;
    },
    // Playwright-first for known public sites (free, fast with domcontentloaded).
    // Also for BroadwayWorld (complex JS) and explicit preferPlaywright.
    'playwright-first': async (fallbackFrom) => {
      const label = isPublicSite ? 'public site' : 'complex site';
      console.log(`  → Using Playwright (${label})...`);
      const raw = await fetchWithPlaywright(url, {
        fast: isPublicSite || _isNeverIdleDomain(url),
        playwrightWaitForSelector: options.playwrightWaitForSelector,
      });
      if (raw && raw.content && challengeSeen(raw.content)) {
        console.log(`  ⚠️  Playwright returned challenge/garbage (${raw.content.length} bytes), trying next provider...`);
      } else if (raw) {
        const checked = _checkAndReturn(raw, 'Playwright');
        if (checked) return checked;
      }
      return null;
    },
    // A challenge/short response falls through to Bright Data, which keeps
    // its role as the strong unblocker for the hard sites Scrapingdog can't crack.
    scrapingdog: async (fallbackFrom, onSkip) => {
      // Live re-check (see the comment above `chain`): the exact same
      // condition pageChainOrder was given, re-evaluated now instead of
      // trusting the snapshot from before the earlier tiers' awaits.
      if (!(USE_SCRAPINGDOG && SCRAPINGDOG_API_KEY && !_scraperStats.sdBudgetExceeded && !_sdQuotaExceeded)) {
        // Same three states fetchWithScrapingdog reports for itself, so this
        // early return is attributed identically rather than collapsing to a
        // plain "scrapingdog was tried and missed".
        onSkip(_scraperStats.sdBudgetExceeded ? 'sd-budget'
             : _sdQuotaExceeded ? 'sd-quota'
             : 'sd-unavailable');
        return null;
      }
      console.log('  → Trying Scrapingdog...');
      const raw = await fetchWithScrapingdog(url, { ...options, fallbackFrom, onSkip });
      if (raw && raw.notFound) return raw; // BRO-9801: genuine theatre.reviews round-up 404, no paid fallback
      if (raw && raw.content && raw.content.length > 0) {
        if (challengeSeen(raw.content)) {
          console.log(`  ⚠️  Scrapingdog returned challenge/garbage (${raw.content.length} bytes), trying next provider...`);
        } else {
          const checked = _checkAndReturn(raw, 'Scrapingdog');
          if (checked) return checked;
        }
      }
      return null;
    },
    brightdata: async (fallbackFrom, onSkip) => {
      console.log('  → Trying Bright Data...');
      const raw = await fetchWithBrightData(url, { fallbackFrom, onSkip });
      if (raw && raw.content && raw.content.length > 0) {
        // Detect Cloudflare challenge pages — BD returns HTTP 200 with challenge
        // HTML that passes length > 0 but isn't real content. Fall through to ScrapingBee.
        if (challengeSeen(raw.content)) {
          console.log(`  ⚠️  Bright Data returned Cloudflare challenge (${raw.content.length} bytes), trying next provider...`);
        } else {
          const checked = _checkAndReturn(raw, 'Bright Data');
          if (checked) return checked;
        }
      } else if (raw) {
        console.log(`  ⚠️  Bright Data returned empty content (${raw.content ? raw.content.length : 0} bytes${raw.brdError ? `, x-brd-error: ${String(raw.brdError).slice(0, 160)}` : ''}), trying next provider...`);
      }
      return null;
    },
    scrapingbee: async (fallbackFrom, onSkip) => {
      // Live re-check (see the comment above `chain`): the exact same
      // condition pageChainOrder was given, re-evaluated now instead of
      // trusting the snapshot from before the earlier tiers' awaits.
      if (!(SCRAPINGBEE_KEY && !_sbCreditsLow && !_scraperStats.sbBudgetExceeded && !_scrapingBeePageExhausted)) {
        onSkip(_scraperStats.sbBudgetExceeded ? 'sb-budget'
             : _sbCreditsLow ? 'sb-credits-low'
             : 'sb-unavailable');
        return null;
      }
      console.log('  → Trying ScrapingBee...');
      const raw = await fetchWithScrapingBee(url, { ...options, fallbackFrom, onSkip });
      if (raw && raw.content && challengeSeen(raw.content)) {
        console.log(`  ⚠️  ScrapingBee returned challenge/garbage (${raw.content.length} bytes)`);
      } else if (raw) {
        const checked = _checkAndReturn(raw, 'ScrapingBee');
        if (checked) return checked;
      }
      return null;
    },
    // Last resort: Playwright (only reached if not already tried above).
    // playwrightWaitForSelector pass-through is not needed here (that's only
    // for caller-explicit Playwright via preferPlaywright, above) — this
    // tier is "everything else failed" fallback, no specific selector.
    'playwright-last': async (fallbackFrom) => {
      console.log('  → Trying Playwright (last resort)...');
      const raw = await fetchWithPlaywright(url, { fast: _isNeverIdleDomain(url) });
      if (raw && raw.content && challengeSeen(raw.content)) {
        console.log(`  ⚠️  Playwright returned challenge/garbage (${raw.content.length} bytes)`);
      } else if (raw) {
        const checked = _checkAndReturn(raw, 'Playwright');
        if (checked) return checked;
      }
      return null;
    },
  };

  // BRO-3009 S1-T8: carry the previous tier's identity into the next tier's
  // ledger row, so the spend ledger records WHY a provider was reached and
  // not just what it cost. A tier that declined to call at all reports its
  // own reason through `onSkip` — scoped to THIS call, never inferred from
  // shared module state (see SKIP_REASONS in fallback-attribution.js for why
  // the counter-delta version of this was wrong). Telemetry only: no tier
  // reads `fallbackFrom`, and every tier still returns exactly what it did.
  let fallbackFrom = null;
  const outcomes = [];
  for (const tierName of chain) {
    let skipReason = null;
    const result = await tiers[tierName](fallbackFrom, (reason) => { skipReason = reason; });
    outcomes.push({ tier: tierName, attempted: skipReason === null, ok: !!result });
    if (result) {
      _recordRunMemo(memoHost, outcomes);
      return result;
    }
    fallbackFrom = fallbackFromLabel(tierName, { skipReason });
  }

  const err = new Error('All scraping methods failed');
  if (lastChallengeHtml) err.challengeHtml = lastChallengeHtml.slice(0, 50000);
  if (authRefusedStatus) err.authRefusedStatus = authRefusedStatus;
  throw err;
}

/**
 * BRO-4296: feed one fetchPage chain into the run memo; log and write one
 * ledger row per newly latched (host, tier). Never throws into the scrape.
 */
function _recordRunMemo(host, outcomes) {
  if (RUN_MEMO_DISABLED || !host) return;
  try {
    for (const { tier, failures } of _runMemo.recordOutcome(host, outcomes)) {
      console.log(`  ⏭️  run memo: ${tier} failed ${failures}x on ${host} while a later tier succeeded — skipping it for the rest of this run`);
      const record = _RUN_MEMO_RECORDERS[tier];
      if (record) record({ host, fn: RUN_MEMO_SKIP, success: false, status: RUN_MEMO_SKIP, credits: 0 });
    }
  } catch (err) {
    console.warn(`[scraper] run memo error (ignored): ${err.message}`);
  }
}

// Test seam (BRO-4296): fresh memo between tests. Never used by production code.
function __resetRunMemoForTest() {
  _runMemo = createRunMemo();
}

/**
 * Clean up resources (call this when done with all scraping)
 */
async function cleanup() {
  // Print cost summary if any scraping happened
  const s = _scraperStats;
  const total = s.pwAttempts + s.bdRequests + s.sbRequests + s.sdRequests;
  if (total > 0) {
    const parts = [];
    if (s.pwSuccess > 0 || s.pwAttempts > 0) parts.push(`${s.pwSuccess}/${s.pwAttempts} Playwright (free)`);
    if (s.sdRequests > 0) parts.push(`${s.sdRequests} SD (${s.sdCredits} credits${s.sdBudgetExceeded ? ', BUDGET HIT' : ''})`);
    // BRO-3009 S1-T6: rate from scripts/config/provider-pricing.json, not an
    // inline 0.0015 — this string is what scraper-cost-report.yml re-prices,
    // so a drift here silently skews the weekly spend report.
    if (s.bdRequests > 0) parts.push(`${s.bdRequests} BD (~$${usdFor('brightdata', s.bdRequests).toFixed(3)})`);
    if (s.sbRequests > 0) parts.push(`${s.sbRequests} SB (${s.sbCredits} credits${s.sbBudgetExceeded ? ', BUDGET HIT' : ''})`);
    console.log(`[Scraper Summary] ${parts.join(', ')}`);
  }

  _cancelIdleClose();
  if (playwright) {
    // browser.close() can hang indefinitely if the Chromium process is in a
    // bad state (unresponsive CDP connection) — this is what actually caused
    // task #438's "45-min timeout": discover-new-shows.js finished all real
    // work in ~30s, then this awaited close() with no timeout kept the
    // process's event loop alive for 44 more minutes until GitHub's hard
    // step timeout SIGKILLed it (verified via run 30166720704 logs — last
    // content line at 17:04:22, kill at 17:49:04, nothing in between).
    // Shared by 27 scripts; a hang here silently blows any caller's wall-clock
    // budget checks, since those only guard the WORK, not process exit.
    // _closeBrowserBounded() SIGKILLs the process if close() hangs.
    const target = playwright;
    playwright = null; // clear immediately so a hung close() can't block a fresh launch
    playwrightGeneration++;
    await _closeBrowserBounded(target, 10000);
  }
}

// Test seam (BRO-4623): swap in a fake `chromium` so the idle-close and
// cleanup paths can be exercised without a real browser. Never used by
// production code.
function __setChromiumForTest(fake) {
  chromium = fake;
}

/**
 * Fetch a JSON API endpoint through the proxy chain.
 * Order: direct fetch (free) → Scrapingdog (cheap tier, 1 credit plain, escalating
 * to stealth_mode=true on a 400) → ScrapingBee (render_js=false, 1 credit) →
 * Bright Data (final tier, format=raw — task #203 reopen: SB exhaustion + SD's
 * daily-pace guard were stranding JSON endpoints with no unblocker left to try,
 * e.g. westendtheatre.com's wp-json API behind a WAF).
 * Unlike fetchPage(), returns parsed JSON instead of HTML.
 *
 * @param {string} url - The JSON API URL to fetch
 * @param {object} [options]
 * @param {object} [options.headers] - Additional headers (e.g. Accept: application/json)
 * @param {boolean} [options.skipDirect] - the caller has just seen the direct request refused
 * @returns {Promise<any>} Parsed JSON response
 */
async function fetchJSON(url, options = {}) {
  const headers = { Accept: 'application/json', ...options.headers };
  // fetchPage() consults this same domain-tier-skip registry for SD/SB/BD —
  // fetchJSON must too, or an empirically-dead tier for a given host keeps
  // getting tried on every call (ship-check finding, task #203 reopen).
  const skips = _getDomainSkips(url, 'json');
  // BRO-6364: the BRO-4296 run memo too. Without it every bwayrush.com
  // /api/calendar call re-tried SD 400 -> SD stealth 500 -> SB 500 (~40s) before
  // Bright Data answered; 8 weekly calls ate ~5.5 of update-lottery-rush's 10
  // job minutes and the 2026-10-29 run was cancelled by the job timeout.
  // Own namespace ('json:' prefix): JSON endpoints use different SD/SB requests
  // and a different chain (BD is the last resort) than fetchPage, so a latch
  // learned on HTML pages must not strip fetchJSON's last tier or vice versa.
  let memoHost = null;
  try { memoHost = 'json:' + new URL(url).hostname.replace(/^www\./, ''); } catch { /* malformed: no memo */ }
  if (!RUN_MEMO_DISABLED && memoHost) {
    for (const tier of _runMemo.skippedTiers(memoHost)) skips.add(tier);
  }
  // Same shape fetchPage() feeds the memo: one entry per paid tier, in chain
  // order, recorded only when some tier returned parsed JSON.
  const outcomes = [];
  const won = (tier, value) => {
    outcomes.push({ tier, attempted: true, ok: true });
    _recordRunMemo(memoHost, outcomes);
    return value;
  };

  // Try direct fetch first — free, and most JSON API endpoints (WP-JSON, etc.)
  // aren't bot-protected. May be TLS-blocked for some hosts in CI; falls
  // through to Scrapingdog/ScrapingBee below when that happens. Now the FIRST
  // thing every call attempts (was previously a last-resort fallback), so an
  // explicit timeout matters here in a way it didn't before — an unbounded
  // hang would delay every single call, not just the rare one that fell
  // through past ScrapingBee.
  try {
    if (options.skipDirect) throw new Error('skipped by caller');
    const proto = url.startsWith('https') ? https : require('http');
    const DIRECT_TIMEOUT_MS = 15000;
    const response = await new Promise((resolve, reject) => {
      const req = proto.get(url, { headers: { 'User-Agent': DIRECT_USER_AGENT, ...headers }, timeout: DIRECT_TIMEOUT_MS }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode)) {
          // Resolve against the original URL (handles relative Location headers)
          // and pick the protocol client from the RESOLVED target, not the
          // original request — a cross-scheme redirect (http->https or
          // https->http) must not be followed with the wrong client.
          let redirectUrlObj;
          try {
            redirectUrlObj = new URL(res.headers.location, url);
          } catch (err) {
            reject(new Error(`invalid redirect Location: ${err.message}`));
            return;
          }
          const redirectUrl = redirectUrlObj.toString();
          const redirectProto = redirectUrlObj.protocol === 'https:' ? https : require('http');
          const req2 = redirectProto.get(redirectUrl, { headers: { 'User-Agent': DIRECT_USER_AGENT, ...headers }, timeout: DIRECT_TIMEOUT_MS }, (res2) => {
            let d = ''; res2.on('data', c => d += c); res2.on('error', reject); res2.on('end', () => {
              if (res2.statusCode === 200) resolve(d); else reject(new Error(`HTTP ${res2.statusCode}`));
            });
          });
          req2.on('error', reject);
          req2.on('timeout', () => { req2.destroy(); reject(new Error('direct fetch redirect timeout')); });
          return;
        }
        if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
        let d = ''; res.on('data', c => d += c); res.on('error', reject); res.on('end', () => resolve(d));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('direct fetch timeout')); });
    });
    return JSON.parse(response);
  } catch (err) {
    console.log(`  fetchJSON direct failed: ${err.message}`);
  }

  // Scrapingdog next — cheap tier (1 credit, plain fetch), handles the
  // TLS-blocked-in-CI case direct fetch can't. Escalates to stealth_mode=true
  // (10cr) when the plain tier 400s — Scrapingdog's own error body on a
  // WAF-protected host explicitly recommends that (task #203 reopen:
  // westendtheatre.com wp-json). Respects the same budget/quota guards as
  // every other SD caller so an actual account exhaustion or per-run budget
  // still routes past SD to ScrapingBee/Bright Data below instead of retrying.
  if (USE_SCRAPINGDOG && SCRAPINGDOG_API_KEY && !_scraperStats.sdBudgetExceeded && !_sdQuotaExceeded && !skips.has('scrapingdog')) {
    let sdStealthEligible = false;
    // A caps/breaker decline of the first call is no evidence the tier is dead
    // on this host (stealth only runs after a real plain-tier 400).
    let sdSkipped = false;
    const sdOnSkip = () => { sdSkipped = true; };
    try {
      const raw = await fetchWithScrapingdog(url, { ...options, renderJs: false, throwOn400: true, onSkip: sdOnSkip });
      if (raw && raw.content) {
        return won('scrapingdog', JSON.parse(raw.content));
      }
    } catch (err) {
      if (err.sdStatus === 400) {
        sdStealthEligible = true;
        console.log('  fetchJSON Scrapingdog plain tier 400\'d — escalating to stealth_mode=true');
      } else {
        console.log(`  fetchJSON Scrapingdog failed: ${err.message}`);
      }
    }
    if (sdStealthEligible && !_scraperStats.sdBudgetExceeded && !_sdQuotaExceeded) {
      try {
        const raw = await fetchWithScrapingdog(url, { ...options, renderJs: false, stealthMode: true });
        if (raw && raw.content) {
          return won('scrapingdog', JSON.parse(raw.content));
        }
      } catch (err) {
        console.log(`  fetchJSON Scrapingdog stealth_mode failed: ${err.message}`);
      }
    }
    outcomes.push({ tier: 'scrapingdog', attempted: !sdSkipped, ok: false });
  }

  // Last resort: ScrapingBee (render_js=false = 1 credit)
  if (!require('./sb-switch').isScrapingBeeOff() && SCRAPINGBEE_KEY && !_sbCreditsLow && !_scraperStats.sbBudgetExceeded && !_scrapingBeePageExhausted && !skipSbAggregator(url) && !skips.has('scrapingbee') && sbHostCooldown.consult(url).allowed) {
    const startedAt = Date.now();
    try {
      const apiUrl = `https://app.scrapingbee.com/api/v1/?api_key=${SCRAPINGBEE_KEY}&url=${encodeURIComponent(url)}&render_js=false`;
      const response = await new Promise((resolve, reject) => {
        const req = https.get(apiUrl, { timeout: 45000 }, (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('error', reject); // BRO-7758: dropped mid-body, 'end' never comes
          res.on('end', () => {
            if (res.statusCode === 200) resolve(data);
            else {
              const err = new Error(`ScrapingBee HTTP ${res.statusCode}`);
              err.statusCode = res.statusCode;
              reject(err);
            }
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('ScrapingBee request timeout')); });
      });
      _scraperStats.sbRequests++;
      _scraperStats.sbCredits += creditsFor('sb', 'page'); // render_js=false
      sbHostCooldown.record(url, true);
      recordSbCall({ url, fn: 'json', success: true, status: 200, credits: creditsFor('sb', 'page'), elapsed_ms: Date.now() - startedAt });
      return won('scrapingbee', JSON.parse(response));
    } catch (err) {
      outcomes.push({ tier: 'scrapingbee', attempted: true, ok: false });
      sbHostCooldown.record(url, false);
      recordSbCall({ url, fn: 'json', success: false, status: (err.message || 'error').slice(0, 80), credits: creditsFor('sb', 'page'), elapsed_ms: Date.now() - startedAt });
      console.log(`  fetchJSON ScrapingBee failed: ${err.message}`);
      if ([401, 403, 429].includes(err.statusCode)) {
        _scrapingBeePageExhausted = true;
        console.warn(`  ⚠️  ScrapingBee disabled for the rest of this process (HTTP ${err.statusCode})`);
      }
    }
  }

  // Final tier: Bright Data (format=raw returns the endpoint's raw JSON body
  // directly, no HTML wrapper to strip). Strongest unblocker, tried last
  // because it's the most expensive (~$1.50/1k vs SD's $0.09-0.45/1k) — but
  // without it, SB exhaustion + SD's daily-pace guard left JSON endpoints with
  // nothing left to try (task #203 reopen, scrape-westendtheatre.yml run
  // 30056408665: direct 403, SD 400, SB 401-exhausted-until-2026-08-05 → 0 posts).
  if (BRIGHTDATA_TOKEN && !skips.has('brightdata')) {
    const raw = await fetchWithBrightData(url);
    if (raw && raw.content && isProviderChallengeJson(raw.content)) {
      // BRO-7612: Bright Data's own challenge_required error is not the API's JSON.
      console.log('  fetchJSON Bright Data returned a bot-challenge error, not the payload');
    } else if (raw && raw.content) {
      try {
        return won('brightdata', JSON.parse(raw.content));
      } catch (err) {
        console.log(`  fetchJSON Bright Data returned non-JSON: ${err.message}`);
      }
    }
  }

  throw new Error(`fetchJSON: all methods failed for ${url}`);
}

// --- Homepage title detection ---
// High-risk outlets that return their homepage with HTTP 200 when an article URL fails.
// Pattern: title starts with the site name followed by punctuation or "Latest News" etc.
const HOMEPAGE_TITLE_RE = /^BroadwayWorld:|^The Wall Street Journal\s*$|^The New York Sun\s*$|^Playbill\s*[-|]|^TimeOut\s*[-|]/i;

// Host-scoped trailing-ID extractors for verifyFetchedUrl's post_id_match check
// (task #6 Variety, BRO-151 ft.com). Hoisted to module scope — these are static
// and were previously rebuilt on every verifyFetchedUrl() call.
//
// `exactActual`: when true, the ACTUAL (modern/canonical) segment must be
// nothing but the extracted ID — ft.com's real /content/<uuid> paths are
// always bare, so requiring an exact match there (while still tolerating
// cruft like `,Authorised=false.html` on the legacy/expected side) rules out
// a hypothetical future suffixed variant, e.g. /content/<uuid>-related,
// matching on a shared ID prefix (adversarial review finding, BRO-151).
// Variety's end-anchored digit ID is a suffix of a full slug on both sides,
// so it must stay exempt from this constraint.
const UK_ARTICLE_ID = Object.freeze({
  extract: (s) => { const m = s && s.replace(/\.html?$/i, '').match(/-([ab]?\d{6,})$/i); return m && m[1].toLowerCase(); },
  exactActual: false,
});
const TRAILING_ID_EXTRACTORS = {
  'variety.com': {
    extract: (s) => { const m = s && s.match(/(\d{6,})$/); return m && m[1]; },
    exactActual: false,
  },
  'ft.com': {
    extract: (s) => {
      const m = s && s.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      return m && m[1].toLowerCase();
    },
    exactActual: true,
  },
  // BRO-9259: Evening Standard and Independent article URLs end in a CMS-unique
  // id (`-a3233866.html`, `-b1303233.html`, legacy `-10089433.html`). The site
  // moves articles between sections and re-slugs them (/goingout/theatre/...
  // rocknroll-a3233866.html -> /culture/theatre/...rock-n-roll-a3233866.html),
  // which failed url_mismatch on every free and paid fetch. Audit of
  // url-mismatch-suspects.json: the same-id pairs were all the same article;
  // the two different-id pairs (a different story) stay rejected.
  'standard.co.uk': UK_ARTICLE_ID,
  'independent.co.uk': UK_ARTICLE_ID,
  'the-independent.com': UK_ARTICLE_ID,
  // BRO-7504: ibdb.com/broadway-production/<slug>-<production id>. IBDB re-spells the slug (romance--romance-4505 ->
  // romance-romance-4505) and redirects, so the stored link failed on every provider, every day, and that show's cast
  // could never be read. Same directory required: show, person and production ids are separate number series.
  'ibdb.com': {
    extract: (s) => { const m = s && s.match(/-(\d{3,})$/); return m && m[1]; },
    exactActual: false,
    sameDir: true,
  },
};

// BRO-151: show-score.com re-categorizes shows across market/venue-type
// directories (broadway-shows ↔ off-broadway-shows ↔ off-off-broadway-shows
// ↔ uk/london/{west-end,off-west-end}-shows) while keeping the show's own
// slug stable. Unlike the generic suffix_redirect check (same host, same
// parent directory, word-boundary suffix), this drops the parent-directory
// requirement entirely — so it intentionally requires an EXACT final-segment
// match rather than a word-boundary suffix match: two independent adversarial
// reviews (BRO-151) flagged that a word-boundary allowance here (e.g.
// requested .../bull matching actual .../bull-2) has no directory constraint
// backing it up, unlike suffix_redirect, and show-score's slugs are
// human-readable titles (not opaque IDs), so a same-titled-but-different
// production (a revival, a transfer) could collide. Exact match gives up the
// small number of suspects where show-score also appends a suffix (e.g.
// "-offline-productions") but eliminates that false-accept class entirely.
// BRO-9259: chicagoreader.com (WordPress, slugs unique per post) re-files the
// same post across /arts-culture/... and /performing-arts/theater/... sections.
// BRO-10289: culturesauce.com dropped the date directories, whatsonstage.com re-files
// /reviews/ as /news/ (its slugs end in the article id), inews.co.uk adds a section
// (same id-bearing slugs). 53 logged refusals, all the same article.
const CATEGORY_DRIFT_HOSTS = new Set(['show-score.com', 'chicagoreader.com', 'culturesauce.com', 'whatsonstage.com', 'inews.co.uk']);

// BRO-3501: nypost.com's pre-2013 CMS URLs (/p/entertainment/theater/<slug>_<22-char
// opaque id>) are 301-redirected BY NYPOST ITSELF to a dated article
// (/YYYY/MM/DD/<new-slug>/) whose slug often shares nothing with the old one
// (gotta_hand_it_to_him -> christopher-walken-the-best-part-of-a-behanding-in),
// so no slug comparison can work. The safety is the server's id-keyed redirect:
// checked by hand 2026-10-11, a mangled or made-up id 301s to a lowercased /p/
// path that 404s, never to a dated article. Audit of url-mismatch-suspects.json:
// 72 of 73 NY Post suspects match; the 73rd (modern URL -> /contributor-content)
// stays rejected. Before this, every legacy review failed url_mismatch after two
// paid fetches, every week, in recollect-for-scores.
const LEGACY_ID_REDIRECTS = {
  'nypost.com': {
    expected: /^\/p\/(?:entertainment\/)?(?:theater\/)?(?:reviews\/)?[a-z0-9_]+_[A-Za-z0-9]{22}\/?$/,
    actual: /^\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+\/?$/,
  },
  // BRO-9259: nydailynews.com legacy `...-article-1.NNNNNNN` urls 301 to a dated
  // /YYYY/MM/DD/<new-slug>/ article. Same id-keyed safety as nypost: checked
  // 2026-12-12, a made-up id (article-1.9999999, or a real slug with a wrong
  // id) returns 404, never a dated article. 32 gap-recovery refetches failed on
  // this in one batch.
  'nydailynews.com': {
    expected: /^\/[a-z0-9/-]*-article-1\.\d{5,}\/?$/,
    actual: /^\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+\/?$/,
  },
};

/**
 * WordPress-style ?p=N of a URL, or null. Not when the path is an article slug itself (/reviews/bat-boy?p=1): there the
 * path identifies the page and p is a page number.
 */
function _postShortlinkId(u) {
  try {
    const { pathname, searchParams } = new URL(u);
    const p = searchParams.get('p') || '';
    return /^\d+$/.test(p) && !/-[^/]*\/?$/.test(pathname) ? p : null;
  } catch { return null; }
}

/** An article URL that ended on a site's home page (an old domain redirecting everything, or a removed page). */
function isHomePageLanding(expectedUrl, landedUrl) {
  try {
    const isHome = (u) => { const p = new URL(u); return p.pathname.replace(/\/+$/, '') === '' && !_postShortlinkId(u); };
    return isHome(landedUrl) && !isHome(expectedUrl);
  } catch { return false; }
}

/**
 * BRO-10289: decide a ?p=N request. Host and path alone cannot (every post on the site shares them), so the page must
 * name either the same ?p=N or a permalink on the same site. `finalUrl` is optional (the paid providers do not report it); one
 * that is still the requested ?p=N says nothing about a redirect (metroweekly.com serves the post without redirecting).
 * Live shapes checked 2026-12-31: nystagereview.com redirects but keeps ?p=N as canonical; offoffonline.com and
 * careypurcell.com answer dead ?p=N links with their home page, which must stay refused.
 */
function _verifyPostShortlink(expectedUrl, actualUrl, finalUrl) {
  const requested = new URL(expectedUrl);
  // Only absolute and root-relative values resolve: a bare "#top" or "home" resolved against the request would look like
  // the same post or a permalink on any page (BRO-151). Anything else counts as no canonical.
  const parse = (u) => { try { return u && /^(https?:\/\/|\/)/i.test(u) ? new URL(u, expectedUrl) : null; } catch { return null; } };
  const host = (u) => u.hostname.toLowerCase().replace(/^www\./, '');
  const pathOf = (u) => { const p = u.pathname.replace(/\/$/, ''); try { return decodeURIComponent(p); } catch { return p; } };
  const sameSite = (u, v) => domainMatchesExpected(host(u), host(v)); // subdomains and registered aliases of the outlet
  const samePost = (u) => sameSite(requested, u) && pathOf(u) === pathOf(requested) && u.searchParams.get('p') === requested.searchParams.get('p');
  // A removed post answered with /about or /category/theatre is not the article. Refused by name, not by slug shape: real
  // permalinks can be one word.
  const articlePath = (u) => !/^\/(category|categories|tags?|author|search|page|section|topics?)(\/|$)|^\/(about(-us)?|contact(-us)?|archives?|reviews)$/i.test(pathOf(u));
  const permalink = (u) => sameSite(requested, u) && pathOf(u) !== '' && articlePath(u) && pathOf(u) !== pathOf(requested) && !u.searchParams.has('p');
  // A script page (post.cfm?p=N) may name itself without the query; that passed before and says nothing either way.
  const bareScript = (u) => sameSite(requested, u) && /\.(cfm|php|aspx?)$/i.test(pathOf(u)) && pathOf(u) === pathOf(requested) && !u.searchParams.has('p');

  const actual = parse(actualUrl);
  const landed = parse(finalUrl);
  const moved = landed && !samePost(landed) ? landed : null;
  const refused = { verified: false, reason: 'url_mismatch', actual: actualUrl || finalUrl };
  const redirectTo = (u) => ({ verified: true, reason: 'post_shortlink_redirect', resolvedUrl: u.href });

  if (!actual) {
    if (!moved) return { verified: true, reason: 'no_canonical' };
    return permalink(moved) ? redirectTo(moved) : refused;
  }
  if (samePost(actual)) {
    if (!moved) return { verified: true };
    return permalink(moved) ? redirectTo(moved) : refused; // the page names this post but the fetch ended somewhere else
  }
  if (bareScript(actual) && !moved) return { verified: true };
  if (!permalink(actual)) return refused;
  if (moved && (!sameSite(moved, actual) || pathOf(moved) !== pathOf(actual))) return refused;
  return redirectTo(actual);
}

/**
 * Verify that fetched HTML actually corresponds to the requested URL.
 * Detects Cloudflare redirects, homepage returns, and canonical URL mismatches.
 *
 * @param {string} html - The fetched HTML content
 * @param {string} expectedUrl - The URL that was requested
 *   Exact listing URLs in SAME_HOST_INDEX_REDIRECTS may canonicalise to another
 *   path on the same host; every other same-host path change is a mismatch.
 * @param {string} [finalUrl] - Where the fetch landed, when the provider reports it (used for ?p=N links only)
 * @returns {{ verified: boolean, reason?: string, actual?: string, resolvedUrl?: string }} resolvedUrl: the article's
 *   new address when the site moved it
 */
function verifyFetchedUrl(html, expectedUrl, finalUrl) {
  if (!html || !expectedUrl) return { verified: false, reason: 'missing_input' };
  // BRO-5874: a pinned Wayback snapshot is verified against the page it archived, not archive.org.
  expectedUrl = require('./archive-snapshot-url').unwrapArchiveSnapshotUrl(expectedUrl);
  if (finalUrl) finalUrl = require('./archive-snapshot-url').unwrapArchiveSnapshotUrl(finalUrl);

  // 1. Homepage title detection — high-risk outlets return homepage with 200
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const pageTitle = titleMatch ? titleMatch[1].trim() : '';
  if (pageTitle && HOMEPAGE_TITLE_RE.test(pageTitle)) {
    // Only flag if we requested an article URL (not root or /article)
    try {
      const { pathname } = new URL(expectedUrl);
      if ((pathname && pathname.length > 1) || _postShortlinkId(expectedUrl)) {
        return { verified: false, reason: 'title_matches_homepage', actual: pageTitle };
      }
    } catch { /* invalid URL, fall through */ }
  }

  // 2. Canonical URL check — most CMS-powered pages include <link rel="canonical">
  const canonicalMatch = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
    || html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  const ogUrlMatch = html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i)
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i);

  let actualUrl = (canonicalMatch && canonicalMatch[1]) || (ogUrlMatch && ogUrlMatch[1]) || null;
  // BRO-7504: ibdb.com prints its canonical with no scheme ("www.ibdb.com/broadway-production/..."). new URL() throws on
  // that, so none of the same-host rules below ever ran for it.
  if (actualUrl && /^www\.[a-z0-9.-]+\.[a-z]{2,}\//i.test(actualUrl)) actualUrl = `https://${actualUrl}`;
  if (_postShortlinkId(expectedUrl)) {
    // WordPress escapes the & of ?post_type=x&#038;p=N in its canonical.
    const named = actualUrl && require('./review-url-entity-decode').decodeUrlEntities(stripInvisibleUnicode(actualUrl));
    return _verifyPostShortlink(expectedUrl, named, finalUrl);
  }

  // No canonical/og:url — can't verify, but can't disprove either. Pass through.
  // Only homepage-title detection (above) and explicit URL mismatch (below) should block.
  if (!actualUrl) return { verified: true, reason: 'no_canonical' };

  // Strip invisible/bidi Unicode (zero-width spaces, LTR/RTL marks, BOM) that
  // some sites (e.g. theatre.reviews) inject into canonical URLs, and NFC-normalize
  // so visually-identical URLs with different codepoint decompositions compare equal.
  // Confirmed 2026-07-30: theatre.reviews canonical URLs carry a trailing U+200E
  // (LEFT-TO-RIGHT MARK) that byte-for-byte differs from the requested URL despite
  // being visually and semantically identical — 1,412 wasted provider escalations.
  function stripInvisibleUnicode(u) {
    return u.normalize('NFC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, '');
  }

  // Normalize both URLs to hostname + pathname (drop scheme, query string, and hash).
  // Canonical URLs from <link rel="canonical"> are query-free by convention, so comparing
  // anything beyond host+path causes false mismatches whenever the request URL carries:
  //   - tracking params (utm_*, fbclid, gclid, SocialFlow, ref, etc.)
  //   - HTML-encoded `&amp;utm_*` keys that don't match the utm_ strip list
  //   - http:// vs https:// (e.g. old NYPost URLs stored as http but canonicalized to https)
  //   - invisible/bidi Unicode marks (see stripInvisibleUnicode above)
  // Path-only comparison is robust: none of these change the article served.
  //
  // Second arg to `new URL()` resolves relative canonical/og:url values (legal
  // per the HTML spec, resolved against the page's own URL absent a <base>
  // tag) — e.g. todaytix.com's og:url is a bare `/nyc/shows/<id>-<slug>?...`
  // path with no scheme/host. Without a base, `new URL()` throws and the catch
  // branch compared the raw relative string against a full hostname+path,
  // guaranteeing a false url_mismatch even when the path matched exactly.
  //
  // Base resolution is deliberately restricted to unambiguous ROOT-RELATIVE
  // paths (`/foo`, not `//foo`, `?foo`, `#foo`, or `foo`) — a query-only or
  // fragment-only reference resolved against a base silently INHERITS the
  // base's path, which would make a page with a vacuous/malformed canonical
  // tag falsely verify against whatever we requested (adversarial review
  // finding, BRO-151). Root-relative is the only shape confirmed in the wild.
  const ROOT_RELATIVE_RE = /^\/[^/]/;
  function normalizeForVerify(u) {
    const cleaned = stripInvisibleUnicode(u);
    const base = ROOT_RELATIVE_RE.test(cleaned) ? expectedUrl : undefined;
    try {
      const parsed = new URL(cleaned, base);
      // Percent-encoding hex case is not significant (%e2 === %E2) and an encoded
      // path equals its decoded form: thepegreview.com's canonical carries
      // lowercase %e2%98%85 while the requested URL has %E2%98%85 (BRO-5514).
      let path = parsed.pathname;
      try { path = decodeURIComponent(path); } catch { /* malformed escape: keep raw */ }
      return parsed.hostname.toLowerCase() + path.replace(/\/$/, '');
    } catch { return cleaned.toLowerCase().replace(/\/$/, ''); }
  }

  const normExpected = normalizeForVerify(expectedUrl);
  const normActual = normalizeForVerify(actualUrl);

  // BRO-10289: the same article moved under a city (BroadwayWorld, either way) or to a sister paper (Embarcadero Media).
  // Limited to the outlets seen doing it; the article slug (or the whole path) must be unchanged.
  {
    const noWww = (norm) => norm.replace(/^www\./, '');
    const target = stripInvisibleUnicode(actualUrl);
    const moved = (reason) => ({ verified: true, reason, resolvedUrl: new URL(/^(?:https?:|\/)/i.test(target) ? target : `https://${target}`, expectedUrl).href });
    const bwwSlug = (norm) => (/^broadwayworld\.com\/(?:[a-z-]+\/)?article\/([^/]+)$/i.exec(noWww(norm)) || [])[1];
    const slug = bwwSlug(normExpected);
    if (slug && normExpected !== normActual && slug.toLowerCase() === (bwwSlug(normActual) || '').toLowerCase()) return moved('city_article_redirect');
    const sisterPath = (norm) => (/^(?:paloaltoonline|almanacnews)\.com(\/.+)$/.exec(noWww(norm)) || [])[1];
    const paper = sisterPath(normExpected);
    if (paper && noWww(normExpected) !== noWww(normActual)) {
      if (paper === sisterPath(normActual)) return moved('sister_article_redirect');
      // The registry lists the two as one outlet, so without this the alias rule below would accept any page of the other.
      const host = (norm) => noWww(norm).split('/')[0];
      if (host(normExpected) !== host(normActual) && /^(?:paloaltoonline|almanacnews)\.com$/.test(host(normActual))) return { verified: false, reason: 'url_mismatch', actual: actualUrl };
    }
  }

  if (normExpected === normActual) return { verified: true };

  // The List's canonical removes the legacy numeric suffix, keeping the news path.
  {
    const list = /^(?:www\.)?list\.co\.uk(\/news\/[a-z0-9-]+)-\d+$/i.exec(normExpected);
    const canonical = /^(?:www\.)?list\.co\.uk(\/news\/[a-z0-9-]+)$/i.exec(normActual);
    if (list && canonical && list[1] === canonical[1]) return { verified: true, reason: 'list_canonical_id' };
  }

  // The 100 Word Review's Squarespace origin and custom domain name the same
  // article only when their paths agree. Check before the general alias rule.
  {
    const publisher = /^(?:www\.)?the100wordreview\.com(\/.+)$/i;
    const origin = /^synthesizer-accordion-e2w3\.squarespace\.com(\/.+)$/i;
    const e = publisher.exec(normExpected) || origin.exec(normExpected);
    const a = publisher.exec(normActual) || origin.exec(normActual);
    if (e && a && ((publisher.test(normExpected) && origin.test(normActual)) || (origin.test(normExpected) && publisher.test(normActual)))) {
      return e[1] === a[1] ? { verified: true, reason: 'publisher_origin_alias' } : { verified: false, reason: 'url_mismatch', actual: actualUrl };
    }
  }

  // BRO-8455 item 2: Stage West serves /theatre-reviews/<slug> with og:url /2/post/YYYY/MM/<slug>.html (its old
  // blog address for the same page). Every provider rejected the page as url_mismatch, so all 17 in-window
  // reviews were stored as scraper_timeout stubs. The slug must match exactly.
  {
    const sw = /^(?:www\.)?davidcoddon\.com\/theatre-reviews\/([a-z0-9-]+)$/i.exec(normExpected);
    const sa = /^(?:www\.)?davidcoddon\.com\/\d+\/post\/\d{4}\/\d{2}\/([a-z0-9-]+?)(?:\.html)?$/i.exec(normActual);
    if (sw && sa && sw[1].toLowerCase() === sa[1].toLowerCase()) return { verified: true, reason: 'stage_west_blog_alias' };
  }

  // BRO-9525: the Mail+ e-edition is served at newspaper.dailymail.com but some
  // articles name www.mailplus.co.uk (its other address) as canonical/og:url.
  // Same article only when the path is identical.
  {
    const EDITION = /^(?:newspaper\.dailymail\.com|(?:www\.)?mailplus\.co\.uk)\//i;
    if (EDITION.test(normExpected) && EDITION.test(normActual)
      && normExpected.replace(EDITION, '/').toLowerCase() === normActual.replace(EDITION, '/').toLowerCase()) {
      return { verified: true, reason: 'mailplus_edition_alias' };
    }
  }

  // BRO-7756: every Newsquest masthead serves every group article and names the
  // originating paper as canonical (london-now.co.uk -> hamhigh.co.uk). Same article
  // only when the article id matches. Not a DOMAIN_ALIAS_GROUPS entry: SERP host
  // checks read those, and would file an Argus review as the Daily Echo's.
  {
    const { newsquestArticleId } = require('./syndication-canonical');
    const id = newsquestArticleId(expectedUrl);
    if (id && id === newsquestArticleId(actualUrl)) return { verified: true, reason: 'newsquest_sister_site' };
  }

  // Allow if actual is a subdomain/alias of expected (e.g., amp. prefix) but only
  // when the domains actually differ — same-domain path differences are still mismatches.
  try {
    const expHost = new URL(stripInvisibleUnicode(expectedUrl)).hostname.replace(/^www\./, '');
    const actHost = new URL(stripInvisibleUnicode(actualUrl)).hostname.replace(/^www\./, '');
    if (expHost !== actHost) {
      // BRO-10289: an old domain that redirects every article to the new domain's home page (thehollywoodtimes.today ->
      // hollywoodtimes.net/) is an alias, but the home page is not the article: four reviews were stored with its text.
      if (isHomePageLanding(expectedUrl, stripInvisibleUnicode(actualUrl))) return { verified: false, reason: 'url_mismatch', actual: actualUrl };
      // Different domains: allow subdomain relationships and known alias groups
      if (actHost.endsWith('.' + expHost) || expHost.endsWith('.' + actHost)) {
        return { verified: true };
      }
      if (domainMatchesExpected(expHost, actHost)) return { verified: true };
    } else {
      if (_isSameHostIndexRedirect(expectedUrl)) {
        return { verified: true, reason: 'same_host_redirect' };
      }
      // Same host: tolerate a path-suffix redirect, where the CMS resolves a short/
      // partial slug to its full canonical article (e.g. didtheylikeit.com resolves
      // /shows/the-gin-game/ to /shows/the-gin-game-review/). Requires same directory
      // depth AND the actual last segment to extend the expected last segment AT A
      // WORD BOUNDARY (next char is '-', '_', '.', or end-of-string) — this rejects
      // unrelated pages nested under a different path, AND rejects a bare substring
      // match against a different show sharing a prefix (e.g. requested /shows/proof/
      // must NOT verify against actual /shows/proofs/ or /shows/proof-2/, both of
      // which could be a genuinely different production). Confirmed 2026-07-30:
      // didtheylikeit.com accounts for 4,889 of these, ~67% of its Bright Data spend.
      const expSegments = new URL(stripInvisibleUnicode(expectedUrl)).pathname.replace(/\/$/, '').split('/');
      const actSegments = new URL(stripInvisibleUnicode(actualUrl)).pathname.replace(/\/$/, '').split('/');
      const expLast = expSegments.pop();
      const actLast = actSegments.pop();
      // Before the word-boundary rule below: "foo-4505" and "foo-4505-9999" are two productions, whatever the slug says.
      const strictId = TRAILING_ID_EXTRACTORS[expHost];
      if (strictId && strictId.sameDir && strictId.extract(expLast) && strictId.extract(expLast) !== strictId.extract(actLast)) {
        return { verified: false, reason: 'url_mismatch', actual: actualUrl };
      }
      if (expLast && expSegments.join('/') === actSegments.join('/') && actLast.startsWith(expLast)) {
        const nextChar = actLast.charAt(expLast.length);
        if (nextChar === '' || /[-_.]/.test(nextChar)) {
          return { verified: true, reason: 'suffix_redirect' };
        }
      }

      // Trailing numeric post-ID match (task #6, Variety): permalink schemes
      // vary by category/era but the numeric post ID embedded at the end of
      // the last path segment stays constant for the same article — e.g.
      // variety.com/2026/tv/reviews/...-1236685975/ vs its own canonical tag
      // .../legit/reviews/...-1236685975/ (Variety's canonical and og:url tags
      // disagree on which category slug "wins" for the same post), or a
      // legacy variety.com/review/VE1117947963 vs modern
      // /2012/legit/reviews/the-producers-1117947963/. Directory depth is
      // irrelevant here (legacy URLs use a totally different structure), so
      // this runs independent of the suffix_redirect depth check above.
      //
      // Host-scoped deliberately (unlike suffix_redirect above, which is safe
      // on any host because it requires a word-boundary AND matching parent
      // directory): a bare trailing-digit-run match is NOT safe generically.
      // BroadwayWorld's Review-Roundup-<SHOW>-<MMDDYYYY> URLs (see the
      // title_matches_homepage fixture below) carry an 8-digit date suffix,
      // so two different shows' roundups published on the same date would
      // false-match under this rule with no host restriction — confirmed in
      // review. Only allowlist hosts verified to use a CMS-unique numeric
      // post ID (not a date/index) in this position.
      //
      // BRO-151: audited the top hosts in url-mismatch-suspects.json for the
      // same class of bug. ft.com's legacy /cms/s/<n>/<uuid>.html permalinks
      // (pre-2016) redirect to a totally different /content/<uuid> structure
      // — the FT.com content UUID is embedded at the START of the legacy
      // segment (sometimes followed by `,Authorised=false.html` cruft). 17
      // live suspects (all same-article) confirmed this is safe to allowlist.
      // See TRAILING_ID_EXTRACTORS (module scope, above) for extractor defs.
      const idCfg = TRAILING_ID_EXTRACTORS[expHost];
      if (idCfg) {
        const expId = idCfg.extract(expLast);
        const actId = idCfg.extract(actLast);
        const actualIsBareId = !idCfg.exactActual || (actLast && actLast.toLowerCase() === actId);
        const dirOk = !idCfg.sameDir || expSegments.join('/') === actSegments.join('/');
        if (expId && actId && expId === actId && actualIsBareId && dirOk) {
          return { verified: true, reason: 'post_id_match' };
        }
      }

      // BRO-151: show-score.com re-categorizes shows across market/venue-type
      // directories (broadway-shows ↔ off-broadway-shows ↔ off-off-broadway-shows
      // ↔ uk/london/{west-end,off-west-end}-shows) while keeping the show's own
      // slug stable — the suffix_redirect check above requires matching parent
      // directories, which fails here because the ENTIRE directory changes, not
      // just the final segment. See CATEGORY_DRIFT_HOSTS (module scope, above)
      // for why this requires an EXACT slug match rather than a word-boundary
      // suffix match. 29 of 30 live suspects confirmed safe under exact match
      // (the 30th, a show-score-appended "-offline-productions" suffix, is
      // deliberately left unmatched — see comment above).
      if (CATEGORY_DRIFT_HOSTS.has(expHost) && expLast && actLast && expLast === actLast) {
        return { verified: true, reason: 'category_redirect' };
      }

      // BRO-3501: legacy opaque-id URL redirected to a dated article. See
      // LEGACY_ID_REDIRECTS (module scope, above). Paths only: query strings and
      // #ixzz fragments on the legacy URL are ignored.
      const legacyCfg = LEGACY_ID_REDIRECTS[expHost];
      if (legacyCfg
        && legacyCfg.expected.test(new URL(stripInvisibleUnicode(expectedUrl)).pathname)
        && legacyCfg.actual.test(new URL(stripInvisibleUnicode(actualUrl)).pathname)) {
        return { verified: true, reason: 'legacy_id_redirect' };
      }
    }
  } catch { /* fall through */ }

  return { verified: false, reason: 'url_mismatch', actual: actualUrl };
}

// --- Audit log for url_mismatch rejections ---
// When verifyFetchedUrl rejects due to a canonical URL redirect (e.g. Variety's
// /legit/reviews/ → /film/awards/ path for Joe Turner 2009), the scraper correctly
// refuses the wrong-path response and falls over to the next provider. But canonical
// redirects ARE sometimes legitimate (CMS restructuring), so we record each rejection
// here for human review. A human can then decide which are safe to allowlist.
// The rejection behavior itself is NOT changed — this is purely telemetry.
// SCRAPER_URL_MISMATCH_AUDIT_PATH override (task #1662): lets tests point
// recordUrlMismatch() at a throwaway fixture instead of racing CI/parallel
// sessions on the real tracked data/audit/url-mismatch-suspects.json.
const URL_MISMATCH_AUDIT_PATH = process.env.SCRAPER_URL_MISMATCH_AUDIT_PATH
  || path.join(__dirname, '..', '..', 'data', 'audit', 'url-mismatch-suspects.json');
const URL_MISMATCH_MAX_ENTRIES = 10000;

/**
 * Append a url_mismatch rejection record to data/audit/url-mismatch-suspects.json.
 * File is a JSON array; created if missing. Capped at URL_MISMATCH_MAX_ENTRIES (oldest dropped).
 * Never throws — audit failures must not crash the scrape.
 *
 * @param {string} requestedUrl - The URL that was requested
 * @param {string} actualUrl - The canonical/og:url found in the fetched HTML
 * @param {string} source - Which fetch tier returned the mismatch (e.g. 'Bright Data')
 * @param {string} hostname - Hostname of the requested URL (for quick filtering)
 */
// BRO-6089: URL for which at least one provider answered with a different page during the latest fetchPage call. Lets a
// caller tell "this page is gone or moved" from "the providers are down".
let _lastUrlMismatchUrl = null;

function recordUrlMismatch(requestedUrl, actualUrl, source, hostname) {
  try {
    fs.mkdirSync(path.dirname(URL_MISMATCH_AUDIT_PATH), { recursive: true });
    let entries = [];
    try {
      const raw = fs.readFileSync(URL_MISMATCH_AUDIT_PATH, 'utf8');
      entries = JSON.parse(raw);
      if (!Array.isArray(entries)) {
        console.warn('[scraper] url-mismatch-suspects.json is not an array — resetting');
        entries = [];
      }
    } catch (readErr) {
      if (readErr.code !== 'ENOENT') {
        console.warn('[scraper] Could not read url-mismatch-suspects.json:', readErr.message);
      }
      entries = [];
    }
    entries.push({
      requestedUrl,
      actualUrl,
      fetchedAt: new Date().toISOString(),
      source,
      hostname,
    });
    if (entries.length > URL_MISMATCH_MAX_ENTRIES) {
      entries = entries.slice(entries.length - URL_MISMATCH_MAX_ENTRIES);
    }
    fs.writeFileSync(URL_MISMATCH_AUDIT_PATH, JSON.stringify(entries, null, 2));
  } catch (err) {
    console.warn('[scraper] Failed to record url_mismatch audit entry:', err.message);
  }
}

module.exports = {
  URL_MISMATCH_AUDIT_PATH,
  isHomePageLanding,
  effectiveDomainSkips,
  isTransparentTargetStatus,
  fetchPage,
  pageChainOrder,
  freeTiersForUrl,
  CF_MANAGED_HOSTS,
  paidTierAvailable,
  paidTierSkipReason,
  _providerPassthroughParams,
  fetchJSON,
  fetchWithCookiesPlain,
  fetchWithBrightData,
  fetchWithScrapingBee,
  fetchWithScrapingdog,
  fetchScrapingdogYouTube,
  fetchWithPlaywright,
  playwrightPageOptions,
  raceTierAgainstDeadline,
  PLAYWRIGHT_TIER_DEADLINE_MS,
  PLAYWRIGHT_IDLE_CLOSE_MS,
  __setChromiumForTest,
  __resetRunMemoForTest,
  isChallengeOrGarbage: _isChallengeOrGarbage,
  isPlaywrightFirstDomain: _isPlaywrightFirstDomain,
  isProviderChallengeJson,
  isNearEmptyHtmlShell,
  isTollbitGate,
  cleanup,
  domainMatchesExpected,
  setRegistryDomainAliases,
  DOMAIN_ALIAS_GROUPS,
  checkScrapingBeeCredits,
  checkScrapingdogQuotaOnce: _checkScrapingdogQuotaOnce,
  getScraperStats,
  isPlaywrightMissingBrowserError,
  verifyFetchedUrl,
  SAME_HOST_INDEX_REDIRECTS,
  NEVER_IDLE_DOMAINS,
  playwrightNavigationPlan,
  PLAYWRIGHT_SETTLE_MS,
  settleAfterNavigation,
  recordUrlMismatch,
  wasUrlMismatch: (u) => _lastUrlMismatchUrl === require('./review-url-entity-decode').decodeUrlEntities(unwrapRedirectUrl(u)),
  unwrapRedirectUrl,
  get sbCreditsLow() { return _sbCreditsLow; },
  get sdQuotaExceeded() { return _sdQuotaExceeded; },
  get scrapingBeePageExhausted() { return _scrapingBeePageExhausted; },
};
