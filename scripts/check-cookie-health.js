#!/usr/bin/env node
/**
 * Cookie Health Check — 3-Layer Verification
 *
 * Layer 1: Structure — cookie file/env var exists, valid JSON, non-empty array
 * Layer 2: Auth expiry — checks specific auth cookies per critical outlet, general health for others
 * Layer 3: Live access — ScrapingBee test with cookies forwarded (opt-in, costs ~175 credits)
 *
 * Schedule: Daily (BRO-7757) via check-cookie-health.yml
 *
 * Usage:
 *   node scripts/check-cookie-health.js                  # Layers 1+2 only (free)
 *   LIVE_CHECK=true node scripts/check-cookie-health.js  # All 3 layers (~175 SB credits)
 *
 * Exit code: 0 = all healthy, 1 = critical failures detected
 */

const https = require('https');
require('./lib/cloud-proxy'); // BRO-6258: ScrapingBee needs the sandbox proxy in cloud
const fs = require('fs');
const { creditsFor } = require('./lib/provider-credits');
const path = require('path');
const { loadCookiesByFileKey, loadCookieMeta, getEnvVarForFileKey, getAllFileKeys, COOKIE_DIR } = require('./lib/cookie-loader');
const { fetchWithCookiesPlain } = require('./lib/fetch-plain');
const { buildCookieHeaderForUrl } = require('./lib/cookie-loader');
const { extractArticleTextFromUrl } = require('./lib/article-extractor');
const { checkWsjOtpFreshness } = require('./lib/wsj-otp-freshness');
const { routeCookieAlerts, redFailures } = require('./lib/cookie-expiry-alert');
const { COOKIE_PROBES, classifyWalledProbe, describeAccountPage } = require('./lib/cookie-probes');
const { RENEW_OUTLETS, renewConfirmedUnix, loadState: loadRenewState } = require('./lib/cookie-renew');
const { recordSbCall, recordBdCall, sbBilledCredits } = require('./lib/provider-telemetry');

// --- Outlet Configuration ---

// Critical outlets: hard paywalls where dead cookies silently degrade collection.
// Each has known auth cookie names (the short-lived tokens that prove subscriber status)
// and a test URL for Layer 3 live access verification.
const CRITICAL_OUTLETS = {
  // BRO-7705: nytimes/wapo/ft use the shared probes (lib/cookie-probes.js)
  // with a no-cookie control. Before, all three passed vacuously: NYT "OK
  // (body 2359)" under a 1500 floor that the anonymous page (~2,900 chars)
  // also clears; FT "OK (163419 chars)" on html size alone, which FT's
  // anonymous "Subscribe to read" page (164,062 chars) also clears; WaPo on
  // html size from a 404ing url.
  nytimes: {
    envVar: 'NYT_COOKIES',
    testUrl: COOKIE_PROBES.nytimes.url,
    authCookies: ['NYT-S', 'nyt-a'],
    minBodyChars: COOKIE_PROBES.nytimes.minBody,
    vacuousControl: true,
    // BRO-7757: ScrapingBee drops the subscriber session (anonymous page ~2.9k chars), so this live check failed
    // every run while Layer 2 read the cookies healthy (2026-11-17 run 44185128282: nytimes 2579 chars,
    // wapo 1168, ft 2312 = the anonymous page; BRO-7717/7718/7719, then again and again). The authoritative
    // live probe is renew-cookies.js (in-browser profile, every 6h on the Mac, emails the owner when a login
    // needs a human). Layer 1+2 stay the CI signal. Same call as thetimes.
    ciLiveUnverifiable: 'no CI route authenticates a NYT session (ScrapingBee serves the logged-out page even with valid cookies). Layer 1+2 are the CI signal; the live probe is node scripts/renew-cookies.js --outlet=nytimes --probe-only',
  },
  wsj: {
    envVar: 'WSJ_COOKIES',
    testUrl: 'https://www.wsj.com/articles/gypsy-review-audra-mcdonalds-turn-on-broadway-ff528df3',
    authCookies: ['sso', 'djcs_route', 'session'],
    // BRO-8813: plain HTTPS gets the teaser (or a 401) with the SAME cookies that pass in a real browser, so the old
    // plain-HTTPS live check filed "re-login" cards (BRO-8270) for healthy cookies. WSJ's live check is the browser
    // auth test its real reader uses (recover-wsj-browser.js --auth-only: installed Chrome + data/cookies/wsj.json).
    // Where that cannot run (the ubuntu CI runner: no installed Chrome, no WSJ profile) the result is unverified,
    // never a card; Layer 1+2 and the WSJ OTP freshness check stay the CI signal.
    liveRoute: 'browser',
    browserProbe: { script: 'recover-wsj-browser.js', args: ['--auth-only'], timeoutMs: 180000 },
    ciLiveUnverifiableBrowser: 'the WSJ live check needs a real logged-in Chrome (plain HTTPS always gets the teaser, BRO-8813); run on the Mac: node scripts/recover-wsj-browser.js --auth-only',
    // BRO-6872: the article body is the signal (a non-subscriber page is still ~600 KB of HTML).
    minBodyChars: 1500,
  },
  newyorker: {
    envVar: 'NEWYORKER_COOKIES',
    testUrl: 'https://www.newyorker.com/magazine/2023/03/20/dolls-house-review-broadway-jessica-chastain',
    authCookies: ['CN_token_access', 'CN_token_id', 'CN_access'],
    proxyBlocked: true, // Condé Nast blocks proxy access — live test unreliable
  },
  wapo: {
    envVar: 'WAPO_COOKIES',
    testUrl: COOKIE_PROBES.wapo.url,
    // wp_ak_signinv2 lapses within days while the session lives on (expired
    // 0.7d on 2026-11-17, walled probe still 6589 vs 309 anon); it raised
    // false "auth expires" warnings. Same names renew-cookies.js schedules on.
    authCookies: RENEW_OUTLETS.wapo.authCookies,
    minBodyChars: COOKIE_PROBES.wapo.minBody,
    vacuousControl: true,
    // BRO-7757: ScrapingBee drops the subscriber session (anonymous page ~1.3k chars), so this live check failed
    // every run while Layer 2 read the cookies healthy (2026-11-17 run 44185128282: nytimes 2579 chars,
    // wapo 1168, ft 2312 = the anonymous page; BRO-7717/7718/7719, then again and again). The authoritative
    // live probe is renew-cookies.js (in-browser profile, every 6h on the Mac, emails the owner when a login
    // needs a human). Layer 1+2 stay the CI signal. Same call as thetimes.
    ciLiveUnverifiable: 'no CI route authenticates a WaPo session (ScrapingBee serves the logged-out page even with valid cookies). Layer 1+2 are the CI signal; the live probe is node scripts/renew-cookies.js --outlet=wapo --probe-only',
  },
  ft: {
    envVar: 'FT_COOKIES',
    testUrl: COOKIE_PROBES.ft.url,
    authCookies: ['FTSession', 'FTSession_s'],
    minBodyChars: COOKIE_PROBES.ft.minBody,
    wallMarker: COOKIE_PROBES.ft.wallMarker,
    vacuousControl: true,
    // BRO-7757: ScrapingBee drops the subscriber session (anonymous page, 2312 chars), so this live check failed
    // every run while Layer 2 read the cookies healthy (2026-11-17 run 44185128282: nytimes 2579 chars,
    // wapo 1168, ft 2312 = the anonymous page; BRO-7717/7718/7719, then again and again). The authoritative
    // live probe is renew-cookies.js (in-browser profile, every 6h on the Mac, emails the owner when a login
    // needs a human). Layer 1+2 stay the CI signal. Same call as thetimes.
    ciLiveUnverifiable: 'no CI route authenticates a FT session (ScrapingBee serves the logged-out page even with valid cookies). Layer 1+2 are the CI signal; the live probe is node scripts/renew-cookies.js --outlet=ft --probe-only',
  },
  vulture: {
    envVar: 'VULTURE_COOKIES',
    testUrl: 'https://www.vulture.com/2022/10/theater-review-1776-on-broadway.html',
    authCookies: [], // Soft paywall — no hard auth cookies
  },
  timeout: {
    envVar: 'TIMEOUT_COOKIES',
    testUrl: 'https://www.timeout.com/newyork/theater/1776-review-broadway-revival',
    authCookies: [], // Metered/GDPR wall — no hard auth cookies
  },
  thestage: {
    envVar: 'THESTAGE_COOKIES',
    // Probe lives in lib/cookie-probes.js, shared with verify-cookie-login.js
    // and renew-cookies.js. The previous URL (2023 A Doll's House) served its
    // full body with ZERO cookies, so this layer could never report a Stage
    // logout (re-verified 2026-09-27, BRO-4183). minBodyChars catches the
    // dead-session case expiry checks miss (2026-05-29: USER cookie had 338d
    // left but the session was dead server-side); wallMarker catches a
    // registration wall that still carries extractable page furniture;
    // vacuousControl re-fetches without cookies so a probe URL that ages out
    // of the wall warns instead of passing silently.
    //
    // liveRoute 'cookie-plain' (BRO-5566): ScrapingBee premium never
    // authenticates the Stage session — forwarded Spb-Cookie and the
    // `cookies` param both come back on the Reggate registration gate (body 0)
    // with the same cookies plain HTTPS reads at 3315 chars (re-verified
    // 2026-10-17). Production fetches the Stage via the cookies-plain tier
    // (scraper.js pageChainOrder), so Layer 3 probes that route, with the
    // same classifyWalledProbe() verdict renew-cookies.js --probe-only uses.
    testUrl: COOKIE_PROBES.thestage.url,
    authCookies: ['USERSECURE', 'USER'],
    minCookies: 3, // VISITOR + USER + USERSECURE is the floor; AWS LB cookies are bonuses
    minBodyChars: COOKIE_PROBES.thestage.minBody,
    wallMarker: COOKIE_PROBES.thestage.wallMarker,
    gateMarker: COOKIE_PROBES.thestage.gateMarker,
    accountMarker: COOKIE_PROBES.thestage.accountMarker,
    vacuousControl: true,
    liveRoute: 'cookie-plain',
  },
  // BRO-9525: Mail+ e-edition (Daily Mail theatre reviews print only there since Nov 2026).
  // Same cookie-plain route the reader uses; the page says data-user-is-authorised="true"
  // only for a signed-in subscriber. mp-s / mp-i carry the session (seen on the first
  // login, Dec 17 2026, both ~1 year).
  mailplus: {
    envVar: 'MAILPLUS_COOKIES',
    testUrl: COOKIE_PROBES.mailplus.url,
    authCookies: ['mp-s', 'mp-i'],
    minBodyChars: COOKIE_PROBES.mailplus.minBody,
    wallMarker: COOKIE_PROBES.mailplus.wallMarker,
    gateMarker: COOKIE_PROBES.mailplus.gateMarker,
    vacuousControl: true,
    liveRoute: 'cookie-plain',
  },
  variety: {
    envVar: 'VARIETY_COOKIES',
    // Variety reviews are free but the layout interleaves promo modules; a body
    // under this floor means the extractor truncated (2026-05-29 regression) or
    // the page changed. No subscriber auth cookie — body length is the signal.
    testUrl: 'https://variety.com/2026/legit/reviews/rocky-horror-show-broadway-review-revival-lacks-shock-fun-luke-evans-1236728429/',
    authCookies: [],
    minBodyChars: 1500,
  },
  thetimes: {
    envVar: 'THETIMES_COOKIES',
    // Old testUrl (1776-review-broadway-revival) 404s — confirmed live
    // 2026-08-03 while building the OTP-login recovery pipeline (task #919).
    // Swapped for a live review URL and added minBodyChars: the body-length
    // check catches a dead session that cookie-expiry alone misses, same
    // rationale as thestage above.
    //
    // authCookies MUST be non-empty: checkLiveAccess() treats authCookies=[]
    // as "soft paywall" and short-circuits to a PASS whenever the fetched
    // HTML is merely long (>50000 chars) and paywall-keyword-matched — before
    // minBodyChars ever runs. `authId` is Times UK's real subscriber-session
    // cookie (present on both thetimes.com and thetimes.co.uk after login;
    // also the canonical name recollect-for-scores.js already keys off of).
    // Ship-check adversarial review caught this 2026-08-03 — with
    // authCookies=[], minBodyChars above was unreachable dead code.
    testUrl: 'https://www.thetimes.com/culture/theatre-dance/article/1536-review-theatre-henry-viii-anne-boleyn-v6hg7frjb',
    authCookies: ['authId'],
    minCookies: 15, // Times bundle historically has 20+ cookies; <15 signals stale
    minBodyChars: 1200,
    // BRO-5566: no CI route can see a Times login. Plain HTTPS (cookies or
    // not) gets the toadmash "Verifying Device" interstitial; ScrapingBee
    // premium + render_js gets past it but serves the logged-out paywall with
    // the subscriber cookies forwarded either way, while a real Chrome on the
    // Mac with the same cookies reads the article (recover-thetimes-browser.js
    // --auth-only: 2775 chars, 2026-10-17). Layer 3 had failed every run since
    // at least 2026-09-08 without the cookies ever being dead. Layer 1+2
    // (authId expiry) stay the CI signal. A server-side revocation is caught at
    // use: the only Times consumer, recover-thetimes-browser.js, runs a live
    // auth test first and exits 1 ("Auth test FAILED") before collecting.
    ciLiveUnverifiable: 'no CI route authenticates a Times session (plain HTTPS hits the device-verification wall; ScrapingBee serves the logged-out paywall even with valid cookies). Layer 1+2 are the CI signal; live check on the Mac: node scripts/recover-thetimes-browser.js --auth-only',
  },
  nypost: {
    // No NYPOST_COOKIES secret exists (card #582 leads confirmed it's absent from
    // every COOKIES_BUNDLE_*) and no hard paywall gates theater reviews — the
    // production scrape path doesn't send auth for this domain. Layer 1/2 would
    // therefore permanently report "Not found" and check nothing; noCookiesRequired
    // routes straight to a cookie-free Layer 3 body-length check instead, so a
    // FUTURE extractor break on this outlet doesn't go unnoticed for months again.
    noCookiesRequired: true,
    testUrl: 'https://nypost.com/2026/04/26/entertainment/the-lost-boys-review-vampire-show-is-best-new-musical-on-broadway/',
    authCookies: [],
    minBodyChars: 800,
  },
  hollywoodreporter: {
    // Same as nypost: no THR_COOKIES secret configured, no hard paywall on theater
    // reviews. Card #582: THR's theater critic (Frank Scheck) stopped filing
    // Broadway reviews to hollywoodreporter.com around April 2026 (his Broadway
    // output now runs on New York Stage Review instead) — a genuine editorial
    // change, not a scraper/auth failure. This entry exists so a FUTURE extractor
    // break on this outlet doesn't go unnoticed the same way for another 3 months.
    noCookiesRequired: true,
    testUrl: 'https://www.hollywoodreporter.com/lifestyle/lifestyle-news/the-fear-of-13-theater-review-adrien-brody-tessa-thompson-1236566080/',
    authCookies: [],
    minBodyChars: 800,
  },
};

// All outlet fileKey → envVar mappings (from shared cookie-loader)
const ALL_OUTLETS = {};
for (const fk of getAllFileKeys()) {
  ALL_OUTLETS[fk] = getEnvVarForFileKey(fk);
}

// Thresholds. AUTH_WARN_DAYS deliberately set to 14 to surface short-cycle auth
// (e.g. wapo's wp_ak_signinv2, 30d expiry) well before it goes critical — gives
// us at least one full cron cycle of warning even if some
// daily check-cookie-health runs are missed.
const AUTH_ERROR_DAYS = 1;   // Auth cookie <1 day = fail
const AUTH_WARN_DAYS = 14;   // Auth cookie <14 days = warn
const EXPIRED_PCT_WARN = 80; // >80% of all cookies expired = warn
// Staleness — independent of auth-cookie expiry. 21d (not 30d) closes a
// monitoring hole: a 25d-old extract with 20d auth left would otherwise pass
// both checks. With 21d we always trip staleness before auth-warn lapses for
// any cookie cycle ≥35d, and before wapo's 30d auth even goes warn.
const STALENESS_WARN_DAYS = 21;

// --- HTTP Helper ---

function httpsGet(url, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: { ...headers },
      timeout: timeoutMs,
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => body += chunk);
      res.on('error', (err) => resolve({ status: 0, body: err.message, headers: {} }));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });

    req.on('error', (err) => resolve({ status: 0, body: err.message, headers: {} }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'timeout', headers: {} }); });
    req.end();
  });
}

// Cookie loading delegated to shared cookie-loader.js
// loadCookiesByFileKey returns { source: 'bundle'|'env'|'file', cookies: [] } or null
const loadCookies = loadCookiesByFileKey;

function buildCookieHeader(cookies, targetHostname = null) {
  let filtered = cookies.filter(c => c.name && c.value);
  if (targetHostname) {
    // Only include cookies whose domain matches the target URL
    // Cookie domain ".vulture.com" matches "www.vulture.com"
    filtered = filtered.filter(c => {
      if (!c.domain) return true;
      const cookieDomain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
      return targetHostname === cookieDomain || targetHostname.endsWith('.' + cookieDomain);
    });
  }
  return filtered.map(c => `${c.name}=${c.value}`).join('; ');
}

// --- Paywall Detection (from collect-review-texts.js) ---

function isPaywalled(html) {
  if (!html || typeof html !== 'string') return false;
  const lower = html.toLowerCase();
  return (
    lower.includes('subscribe to continue') ||
    lower.includes('subscription required') ||
    lower.includes('create a free account') ||
    lower.includes('sign in to read') ||
    lower.includes('already a subscriber') ||
    lower.includes('this article is for subscribers') ||
    lower.includes('to read the full story')
  );
}

function isBlocked(html) {
  if (!html || typeof html !== 'string') return true;
  if (html.length < 1000) {
    const lower = html.toLowerCase();
    return (
      lower.includes('access denied') ||
      lower.includes('403 forbidden') ||
      lower.includes('blocked') ||
      lower.includes('robot check') ||
      lower.includes('rate limit')
    );
  }
  return false;
}

// --- Layer 1: Structure Validation ---

function checkStructure(fileKey) {
  const loaded = loadCookies(fileKey);
  if (!loaded) {
    return { status: 'skip', message: 'Not found', cookies: null };
  }
  if (loaded.cookies.length === 0) {
    return { status: 'warn', message: `Empty (${loaded.source})`, cookies: [] };
  }
  const valid = loaded.cookies.filter(c => c.name && c.value && c.domain);
  if (valid.length === 0) {
    return { status: 'fail', message: `${loaded.cookies.length} cookies, none valid`, cookies: loaded.cookies };
  }
  return { status: 'pass', message: `${valid.length} cookies`, cookies: loaded.cookies, source: loaded.source };
}

// --- Layer 2: Auth Cookie Expiry (critical outlets only) ---

// BRO-7705: outlets renew-cookies.js renews get its command, not the
// retired Safari re-login.
function refreshHint(fileKey) {
  if (fileKey && RENEW_OUTLETS[fileKey]) return `renews itself on the Mac Studio; to force it: node scripts/renew-cookies.js --outlet=${fileKey}`;
  return 'login in Safari, then run: python3 scripts/extract-safari-cookies.py --push';
}

function checkAuthExpiry(cookies, authCookieNames, fileKey = null) {
  if (!cookies || cookies.length === 0 || authCookieNames.length === 0) {
    return { status: 'pass', message: 'No auth cookies to check', authDays: null };
  }

  const now = Date.now() / 1000;
  const authSet = new Set(authCookieNames);

  // Find auth cookies by name
  const authCookies = cookies.filter(c => authSet.has(c.name));

  if (authCookies.length === 0) {
    return { status: 'warn', message: `Auth cookies missing (need: ${authCookieNames.join(', ')})`, authDays: null };
  }

  // Check expiry of found auth cookies
  const withExpiry = authCookies.filter(c => c.expires && c.expires > 0);
  if (withExpiry.length === 0) {
    return { status: 'pass', message: `${authCookies.length} auth cookies (session-type)`, authDays: null };
  }

  const alive = withExpiry.filter(c => c.expires >= now);
  if (alive.length === 0) {
    return { status: 'fail', message: `Auth cookies EXPIRED (${authCookieNames.join(', ')})`, authDays: -1 };
  }

  const earliest = alive.sort((a, b) => a.expires - b.expires)[0];
  const days = Math.round((earliest.expires - now) / 86400 * 10) / 10;

  if (days < AUTH_ERROR_DAYS) {
    return { status: 'fail', message: `Auth expires in ${days}d (${earliest.name}) — ${refreshHint(fileKey)}`, authDays: days };
  }
  if (days < AUTH_WARN_DAYS) {
    return { status: 'warn', message: `Auth expires in ${days}d (${earliest.name}) — ${refreshHint(fileKey)}`, authDays: days };
  }

  return { status: 'pass', message: `Auth OK ${days}d (${earliest.name})`, authDays: days };
}

// --- Staleness check (extraction-time-based, independent of cookie expiry) ---

// Same file renew-cookies.js writes (COOKIE_RENEW_STATE_PATH: tests only).
function renewStatePath() {
  return process.env.COOKIE_RENEW_STATE_PATH || path.join(COOKIE_DIR, '_renew-state.json');
}

function checkStaleness(fileKey) {
  const meta = loadCookieMeta(fileKey);
  if (!meta) {
    return { status: 'pass', message: '', staleDays: null };
  }

  const now = Date.now() / 1000;
  let extractedUnix = meta.extractedAtUnix;
  if (!extractedUnix && meta.extractedAt) {
    const parsed = Date.parse(meta.extractedAt) / 1000;
    if (Number.isFinite(parsed)) extractedUnix = parsed;
  }
  if (!extractedUnix) return { status: 'pass', message: '', staleDays: null };

  // BRO-8870: a renewal that confirmed the session logged in is as good as a
  // fresh extraction (it does not re-extract). Only trusted when the renewal
  // state file exists on this machine; CI has none and behaves as before.
  const confirmed = renewConfirmedUnix(fileKey, loadRenewState(renewStatePath()));
  if (confirmed !== null && confirmed <= now + 86400 && confirmed > extractedUnix) extractedUnix = confirmed;

  // Clock-skew / corrupt-meta guard: a future timestamp means the sidecar
  // is wrong (or this machine's clock is). Don't silently pass — flag it.
  if (extractedUnix > now + 86400) {
    return {
      status: 'warn',
      message: `extractedAt in future (${meta.source} sidecar corrupt or clock skew)`,
      staleDays: null,
    };
  }

  const ageDays = Math.round((now - extractedUnix) / 86400 * 10) / 10;
  if (ageDays >= STALENESS_WARN_DAYS) {
    return {
      status: 'warn',
      message: `stale (${ageDays}d since extract, ${meta.source})`,
      staleDays: ageDays,
    };
  }
  return { status: 'pass', message: '', staleDays: ageDays };
}

// --- Layer 2b: General health (all outlets) ---

function checkGeneralHealth(cookies) {
  if (!cookies || cookies.length === 0) {
    return { status: 'skip', message: '' };
  }

  const now = Date.now() / 1000;
  const persistent = cookies.filter(c => c.expires && c.expires > 0);
  if (persistent.length === 0) return { status: 'pass', message: 'session-only' };

  const expired = persistent.filter(c => c.expires < now);
  const expiredPct = Math.round(100 * expired.length / persistent.length);

  if (expiredPct >= EXPIRED_PCT_WARN) {
    return { status: 'warn', message: `${expiredPct}% expired` };
  }
  if (expired.length > 0) {
    return { status: 'pass', message: `${expired.length}/${persistent.length} expired` };
  }
  return { status: 'pass', message: '' };
}

// --- Layer 3: Live Access Test via ScrapingBee ---

/**
 * The one mapping from a CRITICAL_OUTLETS config to classifyWalledProbe
 * (BRO-8099). Call sites used to pass markers by hand and dropped
 * subscriberMarker everywhere (and gateMarker on the vacuous re-check), the
 * BRO-7705 drift class. Markers come from the config, else from the shared
 * probe whose url the config tests (COOKIE_PROBES), so a marker added there
 * reaches CI without touching this file.
 * @param {{testUrl?:string, minBodyChars:number, wallMarker?:RegExp, gateMarker?:RegExp, subscriberMarker?:RegExp}} config
 */
function walledProbeArgs(config) {
  const shared = Object.values(COOKIE_PROBES).find((p) => p.url === config.testUrl) || {};
  const pick = (k) => (config[k] !== undefined ? config[k] : shared[k]);
  return { minBody: config.minBodyChars, wallMarker: pick('wallMarker'), gateMarker: pick('gateMarker'), subscriberMarker: pick('subscriberMarker') };
}

/** classifyWalledProbe for a CRITICAL_OUTLETS config. Pure. */
function walledVerdict(config, withCookies, withoutCookies) {
  return classifyWalledProbe({ withCookies, withoutCookies, ...walledProbeArgs(config) });
}

async function checkLiveAccess(fileKey, testUrl, cookies, authCookies, minBodyChars, config = {}) {
  const { vacuousControl } = config;
  const { wallMarker } = walledProbeArgs({ ...config, testUrl, minBodyChars });
  const sbSwitch = require('./lib/sb-switch');
  const apiKey = sbSwitch.scrapingBeeKey(); // BRO-8330
  if (sbSwitch.isScrapingBeeOff() || !apiKey) { // BRO-9399
    return { status: 'skip', message: 'SCRAPINGBEE_API_KEY not set' };
  }

  const targetHostname = new URL(testUrl).hostname;
  const cookieHeader = buildCookieHeader(cookies, targetHostname);
  if (!cookieHeader || cookieHeader.length < 10) {
    return { status: 'warn', message: 'Cookie header too short' };
  }

  const params = new URLSearchParams({
    api_key: apiKey,
    url: testUrl,
    render_js: 'true',
    wait: '5000',
    premium_proxy: 'true',
    forward_headers: 'true',
    block_ads: 'true',
  });

  const sbUrl = `https://app.scrapingbee.com/api/v1/?${params.toString()}`;

  try {
    const res = await httpsGet(sbUrl, { 'Spb-Cookie': cookieHeader }, 60000);
    // BRO-4215: render_js + premium_proxy bills 25 credits; this call site wrote
    // no ledger row, so the twice-weekly cookie probe was invisible spend.
    try {
      recordSbCall({ url: testUrl, fn: 'premium', success: res.status === 200,
        status: res.status || 'error', credits: sbBilledCredits(res.status || 'error', creditsFor('sb', 'render_premium')) });
    } catch (_) { /* telemetry must never fail the health check */ }

    if (res.status === 0) return { status: 'warn', message: `Request failed: ${res.body}` };
    if (res.status === 500) return { status: 'warn', message: 'ScrapingBee 500 (site blocking)' };
    if (res.status !== 200) return { status: 'warn', message: `HTTP ${res.status}` };

    const html = res.body;
    // Soft-paywall outlets (no auth cookies): blocking/paywall signals are not cookie failures
    const isSoftPaywall = !authCookies || authCookies.length === 0;
    if (isBlocked(html)) {
      const severity = isSoftPaywall ? 'warn' : 'fail';
      return { status: severity, message: `Blocked (${html.length} chars)` };
    }
    if (isPaywalled(html)) {
      if (isSoftPaywall && html.length > 50000) {
        return { status: 'pass', message: `OK soft-paywall (${html.length} chars)` };
      }
      return { status: 'fail', message: `Paywalled (${html.length} chars)` };
    }
    if (html.length < 2000) return { status: 'warn', message: `Short (${html.length} chars)` };

    // Body-length signal: the most reliable end-to-end check. A live session +
    // working extractor yields thousands of chars; a dead session (paywall that
    // slips past keyword detection) or a truncating extractor yields a few
    // hundred. Catches both regardless of cause (Stage logout, Variety
    // truncation — both 2026-05-29).
    if (minBodyChars) {
      const body = extractArticleTextFromUrl(html, testUrl) || '';
      if (wallMarker && wallMarker.test(html)) {
        return { status: 'fail', message: `Registration/paywall marker present (body ${body.length} chars) — logged out` };
      }
      if (body.length < minBodyChars) {
        return { status: 'fail', message: `Body too short: ${body.length}/${minBodyChars} chars (paywall or broken extractor)` };
      }
      if (vacuousControl) {
        // Free control fetch with NO cookies (plain HTTPS, no ScrapingBee).
        // If it also clears the floor, the pass above proves nothing.
        const ctl = await httpsGet(testUrl, { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' }, 20000);
        if (ctl.status === 200) {
          const verdict = walledVerdict({ ...config, testUrl, minBodyChars },
            { html, body },
            { html: ctl.body, body: extractArticleTextFromUrl(ctl.body, testUrl) || '' });
          if (verdict === 'vacuous') {
            return { status: 'warn', message: `OK (body ${body.length}) but VACUOUS: testUrl is readable without cookies — pick a recent walled article in scripts/lib/cookie-probes.js` };
          }
        }
      }
      return { status: 'pass', message: `OK (body ${body.length} chars)` };
    }

    return { status: 'pass', message: `OK (${html.length} chars)` };
  } catch (err) {
    return { status: 'warn', message: `Error: ${err.message}` };
  }
}

/** Layer-3 result for an outlet whose CI live route cannot authenticate (BRO-7757). Pure; unit-tested. */
function unverifiableLiveResult(fileKey, config) {
  return { name: fileKey, layer: 3, status: 'warn', message: `Live check unverified: ${config.ciLiveUnverifiable}`, isCritical: true, unverifiable: true };
}

// --- Layer 3 (walled, production route): cookie-plain + zero-cookie control ---
// For outlets whose production fetch is the cookies-plain tier and whose
// ScrapingBee route cannot carry the login (thestage, BRO-5566). Same verdict
// function as renew-cookies.js --probe-only, so CI and the Mac agree.

// Map a classifyWalledProbe() verdict to a Layer 3 result. Only 'logged-out'
// (the recognised registration gate came back WITH cookies) is a failure;
// 'error' means the page was something else (challenge, block, redesign) and
// says nothing about the cookies, so it warns instead of paging.
function walledVerdictToResult(verdict, withBody, withoutBody, minBody) {
  const detail = `with cookies ${withBody} chars, without ${withoutBody}, floor ${minBody}, via cookie-plain`;
  switch (verdict) {
    case 'logged-in': return { status: 'pass', message: `OK logged-in (${detail})` };
    case 'logged-out': return { status: 'fail', message: `Logged out: registration gate served with cookies (${detail})` };
    case 'vacuous': return { status: 'warn', message: `VACUOUS: testUrl is readable without cookies (${detail}) — pick a recent walled article in scripts/lib/cookie-probes.js` };
    default: return { status: 'warn', message: `Probe page not recognised (${detail}) — challenge/block/redesign, not a cookie verdict` };
  }
}

// With-cookies leg goes through fetchWithCookiesPlain itself (same headers,
// timeout and cookie loader as scraper.js's cookies-plain tier), so this
// probes the production path, not a lookalike. The zero-cookie control reuses
// the same request minus the Cookie header.
async function fetchControlPage(url) {
  let referer;
  try { referer = new URL(url).origin + '/'; } catch { return null; }
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': referer,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function checkLiveAccessWalledPlain(testUrl, config) {
  const { minBodyChars } = config;
  const { gateMarker } = walledProbeArgs({ ...config, testUrl });
  // Independent legs: a failed control must never hide a logout seen with cookies.
  const [withRes, ctlRes] = await Promise.allSettled([fetchWithCookiesPlain(testUrl), fetchControlPage(testUrl)]);
  const withHtml = withRes.status === 'fulfilled' && withRes.value ? withRes.value.content : null;
  if (typeof withHtml !== 'string' || withHtml.length === 0) {
    const why = withRes.status === 'rejected' ? withRes.reason.message : 'fetch failed or no cookie header (see log above)';
    return { status: 'warn', message: `cookie-plain probe error: ${why} (not a cookie verdict)` };
  }
  const withCookies = { html: withHtml, body: extractArticleTextFromUrl(withHtml, testUrl) || '' };
  const ctlHtml = ctlRes.status === 'fulfilled' ? ctlRes.value : null;
  const withoutCookies = typeof ctlHtml === 'string'
    ? { html: ctlHtml, body: extractArticleTextFromUrl(ctlHtml, testUrl) || '' }
    : null;
  const withoutLen = withoutCookies ? withoutCookies.body.length : 'n/a';

  // The recognised registration gate in the WITH-cookies page is a logout,
  // even if teaser prose clears the body floor (logged-in HTML never carries
  // the gate link; verified 2026-10-17).
  if (gateMarker && gateMarker.test(withHtml)) {
    return walledVerdictToResult('logged-out', withCookies.body.length, withoutLen, minBodyChars);
  }
  // BRO-9840: the login works but the site sends it to an account page, not the article. Certain
  // only when the same address shows the registration gate without cookies (the article exists).
  if (config.accountMarker && config.accountMarker.test(withHtml) && withCookies.body.length < minBodyChars
    && gateMarker && withoutCookies && gateMarker.test(withoutCookies.html)) {
    return { status: 'fail', needsPerson: true, message: `Saved login is sent to an account page instead of the article (${describeAccountPage(withHtml, withRes.value.finalUrl)})` };
  }
  // Cookie verdict first, from the with-cookies page alone.
  const cfg = { ...config, testUrl };
  let verdict = walledVerdict(cfg, withCookies);
  // Vacuous check only when the control actually came back.
  if (verdict === 'logged-in' && withoutCookies && walledVerdict(cfg, withCookies, withoutCookies) === 'vacuous') {
    verdict = 'vacuous';
  }
  return walledVerdictToResult(verdict, withCookies.body.length, withoutLen, minBodyChars);
}

// --- Layer 3 (no-auth outlets): plain fetch, no cookies, no ScrapingBee ---
// For outlets with no hard paywall on theater reviews (nypost, hollywoodreporter):
// mirrors the production scrape path, which sends no auth to these domains.
async function checkLiveAccessNoAuth(testUrl, minBodyChars) {
  try {
    const res = await httpsGet(testUrl, {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    }, 20000);

    if (res.status === 0) return { status: 'warn', message: `Request failed: ${res.body}` };
    if (res.status !== 200) return { status: 'warn', message: `HTTP ${res.status} (may need JS-rendering proxy — not necessarily broken)` };

    const html = res.body;
    if (isBlocked(html)) return { status: 'warn', message: `Blocked (${html.length} chars)` };
    if (html.length < 2000) return { status: 'warn', message: `Short (${html.length} chars)` };

    if (minBodyChars) {
      const body = extractArticleTextFromUrl(html, testUrl) || '';
      if (body.length < minBodyChars) {
        return { status: 'fail', message: `Body too short: ${body.length}/${minBodyChars} chars (extractor broke or page structure changed)` };
      }
      return { status: 'pass', message: `OK (body ${body.length} chars)` };
    }
    return { status: 'pass', message: `OK (${html.length} chars)` };
  } catch (err) {
    return { status: 'warn', message: `Error: ${err.message}` };
  }
}

// --- Layer 3 (production-path): for outlets where SB proxies are blocked ---
// Mirrors what gather/collect scripts actually do for WSJ/New Yorker:
//   1. Try plain HTTPS with cookies (works from residential IPs)
//   2. Fall through to Bright Data with cookies (works from CI datacenter IPs,
//      since BD uses residential proxy pool)
// A pass means "the production fetch path gets paywalled content end-to-end."

async function fetchWithBrightDataCookies(url) {
  const token = process.env.BRIGHTDATA_TOKEN;
  if (!token) return { ok: false, error: 'BRIGHTDATA_TOKEN not set' };

  const cookieHeader = buildCookieHeaderForUrl(url);
  if (!cookieHeader) return { ok: false, error: 'no cookies for domain' };

  const bodyObj = {
    zone: process.env.BRIGHTDATA_ZONE || 'web_unlocker2',
    url,
    format: 'raw',
    headers: { Cookie: cookieHeader },
  };
  const body = JSON.stringify(bodyObj);

  return new Promise((resolve) => {
    const req = https.request('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 30000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('error', (err) => resolve({ ok: false, error: err.message }));
      res.on('end', () => {
        recordBdCall({ url: bodyObj.url, fn: 'web-unlocker', success: res.statusCode === 200, status: res.statusCode });
        if (res.statusCode === 200) resolve({ ok: true, content: data });
        else resolve({ ok: false, error: `BD HTTP ${res.statusCode}: ${data.slice(0, 200)}` });
      });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end(body);
  });
}

function classifyLiveContent(html, authCookies, source) {
  const isSoftPaywall = !authCookies || authCookies.length === 0;
  if (isBlocked(html)) return { status: 'fail', message: `Blocked via ${source} (${html.length} chars)` };
  if (isPaywalled(html)) {
    if (isSoftPaywall && html.length > 50000) {
      return { status: 'pass', message: `OK soft-paywall via ${source} (${html.length} chars)` };
    }
    return { status: 'fail', message: `Paywalled via ${source} — subscriber cookies not authenticating (${html.length} chars)` };
  }
  if (html.length < 2000) return { status: 'warn', message: `Short via ${source} (${html.length} chars)` };
  return { status: 'pass', message: `OK via ${source} (${html.length} chars)` };
}

/** A page that passed on size alone still fails when its extracted article body is a paywall teaser (BRO-6872). */
function withBodyCheck(result, html, testUrl, minBodyChars) {
  if (!minBodyChars || result.status !== 'pass') return result;
  const body = extractArticleTextFromUrl(html, testUrl) || '';
  if (body.length >= minBodyChars) return { ...result, message: `${result.message}, article body ${body.length} chars` };
  return { status: 'fail', message: `${result.message.replace(/^OK/, 'Fetched')} but the article body is ${body.length}/${minBodyChars} chars: a paywall teaser, subscriber cookies not authenticating` };
}

// --- Layer 3 (browser route): the outlet's own logged-in browser auth test (BRO-8813) ---

/** Can this machine run a real-Chrome probe? Not on a CI runner (no installed Chrome, no outlet profile). */
function browserProbeAvailable(env = process.env, platform = process.platform) {
  if (env.CI === 'true' || env.GITHUB_ACTIONS === 'true') return false;
  if (env.COOKIE_HEALTH_BROWSER_PROBE === '0') return false;
  return platform === 'darwin';
}

/**
 * Map the browser probe's exit code and output to a Layer 3 result. Pure.
 * Only the probe's own "Auth test FAILED" (the logged-in browser itself got the teaser) is a failure;
 * a crash, lock or launch problem says nothing about the cookies and warns instead of filing a card.
 */
function browserProbeToResult({ code, stdout = '', stderr = '', timedOut = false }) {
  const out = `${stdout}\n${stderr}`;
  const passed = out.match(/Auth test PASSED\D*(\d+) chars/);
  if (code === 0 && passed) return { status: 'pass', message: `OK via logged-in browser (article body ${passed[1]} chars)` };
  // Only a short body is the login failing: recover-wsj-browser prints "Auth test FAILED: only N chars" for that.
  // A bot check, a missing article element or a 404 also print "Auth test FAILED: <error>" and say nothing about the cookies.
  const failed = out.match(/Auth test FAILED:?\s*only (\d+) chars/);
  if (failed) return { status: 'fail', message: `logged-in browser got only ${failed[1]} chars (the paywall teaser): subscriber cookies not authenticating` };
  const tail = out.trim().split('\n').filter(Boolean).slice(-1)[0] || '';
  // Not `unverifiable`: that flag retires an open live-access card (cookie-expiry-alert findCookieHealthy), and a probe
  // that did not finish must neither file nor close one.
  return { status: 'warn', message: `browser probe did not finish (${timedOut ? 'timed out' : `exit ${code}`}${tail ? `: ${tail.slice(0, 160)}` : ''}); not evidence about the cookies` };
}

function runBrowserProbe(probe) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, probe.script), ...(probe.args || [])], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    let killer = null;
    // SIGTERM first so the probe releases its profile claim and closes Chrome; SIGKILL if it is still there 15s later.
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); killer = setTimeout(() => child.kill('SIGKILL'), 15000); }, probe.timeoutMs || 180000);
    child.on('close', () => { if (killer) clearTimeout(killer); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: `${stderr}\n${e.message}`, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  });
}

async function checkLiveAccessBrowser(fileKey, config, { available = browserProbeAvailable(), run = runBrowserProbe } = {}) {
  if (!available) {
    // A plain warn (no `unverifiable`): CI cannot see WSJ's live state, so it neither files a card nor closes one the
    // Mac's browser probe opened (only a browser pass closes it).
    return { name: fileKey, layer: 3, status: 'warn', message: `Live check unverified: ${config.ciLiveUnverifiableBrowser}`, isCritical: true };
  }
  const r = browserProbeToResult(await run(config.browserProbe));
  return { name: fileKey, layer: 3, isCritical: true, ...r };
}

async function checkLiveAccessPlain(fileKey, testUrl, authCookies, minBodyChars) {
  // Tier 1: plain HTTPS + cookies (works from residential IPs only)
  try {
    const plain = await fetchWithCookiesPlain(testUrl);
    if (plain && plain.content) {
      const result = classifyLiveContent(plain.content, authCookies, 'plain-HTTPS');
      // The page came through: its body says whether the cookies authenticated (Bright Data would fetch the same teaser).
      if (result.status === 'pass') return withBodyCheck(result, plain.content, testUrl, minBodyChars);
    }
  } catch (err) {
    console.log(`  plain-HTTPS error: ${err.message}`);
  }

  // Tier 2: Bright Data with cookies (residential proxy)
  const bd = await fetchWithBrightDataCookies(testUrl);
  if (bd.ok) {
    const bdResult = withBodyCheck(classifyLiveContent(bd.content, authCookies, 'Bright Data'), bd.content, testUrl, minBodyChars);
    // A teaser through Bright Data is the cookies failing, not anti-bot blocking: report it, don't fall through to warn.
    if (bdResult.status === 'pass' || /paywall teaser/.test(bdResult.message || '')) return bdResult;
  }

  // Both tiers failed. For WSJ/New Yorker this is the expected CI outcome —
  // their DataDome/anti-bot stack blocks datacenter IPs and even BD residential
  // proxies trip detection. In production these outlets are collected via
  // Browserbase (see collect-review-texts.js). Layer 1+2 (cookies present,
  // auth fresh) are the signals that actually matter here — surface as warn.
  return {
    status: 'warn',
    message: 'plain-HTTPS + BD both blocked — expected from CI datacenter IP. ' +
             'Production collection path is Browserbase via collect-review-texts. ' +
             'Cookie validity (Layer 1+2) is the real signal for this outlet.',
  };
}

// --- Main ---

async function main() {
  const liveCheck = process.env.LIVE_CHECK === 'true';
  const icons = { pass: '\u2705', fail: '\u274C', warn: '\u26A0\uFE0F', skip: '\u23ED\uFE0F' };
  const results = [];

  console.log('=== Cookie Health Check ===');
  console.log(`Layers: 1 (structure) + 2 (auth expiry)${liveCheck ? ' + 3 (live ScrapingBee test)' : ''}\n`);

  // --- Critical outlets: Layer 1 + 2 (auth-aware) ---
  console.log('--- Critical Outlets (Layer 1+2) ---\n');

  for (const [fileKey, config] of Object.entries(CRITICAL_OUTLETS)) {
    if (config.noCookiesRequired) {
      // Layer 1/2 don't apply — no cookie file is expected to exist. The real
      // signal for these outlets is the cookie-free Layer 3 check below.
      const msg = liveCheck ? 'no auth required, see Live Access Test' : 'no auth required (run with LIVE_CHECK=true to verify live)';
      console.log(`${icons.pass} ${fileKey}: ${msg}`);
      results.push({ name: fileKey, status: 'pass', message: msg, isCritical: true, layer: 1, cookies: [] });
      continue;
    }

    // wsj-specific: scripts/wsj-otp-login.js (task #779) is the only source of
    // fresh wsj cookies now (Safari extraction is dead on Tahoe) and it only
    // runs via the monthly launchd job, which stamps the LOCAL
    // data/cookies/_extracted-at.json (gitignored — never present in CI's
    // checkout). Gated on that local file existing: in CI, loadCookieMeta
    // would otherwise fall through to bundle `_meta`, a whole-bundle Safari-
    // extraction push timestamp with no `method` field, which would either
    // misreport freshness or (once meta is empty/absent) redden the
    // daily check-cookie-health.yml run every time — this check only
    // has real signal on the machine that actually runs wsj-otp-login.js.
    // Checked unconditionally (before the Layer-1 structure early-exit below)
    // so a missing/broken wsj.json still surfaces "launchd job may have never
    // run" instead of getting swallowed by a generic "Not found" — the
    // cadence-aware threshold (40d, not the generic 21d STALENESS_WARN_DAYS)
    // is tied to the same _extracted-at.json meta (task #830).
    if (fileKey === 'wsj' && fs.existsSync(path.join(COOKIE_DIR, '_extracted-at.json'))) {
      const otpFreshness = checkWsjOtpFreshness(loadCookieMeta('wsj'));
      console.log(`${icons[otpFreshness.status]} wsj-otp-freshness: ${otpFreshness.message}`);
      results.push({
        name: 'wsj-otp-freshness',
        status: otpFreshness.status,
        message: otpFreshness.message,
        isCritical: true,
        layer: 2,
        otpAgeDays: otpFreshness.ageDays,
      });
    }

    const structure = checkStructure(fileKey);
    if (structure.status !== 'pass') {
      const icon = icons[structure.status] || '?';
      console.log(`${icon} ${fileKey}: ${structure.message}`);
      results.push({ name: fileKey, status: structure.status, message: structure.message, isCritical: true, layer: 1 });
      continue;
    }

    const auth = checkAuthExpiry(structure.cookies, config.authCookies || [], fileKey);
    const health = checkGeneralHealth(structure.cookies);
    const stale = checkStaleness(fileKey);

    // Volume check: outlets where authCookies: [] (can't check specific names) but we know
    // a healthy bundle should have at least N cookies. Low count = stale/incomplete extraction.
    let volume = { status: 'pass', message: '' };
    if (config.minCookies && structure.cookies.length < config.minCookies) {
      volume = {
        status: 'fail',
        message: `only ${structure.cookies.length} cookies (expected ≥${config.minCookies}) — bundle stale`,
      };
    }

    const worstStatus = auth.status === 'fail' || volume.status === 'fail' ? 'fail'
      : auth.status === 'warn' || volume.status === 'warn' || stale.status === 'warn' ? 'warn'
      : health.status === 'warn' ? 'warn' : 'pass';

    const parts = [structure.message];
    if (auth.message) parts.push(auth.message);
    if (volume.message) parts.push(volume.message);
    if (stale.message) parts.push(stale.message);
    if (health.message) parts.push(health.message);
    const msg = parts.join(' | ');

    console.log(`${icons[worstStatus]} ${fileKey}: ${msg}`);
    results.push({
      name: fileKey,
      status: worstStatus,
      message: msg,
      isCritical: true,
      layer: 2,
      authDays: auth.authDays,
      loginOnly: volume.status !== 'fail', // the failure, if any, is the login's expiry, not a short cookie bundle
      staleDays: stale.staleDays,
      cookies: structure.cookies,
    });
  }

  // --- Non-critical outlets: Layer 1 only ---
  console.log('\n--- Other Outlets (Layer 1) ---\n');

  const criticalKeys = new Set(Object.keys(CRITICAL_OUTLETS));
  for (const fileKey of Object.keys(ALL_OUTLETS)) {
    if (criticalKeys.has(fileKey)) continue;

    const structure = checkStructure(fileKey);
    const health = structure.cookies ? checkGeneralHealth(structure.cookies) : { status: 'skip', message: '' };
    const stale = structure.status === 'pass' ? checkStaleness(fileKey) : { status: 'pass', message: '', staleDays: null };
    let worstStatus = structure.status !== 'pass' ? structure.status : health.status;
    if (stale.status === 'warn' && worstStatus === 'pass') worstStatus = 'warn';

    const parts = [structure.message];
    if (stale.message) parts.push(stale.message);
    if (health.message) parts.push(health.message);
    const msg = parts.join(' | ');

    console.log(`${icons[worstStatus]} ${fileKey}: ${msg}`);
    results.push({ name: fileKey, status: worstStatus, message: msg, isCritical: false, layer: 1, staleDays: stale.staleDays });
  }

  // --- Layer 3: Live access (critical outlets only, opt-in) ---
  if (liveCheck) {
    console.log('\n--- Live Access Test (ScrapingBee) ---\n');

    // Run all 7 in parallel
    // LIVE_ONLY=wsj[,thestage]: run Layer 3 for just these outlets (a cheap targeted check, e.g. WSJ's browser probe
    // on the Mac without spending ScrapingBee credits on the rest; BRO-8813). Unset = every critical outlet.
    const liveOnly = (process.env.LIVE_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
    const livePromises = Object.entries(CRITICAL_OUTLETS).filter(([k]) => !liveOnly.length || liveOnly.includes(k)).map(async ([fileKey, config]) => {
      if (config.noCookiesRequired) {
        const live = await checkLiveAccessNoAuth(config.testUrl, config.minBodyChars);
        console.log(`${icons[live.status]} ${fileKey}: ${live.message}`);
        return { name: fileKey, layer: 3, status: live.status, message: live.message, isCritical: true, noCookiesRequired: true };
      }

      const existing = results.find(r => r.name === fileKey && r.cookies);
      if (!existing || !existing.cookies || existing.cookies.length === 0) {
        const msg = 'No cookies loaded';
        console.log(`${icons.skip} ${fileKey}: ${msg}`);
        return { name: fileKey, layer: 3, status: 'skip', message: msg, isCritical: true };
      }

      if (config.ciLiveUnverifiable) {
        const live = unverifiableLiveResult(fileKey, config);
        console.log(`${icons[live.status]} ${fileKey}: ${live.message}`);
        return live;
      }
      if (config.liveRoute === 'browser') {
        const live = await checkLiveAccessBrowser(fileKey, config);
        console.log(`${icons[live.status]} ${fileKey}: ${live.message}`);
        return live;
      }
      if (config.liveRoute === 'cookie-plain') {
        const live = await checkLiveAccessWalledPlain(config.testUrl, config);
        console.log(`${icons[live.status]} ${fileKey}: ${live.message}`);
        return { name: fileKey, layer: 3, status: live.status, message: live.message, isCritical: true, ...(live.needsPerson ? { needsPerson: true } : {}) };
      }

      // Proxy-blocked outlets (New Yorker; WSJ moved to the browser route, BRO-8813) use plain HTTPS + cookies instead of
      // ScrapingBee. Post PR #260, fetchWithCookiesPlain is the primary path gather/collect
      // take for these domains, so this is the real end-to-end verification.
      const live = config.proxyBlocked
        ? await checkLiveAccessPlain(fileKey, config.testUrl, config.authCookies, config.minBodyChars)
        : await checkLiveAccess(fileKey, config.testUrl, existing.cookies, config.authCookies, config.minBodyChars, config);
      console.log(`${icons[live.status]} ${fileKey}: ${live.message}`);
      return { name: fileKey, layer: 3, status: live.status, message: live.message, isCritical: true };
    });

    const liveResults = await Promise.all(livePromises);
    results.push(...liveResults);
  }

  // --- Summary ---
  console.log('\n--- Summary ---\n');

  const failures = results.filter(r => r.status === 'fail');
  const warnings = results.filter(r => r.status === 'warn');
  const passed = results.filter(r => r.status === 'pass');
  const skipped = results.filter(r => r.status === 'skip');
  const criticalFailures = failures.filter(r => r.isCritical);

  console.log(`${passed.length} pass | ${warnings.length} warn | ${failures.length} fail | ${skipped.length} skip`);

  if (criticalFailures.length > 0) {
    console.log(`\n${icons.fail} CRITICAL FAILURES:`);
    for (const f of criticalFailures) {
      console.log(`  ${f.name} (L${f.layer}): ${f.message}`);
    }
  }

  // Report auth cookies expiring soon
  const expiringSoon = results
    .filter(r => r.authDays !== undefined && r.authDays !== null && r.authDays > 0 && r.authDays < AUTH_WARN_DAYS)
    .sort((a, b) => a.authDays - b.authDays);

  if (expiringSoon.length > 0) {
    console.log(`\n${icons.warn} AUTH EXPIRING SOON:`);
    for (const r of expiringSoon) {
      console.log(`  ${r.name}: ${r.authDays}d until auth cookies expire`);
    }
    console.log('\nTo refresh: python3 scripts/extract-safari-cookies.py --push');
  }

  // Critical outlets whose extraction has aged past STALENESS_WARN_DAYS —
  // surface as their own alert lane so the user knows to re-extract even
  // when auth cookies still look alive.
  const staleCritical = results
    .filter(r => r.isCritical && r.staleDays && r.staleDays >= STALENESS_WARN_DAYS)
    .sort((a, b) => b.staleDays - a.staleDays);

  if (staleCritical.length > 0) {
    console.log(`\n${icons.warn} STALE CRITICAL EXTRACTIONS:`);
    for (const r of staleCritical) {
      console.log(`  ${r.name}: extracted ${r.staleDays}d ago`);
    }
    console.log('\nTo refresh: python3 scripts/extract-safari-cookies.py --push');
  }

  // WSJ's OTP-login refresh (task #830) uses its own cadence-aware threshold
  // (40d, not the generic 21d STALENESS_WARN_DAYS) since it's monthly by
  // design — folded into its own alert lane rather than staleCritical above.
  const wsjOtpWarn = results.filter(r => r.name === 'wsj-otp-freshness' && r.status === 'warn');

  if (wsjOtpWarn.length > 0) {
    console.log(`\n${icons.warn} WSJ OTP REFRESH:`);
    for (const r of wsjOtpWarn) {
      console.log(`  ${r.message}`);
    }
  }

  // --- Alerting ---
  if (criticalFailures.length > 0 || expiringSoon.length > 0 || staleCritical.length > 0 || wsjOtpWarn.length > 0) {
    try {
      const { sendAlert } = require('./lib/discord-notify');

      const fields = [];

      if (criticalFailures.length > 0) {
        fields.push({
          name: `${criticalFailures.length} Critical Failure(s)`,
          value: criticalFailures.map(f => `**${f.name}** (L${f.layer}): ${f.message}`).join('\n'),
          inline: false,
        });
      }

      if (expiringSoon.length > 0) {
        fields.push({
          name: 'Auth Expiring Soon',
          value: expiringSoon.map(r => `**${r.name}**: ${r.authDays}d left`).join(', '),
          inline: false,
        });
      }

      if (staleCritical.length > 0) {
        fields.push({
          name: 'Stale Critical Extractions',
          value: staleCritical.map(r => `**${r.name}**: ${r.staleDays}d since extract`).join(', '),
          inline: false,
        });
      }

      if (wsjOtpWarn.length > 0) {
        fields.push({
          name: 'WSJ OTP Refresh',
          value: wsjOtpWarn.map(r => r.message).join('\n'),
          inline: false,
        });
      }

      fields.push({
        name: 'Action',
        value: `Refresh: ${Object.keys(RENEW_OUTLETS).join(', ')} renew themselves on the Mac Studio (\`node scripts/renew-cookies.js --outlets=all\`; a login it cannot do emails you); wsj: \`node scripts/wsj-otp-login.js\`; others: \`python3 scripts/extract-safari-cookies.py --push\``,
        inline: false,
      });

      const severity = criticalFailures.length > 0 ? 'error' : 'warning';
      const title = criticalFailures.length > 0
        ? `Cookie Health — ${criticalFailures.length} Failed`
        : expiringSoon.length > 0
          ? `Cookie Health — ${expiringSoon.length} Expiring Soon`
          : staleCritical.length > 0
            ? `Cookie Health — ${staleCritical.length} Stale`
            : `Cookie Health — WSJ OTP Refresh Overdue`;
      const description = criticalFailures.length > 0
        ? 'Critical outlet cookies are dead or expiring. Review collection is silently degraded.'
        : expiringSoon.length > 0
          ? 'Auth cookies expiring soon. Refresh before they die.'
          : staleCritical.length > 0
            ? 'Critical outlet extractions are stale (>30d). Re-extract from Safari.'
            : 'WSJ OTP-login launchd job missed its monthly refresh window — check it is still running.';
      await sendAlert({
        title,
        description,
        severity,
        email: false,
        fields: fields.slice(0, 10),
      }).catch(e => console.error('[Alert] Failed to send:', e.message));
    } catch (e) {
      console.error('[Alert] Could not load discord-notify:', e.message);
    }
  }

  // BRO-6628: an expired/expiring T1 auth cookie must reach the board, not just a red run
  // (the NYT cookies died 2026-10-27 and nothing opened a card). Skipped for dry local runs.
  let red = criticalFailures;
  if (process.env.COOKIE_EXPIRY_ALERT_DISABLED !== 'true') {
    const routed = await routeCookieAlerts(results, AUTH_ERROR_DAYS);
    red = redFailures(criticalFailures, [...routed.waiting, ...routed.tracked], AUTH_ERROR_DAYS);
    if (routed.waiting.length > 0) console.log(`\n[Alert] logged out, waiting for the Mac's own renewal before filing: ${routed.waiting.join(', ')}`);
    if (routed.tracked.length > 0) console.log(`\n[Alert] card already open for: ${routed.tracked.join(', ')}`);
    if (routed.routed.length > 0) console.log(`\n[Alert] cookie card routed for: ${routed.routed.join(', ')}`);
  }

  if (red.length > 0) {
    process.exit(1);
  }

  if (failures.length === 0 && warnings.length === 0 && expiringSoon.length === 0 && staleCritical.length === 0 && wsjOtpWarn.length === 0) {
    console.log('\nAll cookies healthy.');
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Cookie health check failed:', err);
    process.exit(1);
  });
}

module.exports = { checkStaleness, CRITICAL_OUTLETS, unverifiableLiveResult, checkLiveAccessBrowser, browserProbeToResult, browserProbeAvailable, checkAuthExpiry, walledVerdictToResult, checkLiveAccessWalledPlain, withBodyCheck, walledProbeArgs, walledVerdict };
