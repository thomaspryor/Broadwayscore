/**
 * Reddit API Client Module
 *
 * Direct Reddit API access with proxy fallback chain:
 * Bright Data → Scrapingdog → ScrapingBee.
 * (2026-07-05: Bright Data now refuses reddit.com per robots.txt policy
 * ("bad_endpoint ... immediate access mode") and ScrapingBee credits run
 * low, so Scrapingdog — already funded and passed to the workflow via
 * SCRAPINGDOG_API_KEY — carries most proxy traffic.)
 * Adaptive rate limiting: starts conservative, backs off on 429s,
 * periodically retries direct access after proxy cooldown.
 *
 * Usage:
 *   const { searchAllPosts, collectCommentsFromPosts, getStats } = require('./reddit-api');
 *   const posts = await searchAllPosts('broadway', '"Wicked"', 100);
 *   console.log(getStats());
 */

const https = require('https');
const { scrapingBeeKey: sbSwitchKey } = require('./sb-switch'); // BRO-8330
const { NEVER_ASK_REDDIT_APP } = require('./reddit-owner-guard');
require('./cloud-proxy'); // BRO-6258: ScrapingBee needs the sandbox proxy in cloud
const { recordSbCall, recordSdCall, recordBdCall, sbBilledCredits, sdBilledCredits } = require('./provider-telemetry');
const { creditsFor } = require('./provider-credits');
const { consultScrapingdog } = require('./scrapingdog-caps');
const { consultBrightData } = require('./brightdata-caps');
const { isRedditRetired, RedditRetiredError } = require('./reddit-status');
const { sbRedditVerdict, sbRunBreakerOpen, readLedgerTail } = require('./reddit-dispatch-cooldown');

const USER_AGENT = 'web:broadwayscorecard:v1.0 (by /u/bwayscorecard)';
const MAX_RETRIES = 3;

// Adaptive rate limiting
const DELAY_NORMAL = 7000;    // 7s between requests (~8.5 req/min, well under 10/min limit)
const DELAY_CAUTIOUS = 12000; // 12s after 2+ rate limits
const DELAY_SLOW = 20000;     // 20s after 5+ rate limits

// ScrapingBee recovery
const SCRAPINGBEE_COOLDOWN = 5 * 60 * 1000; // 5 min — then retry Reddit direct

// State
let useScrapingBee = false;
let scrapingBeeDown = false; // Set true on 401/402 (invalid key OR no credits) — stops retrying
let scrapingBeeSwitchTime = 0;
let rateLimitCount = 0;
let lastRequestTime = 0;

// Reddit official OAuth (client-credentials). When REDDIT_CLIENT_ID +
// REDDIT_CLIENT_SECRET are set, all fetches go through oauth.reddit.com with
// NOTE (owner, 2026-07-21): Reddit app creation at reddit.com/prefs/apps has
// been broken for the owner's account(s) FOR MONTHS — do NOT ask the owner to
// create a Reddit app again. This path stays dormant until Reddit fixes app
// creation or credentials arrive some other way; SB carries Reddit after its
// monthly reset, and null-counter degradation covers the gaps.
// a bearer token — no proxies needed (free tier: 100 req/min). Added
// 2026-07-21 after reddit.com hard-403'd unauthenticated JSON everywhere
// (direct, BD robots-gated, SD renders truncated, SB capped).
const REDDIT_TOKEN_URL = process.env.REDDIT_TOKEN_URL || 'https://www.reddit.com/api/v1/access_token';
const REDDIT_OAUTH_BASE = process.env.REDDIT_OAUTH_BASE || 'https://oauth.reddit.com';
let oauthToken = null;
let oauthTokenExpiry = 0;
let oauthDown = false; // latched on credential failure — fall back to proxy chain
let lastOauthRequestTime = 0;
const OAUTH_DELAY = 700; // Reddit OAuth allows 100/min; keep a small gap

// Proxy state
let brightDataDown = false;
// BRO-5261: the per-run BD budget cannot refill inside a process, so once
// consultBrightData says 'budget' every later call would only throw and warn.
let brightDataCapped = false;
let scrapingDogDown = false; // Latched on 401/403 (bad key / no credits)

// Scrapingdog tier escalation for reddit: plain (1cr) 400s with "try enabling
// Stealth Mode" (2026-07-05 run: 41/41 plain requests refused). Escalate
// plain → premium → stealth on that 400 and LATCH the tier for the rest of
// the run so each request pays the working tier once, not 3 probe calls.
// Credits mirror scraper.js's fetchWithScrapingdog cost model: dynamic=false
// (reddit-api.js never sets dynamic=true) is 1cr plain, 10cr premium/stealth.
const SD_TIERS = [
  { name: 'plain', params: {}, credits: 1 },
  { name: 'premium', params: { premium: 'true' }, credits: 10 },
  { name: 'stealth', params: { stealth_mode: 'true' }, credits: 10 },
];
let sdTierIndex = 0;

// BRO-4215: consecutive-failure breaker for the Scrapingdog tier. Reddit's SD
// stealth tier failed HTTP 500 on ~19,090 of ~19,500 calls in one week — each
// a ~30s round-trip before falling through to ScrapingBee anyway. After
// SD_BREAKER_THRESHOLD straight failures, skip SD and go straight to the next
// tier, but let one probe through every SD_BREAKER_PROBE_EVERY skipped calls
// (half-open) so a recovered SD is picked back up within the same run.
// Deliberately separate from scrapingDogDown, which means "bad key / no
// credits" and drives that error message.
const SD_BREAKER_THRESHOLD = 5;
const SD_BREAKER_PROBE_EVERY = 50;
let sdConsecutiveFailures = 0;
let sdBreakerSkips = 0;

/**
 * Pure: should this call attempt Scrapingdog? Closed (attempt) until
 * `consecutiveFailures` reaches `threshold`; then open (skip), except every
 * `probeEvery`-th skipped call, which is let through as a probe.
 * @param {number} consecutiveFailures - SD failures since the last success
 * @param {number} skipsSinceOpen - calls skipped since the breaker opened
 */
function shouldAttemptScrapingdog(consecutiveFailures, skipsSinceOpen,
  { threshold = SD_BREAKER_THRESHOLD, probeEvery = SD_BREAKER_PROBE_EVERY } = {}) {
  if (consecutiveFailures < threshold) return true;
  return skipsSinceOpen > 0 && skipsSinceOpen % probeEvery === 0;
}

// Overridable for tests (points at a local mock server)
const SCRAPINGDOG_BASE_URL = process.env.SCRAPINGDOG_BASE_URL || 'https://api.scrapingdog.com/scrape';

// Circuit breaker: abort early if all sources are consistently failing
let consecutiveFailures = 0;
const CIRCUIT_BREAKER_THRESHOLD = 15; // After 15 consecutive failures across all sources, abort
let circuitBroken = false;

// Session stats
const stats = {
  redditDirect: 0,
  redditRss: 0,
  brightData: 0,
  scrapingDog: 0,
  scrapingBee: 0,
  rateLimits: 0,
  backoffRetries: 0,
  errors: 0
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Get current adaptive delay based on rate limit history
 */
function getAdaptiveDelay() {
  if (rateLimitCount >= 5) return DELAY_SLOW;
  if (rateLimitCount >= 2) return DELAY_CAUTIOUS;
  return DELAY_NORMAL;
}

/**
 * Enforce rate limit — wait until enough time has passed since last request
 */
async function enforceRateLimit() {
  const delay = getAdaptiveDelay();
  const elapsed = Date.now() - lastRequestTime;
  if (elapsed < delay) {
    await sleep(delay - elapsed);
  }
  lastRequestTime = Date.now();
}

// BRO-5916: ScrapingBee premium is 10 credits a call and was timing out on every
// call for days while every dispatch re-burned ~290 credits. Two breakers:
// cross-run (spend ledger says the last N SB Reddit calls all failed, so wait for
// a probe window) and in-run (SB_RUN_FAILURE_LIMIT straight failures).
let sbCrossRunVerdict = null; // computed once per process, lazily
let sbRunConsecutiveFailures = 0;

function sbBreakerBlock() {
  if (process.env.REDDIT_SB_COOLDOWN_DISABLED === '1') return null;
  if (sbRunBreakerOpen(sbRunConsecutiveFailures)) {
    return `ScrapingBee breaker open (${sbRunConsecutiveFailures} consecutive failures this run) — skipping`;
  }
  if (!sbCrossRunVerdict) {
    sbCrossRunVerdict = sbRedditVerdict(readLedgerTail());
    if (!sbCrossRunVerdict.allowed || sbCrossRunVerdict.probe) {
      console.warn(`  ScrapingBee Reddit cooldown: ${sbCrossRunVerdict.reason}`);
    }
  }
  if (!sbCrossRunVerdict.allowed) return `ScrapingBee cooling down across runs — ${sbCrossRunVerdict.reason}`;
  return null;
}

/**
 * Fetch via ScrapingBee (fallback)
 */
async function fetchViaScrapingBee(url) {
  if (require('./sb-switch').isScrapingBeeOff()) throw new Error('ScrapingBee is off (BRO-9399) and direct Reddit access failed');
  const apiKey = sbSwitchKey();
  if (!apiKey) {
    throw new Error('SCRAPINGBEE_API_KEY not set and direct Reddit access failed');
  }

  const blocked = sbBreakerBlock();
  if (blocked) throw new Error(blocked);

  stats.scrapingBee++;

  const apiUrl = `https://app.scrapingbee.com/api/v1/?api_key=${apiKey}&url=${encodeURIComponent(url)}&render_js=false&premium_proxy=true`;

  // premium_proxy=true bills 10 credits per attempt whatever the status — the
  // most expensive SB tier in the repo, and until now it wrote no ledger row,
  // so Reddit's SB spend was invisible to the weekly cost report.
  let _recorded = false;
  // ScrapingBee bills only requests it actually proxied: 401/402 (bad key /
  // no credits) and connection errors cost 0, everything else costs the tier
  // price whatever the target returned.
  // A body dropped after the headers was still proxied: pass the HTTP status as billedAs.
  const _rec = (success, status, billedAs = status) => {
    if (_recorded) return;
    _recorded = true;
    sbRunConsecutiveFailures = success ? 0 : sbRunConsecutiveFailures + 1;
    try { recordSbCall({ url, fn: 'json', success, status, credits: sbBilledCredits(billedAs, creditsFor('sb', 'premium')) }); } catch (_) {}
  };

  return new Promise((resolve, reject) => {
    const req = https.get(apiUrl, { timeout: 15000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', (err) => { _rec(false, 'error', res.statusCode); reject(err); });
      res.on('end', () => {
        if (res.statusCode === 200) {
          _rec(true, 200);
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            sbRunConsecutiveFailures += 1; // a 200 with a non-JSON body is not a working route
            reject(new Error(`ScrapingBee JSON parse failed: ${data.slice(0, 100)}`));
          }
        } else if (res.statusCode === 401 || res.statusCode === 402) {
          // ScrapingBee uses these for auth/billing problems. DON'T guess which:
          // a 401 can mean an invalid/expired key ("Invalid api key: ...") OR a
          // depleted account, and we have more than one SB account/key. Echo the
          // literal SB message + point at BOTH checks so the cause is never
          // misdiagnosed again (2026-06-21: a "credits exhausted (401)" label
          // sent debugging toward top-ups/OAuth when CI just had a stale key).
          scrapingBeeDown = true;
          _rec(false, res.statusCode);
          let sbMsg = data.slice(0, 200);
          try { sbMsg = JSON.parse(data).message || sbMsg; } catch (_) {}
          reject(new Error(
            `ScrapingBee ${res.statusCode}: ${sbMsg} — verify SCRAPINGBEE_API_KEY is current AND ` +
            `the account has credits (app.scrapingbee.com/api/v1/usage); disabling ScrapingBee`
          ));
        } else {
          _rec(false, res.statusCode);
          reject(new Error(`ScrapingBee HTTP ${res.statusCode}`));
        }
      });
    });
    req.on('error', (err) => { _rec(false, 'error'); reject(err); });
    req.on('timeout', () => { req.destroy(); _rec(false, 'timeout'); reject(new Error('ScrapingBee request timeout')); });
  });
}

/**
 * Fetch via Scrapingdog (cheap proxy tier, tried before ScrapingBee to
 * conserve SB credits — mirrors scripts/lib/scraper.js cost ordering).
 * Reddit JSON endpoints need no JS rendering, so dynamic=false. Starts at
 * the plain tier and escalates to premium/stealth when Scrapingdog's 400
 * response asks for it (see SD_TIERS above).
 */
async function fetchViaScrapingDog(url) {
  const apiKey = process.env.SCRAPINGDOG_API_KEY;
  if (!apiKey) {
    throw new Error('SCRAPINGDOG_API_KEY not set');
  }

  // Daily circuit breaker (BRO-364) — this was the one SD chokepoint NOT
  // consulting scrapingdog-caps.js (documented gap in that file's docstring),
  // so a tripped breaker never throttled Reddit's SD traffic and every call
  // here was invisible to check-provider-spend.js's attribution. Soft-fails
  // (throws, doesn't latch scrapingDogDown) so callers fall through to SB
  // exactly like a normal SD miss — mirrors fetchWithScrapingdog's shape.
  const sdBreakerVerdict = consultScrapingdog();
  if (!sdBreakerVerdict.allowed) {
    if (sdBreakerVerdict.firstBlock) {
      try { recordSdCall({ host: 'breaker', fn: 'day-cap', success: false, status: 'budget_capped', credits: 0 }); } catch (_) {}
    }
    throw new Error('Scrapingdog daily breaker tripped — skipping for this call');
  }

  if (!shouldAttemptScrapingdog(sdConsecutiveFailures, sdBreakerSkips)) {
    sdBreakerSkips++;
    throw new Error(`Scrapingdog breaker open (${sdConsecutiveFailures} consecutive failures) — skipping`);
  }
  if (sdConsecutiveFailures >= SD_BREAKER_THRESHOLD) sdBreakerSkips++; // this call is the probe

  while (true) {
    const tier = SD_TIERS[sdTierIndex];
    try {
      const result = await scrapingDogRequest(apiKey, url, tier);
      sdConsecutiveFailures = 0;
      sdBreakerSkips = 0;
      return result;
    } catch (e) {
      if (e.escalate && sdTierIndex < SD_TIERS.length - 1) {
        sdTierIndex++;
        console.warn(`  Scrapingdog ${tier.name} tier refused (${e.message.slice(0, 80)}...) — escalating to ${SD_TIERS[sdTierIndex].name} tier for this run`);
        continue;
      }
      sdConsecutiveFailures++;
      if (sdConsecutiveFailures === SD_BREAKER_THRESHOLD) {
        console.warn(`  Scrapingdog failed ${SD_BREAKER_THRESHOLD}x in a row — skipping it (probe every ${SD_BREAKER_PROBE_EVERY} calls) for this run`);
      }
      throw e;
    }
  }
}

/**
 * Single Scrapingdog API request at a given tier. Records exactly one ledger
 * row per call (BRO-364) — this was the SD chokepoint the spend ledger never
 * saw, so Reddit's credit spend (up to 10cr/call once escalated to
 * premium/stealth, latched for the rest of the run) was invisible to
 * check-provider-spend.js's attribution.
 */
function scrapingDogRequest(apiKey, url, tier) {
  stats.scrapingDog++;

  const params = new URLSearchParams({ api_key: apiKey, url, dynamic: 'false', ...tier.params });
  const apiUrl = `${SCRAPINGDOG_BASE_URL}?${params}`;
  const client = apiUrl.startsWith('http:') ? require('http') : https;

  // Once per call: a timeout mid-body also surfaces as an 'error' on the response.
  let recorded = false;
  const rec = (success, status, credits) => {
    if (recorded) return;
    recorded = true;
    try { recordSdCall({ url, fn: tier.name, success, status, credits }); } catch (_) {}
  };

  return new Promise((resolve, reject) => {
    // Explicit timeout (ship-check finding, BRO-364): without one, a hung SD
    // connection left this promise pending indefinitely — worse now that it
    // also blocks the ledger row that would have made the hang visible.
    // Mirrors scraper.js's fetchWithScrapingdog (45s, its longest observed
    // render/premium latency).
    const req = client.get(apiUrl, { timeout: 45000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', (e) => {
        // Dropped mid-body: SD had already answered, so a 200 is billed as one.
        rec(false, 'error', sdBilledCredits(res.statusCode === 200, tier.credits));
        reject(e);
      });
      res.on('end', () => {
        // Record once per response here so every branch below stays
        // billing-neutral (only the parse outcome, not the credit amount, may
        // still change per branch).
        // SD bills only successful requests (provider-telemetry sdBilledCredits;
        // its own 500 body says "You won't be charged"). BRO-4215: booking the
        // tier price on every response wrote ~190K phantom SD credits/week
        // from Reddit's failing stealth tier.
        rec(res.statusCode === 200, res.statusCode, sdBilledCredits(res.statusCode === 200, tier.credits));
        if (res.statusCode === 200) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            // Reddit sometimes ships JSON inside an HTML wrapper via proxies.
            // Scrapingdog's stealth tier renders in a real browser, so raw
            // JSON arrives as <body><pre>{...}</pre> with HTML-escaped
            // entities (&quot; for every quote — run 29876609047). Prefer the
            // <pre> content and unescape entities before parsing.
            const unescapeHtml = (t) => t
              .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
              .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
            const preMatch = data.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
            const candidates = [];
            if (preMatch) candidates.push(unescapeHtml(preMatch[1]));
            const jsonMatch = data.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
            if (jsonMatch) { candidates.push(jsonMatch[0], unescapeHtml(jsonMatch[0])); }
            for (const c of candidates) {
              try { resolve(JSON.parse(c)); return; } catch (_) { /* try next */ }
            }
            // Empty or HTML 200 = the plain tier got blocked by the target
            // (Reddit returns empty/interstitial bodies to datacenter proxies).
            // Escalate the tier ladder — same contract as the 400 stealth hint.
            const err = new Error(`Scrapingdog response not JSON: ${data.slice(0, 100)}`);
            err.escalate = true;
            reject(err);
          }
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          scrapingDogDown = true;
          reject(new Error(
            `Scrapingdog ${res.statusCode}: ${data.slice(0, 200)} — verify SCRAPINGDOG_API_KEY ` +
            `is current and the account has credits; disabling Scrapingdog for this run`
          ));
        } else {
          const err = new Error(`Scrapingdog HTTP ${res.statusCode} (${tier.name}): ${data.slice(0, 120)}`);
          // Any 400 escalates the tier ladder. The explicit "Stealth Mode"
          // hint was the original trigger, but SD also returns a generic 400
          // ("Something went wrong please try again!") from the premium tier
          // on Reddit (run 29876347401, 2026-07-21) where stealth succeeds.
          if (res.statusCode === 400) err.escalate = true;
          reject(err);
        }
      });
    });
    req.on('error', (e) => {
      // Connection-level failure — the request never reached SD's proxy, so
      // (unlike every branch above, which got a real HTTP response) nothing
      // was billed.
      rec(false, 'error', 0);
      reject(e);
    });
    req.on('timeout', () => {
      req.destroy();
      rec(false, 'timeout', 0);
      reject(new Error('Scrapingdog request timeout'));
    });
  });
}

/**
 * Reddit RSS/Atom fallback for search endpoints. Reddit's `.rss` feeds are
 * public, unauthenticated, and (per 2026-07-21 probe from a residential IP,
 * see Notion 3a5637c5) return 200 with real entries where the `.json` API
 * hard-403s. Free and independent of every proxy budget (BD/SD/SB) — tried
 * BEFORE the paid proxy chain in switchToProxy(). Search and post-comments
 * URLs have an RSS sibling (comments: BRO-5916, `<id>/.rss`); listings don't,
 * so callers gate on rssEligible() (opt-in via opts.allowRss) before invoking.
 */
const XML_ENTITIES = [
  [/&quot;/g, '"'], [/&#0?39;/g, "'"], [/&apos;/g, "'"],
  [/&lt;/g, '<'], [/&gt;/g, '>'], [/&amp;/g, '&'],
];
function decodeXmlEntities(text) {
  // Numeric refs first (Reddit emits `&#32;` around "submitted by", `&#x200B;`, `&#8217;`)
  const codePoint = (m, n) => (n <= 0x10ffff ? String.fromCodePoint(n) : m);
  const numeric = (text || '')
    .replace(/&#(\d+);/g, (m, d) => { const c = Number(d); return codePoint(m, c); })
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { const c = Number('0x' + h); return codePoint(m, c); });
  return XML_ENTITIES.reduce((t, [re, rep]) => t.replace(re, rep), numeric);
}

/**
 * HTML (already XML-unescaped once) to line-preserving markdown-ish text:
 * block tags become newlines and bold/italic become ** / *, so callers that
 * parse selftext line by line (e.g. "***Show***" headings in the Boring Waltz
 * posts) still see line structure. The trailing "submitted by /u/x" footer
 * Reddit appends to every entry is cut.
 */
function htmlToMarkdownText(html) {
  const withBreaks = (html || '')
    .replace(/<\/?(strong|b)>/gi, '**')
    .replace(/<\/?(em|i)>/gi, '*')
    .replace(/<br\s*\/?>|<\/(p|li|h[1-6]|tr|div|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const lines = decodeXmlEntities(withBreaks).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim());
  const footer = lines.findIndex((l) => /^submitted by\s+\/?u\//i.test(l));
  const body = footer >= 0 ? lines.slice(0, footer) : lines;
  return body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripHtmlTags(html) {
  return decodeXmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Rewrite a reddit `.json` search URL to its `.rss` equivalent, capping limit at 25 (RSS feed cap). */
function toRssUrl(jsonUrl) {
  const u = new URL(jsonUrl);
  // /comments/<id>.json -> /comments/<id>/.rss (the `<id>.rss` form does not exist)
  // Listings (/r/x/new.json, /user/x/submitted.json) use the same <path>/.rss form (BRO-5987)
  u.pathname = (/\/comments\/[a-z0-9]+\.json$/i.test(u.pathname) || isListingUrl(jsonUrl))
    ? u.pathname.replace(/\/?\.json$/, '/.rss')
    : u.pathname.replace(/\.json$/, '.rss');
  const limit = parseInt(u.searchParams.get('limit'), 10);
  if (Number.isFinite(limit) && limit > 25) u.searchParams.set('limit', '25');
  u.searchParams.delete('raw_json'); // JSON-only param, meaningless for RSS
  return u.toString();
}

/**
 * Parse a reddit search.rss Atom feed into the same shape fetchWithFallback
 * callers already expect from the JSON API: { data: { children: [{ kind:
 * 't3', data: {...} }], after: null } }. RSS entries carry no score/vote
 * count and only an HTML content blob (no separate title/selftext split
 * beyond title), so those fields are best-effort/undefined rather than
 * absent-as-zero — callers already treat `score`/`num_comments` as optional.
 * Returns null if the body has no <entry> blocks (not a valid Atom feed).
 */
function parseRedditAtom(xml) {
  const entryBlocks = xml.match(/<entry>[\s\S]*?<\/entry>/g);
  if (!entryBlocks || entryBlocks.length === 0) return null;

  const children = entryBlocks.map((block) => {
    const linkMatch = block.match(/<link[^>]*href="([^"]*)"/);
    const href = linkMatch ? decodeXmlEntities(linkMatch[1]) : '';
    const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
    const authorMatch = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/);
    const publishedMatch = block.match(/<published>([\s\S]*?)<\/published>/) || block.match(/<updated>([\s\S]*?)<\/updated>/);
    const contentMatch = block.match(/<content[^>]*>([\s\S]*?)<\/content>/);

    const postIdMatch = href.match(/\/comments\/([a-z0-9]+)\//i);
    const subredditMatch = href.match(/\/r\/([^/]+)\//i);
    const contentText = contentMatch ? stripHtmlTags(decodeXmlEntities(contentMatch[1])) : '';
    const numCommentsMatch = contentText.match(/\[(\d+)\s+comments?\]/i);
    let author = authorMatch ? decodeXmlEntities(authorMatch[1]).trim() : undefined;
    if (author) author = author.replace(/^\/u\//, '');

    const parsedTs = publishedMatch ? Date.parse(publishedMatch[1]) : NaN;

    return {
      kind: 't3',
      data: {
        name: postIdMatch ? `t3_${postIdMatch[1]}` : undefined,
        id: postIdMatch ? postIdMatch[1] : undefined,
        subreddit: subredditMatch ? subredditMatch[1] : undefined,
        permalink: href ? new URL(href).pathname : undefined,
        title: titleMatch ? decodeXmlEntities(titleMatch[1]).trim() : '',
        selftext: contentMatch ? htmlToMarkdownText(decodeXmlEntities(contentMatch[1])) : '',
        author,
        created_utc: Number.isFinite(parsedTs) ? parsedTs / 1000 : undefined,
        num_comments: numCommentsMatch ? parseInt(numCommentsMatch[1], 10) : undefined,
        _viaRss: true, // no score, `\~` arrives unescaped, capped at 25 with no cursor
      },
    };
  }).filter((c) => c.data.id); // drop entries we couldn't extract a post ID from

  if (children.length < entryBlocks.length) {
    console.warn(`  Reddit RSS: dropped ${entryBlocks.length - children.length}/${entryBlocks.length} entries (no parseable comments permalink)`);
  }

  return { data: { children, after: null } };
}

/**
 * Fetch a reddit search.rss feed via native fetch() (same TLS-fingerprint
 * trick as fetchRedditDirect). Shares the adaptive rate-limit clock with the
 * JSON path (enforceRateLimit) so repeated per-show calls in a pipeline loop
 * don't hammer Reddit at zero pacing, and a 429 here escalates the SAME
 * backoff the JSON path uses — RSS getting rate-limited is still "Reddit is
 * rate-limiting us," not a separate problem.
 */
// RSS is free and independent of every proxy budget, but lossy: search caps at
// 25 results with no cursor, comments carry no score/nesting. Every caller must
// opt in (opts.allowRss) so score-ranking callers never get silently degraded data.
function rssEligible(url, opts = {}) {
  if (process.env.REDDIT_RSS_DISABLED === '1') return false; // kill switch
  return Boolean(opts.allowRss) && (url.includes('/search.json') || isCommentsUrl(url) || isListingUrl(url));
}

// Subreddit sort listings and a user's submitted posts (BRO-5987). Capped at 25
// with no cursor, so callers that page (Boring Waltz page 2) simply get one page.
function isListingUrl(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return false; }
  return /^\/r\/[^/]+\/(hot|new|rising|top|controversial)\/?\.json$/i.test(path)
    || /^\/user\/[^/]+\/submitted\/?\.json$/i.test(path);
}

function isCommentsUrl(url) {
  return /\/comments\/[a-z0-9]+\.json(\?|$)/i.test(url);
}

/**
 * Parse a post's comments.rss Atom feed into the JSON API's two-listing shape
 * ([postListing, commentsListing]) so flattenComments() works unchanged.
 * Entries carry no score (0) and no reply nesting; the first entry is the
 * post itself (t3_) and is dropped. Returns null when the body has no <entry>.
 */
function parseRedditCommentsAtom(xml) {
  const entryBlocks = xml.match(/<entry>[\s\S]*?<\/entry>/g);
  if (!entryBlocks || entryBlocks.length === 0) return null;
  const children = [];
  for (const block of entryBlocks) {
    const idMatch = block.match(/<id>t1_([a-z0-9]+)<\/id>/i);
    if (!idMatch) continue;
    const authorMatch = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/);
    const contentMatch = block.match(/<content[^>]*>([\s\S]*?)<\/content>/);
    const body = contentMatch ? stripHtmlTags(decodeXmlEntities(contentMatch[1])) : '';
    const author = authorMatch ? decodeXmlEntities(authorMatch[1]).trim().replace(/^\/u\//, '') : undefined;
    children.push({ kind: 't1', data: { id: idMatch[1], author, body, score: 0 } });
  }
  return [{ data: { children: [] } }, { data: { children } }];
}

async function fetchViaRedditRSS(url) {
  const rssUrl = toRssUrl(url);
  // Reddit's unauthenticated RSS bucket is ~1 request/minute per IP
  // (x-ratelimit-remaining 0 after one call, x-ratelimit-reset ~60s). Honour
  // the reset header instead of failing: a 429 just means "wait N seconds".
  const parsedWaits = parseInt(process.env.REDDIT_RSS_429_MAX_WAITS, 10);
  const MAX_RSS_WAITS = Number.isFinite(parsedWaits) ? parsedWaits : 2;
  for (let attempt = 0; ; attempt++) {
    await enforceRateLimit();
    const res = await fetch(rssUrl, {
      signal: AbortSignal.timeout(60000),
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/atom+xml, application/rss+xml, text/xml',
      },
    });
    if (res.status === 429) {
      rateLimitCount++;
      stats.rateLimits++;
      const resetS = parseFloat(res.headers.get('x-ratelimit-reset'));
      if (attempt < MAX_RSS_WAITS) {
        const waitS = Math.min(90, (Number.isFinite(resetS) ? resetS : 30) + 1);
        console.warn(`  Reddit RSS 429, waiting ${waitS}s for the rate-limit window...`);
        await sleep(waitS * 1000);
        continue;
      }
      throw new Error('Reddit RSS HTTP 429 rate limited');
    }
    if (res.status !== 200) {
      throw new Error(`Reddit RSS HTTP ${res.status}`);
    }
    const xml = await res.text();
    let parsed = isCommentsUrl(url) ? parseRedditCommentsAtom(xml) : parseRedditAtom(xml);
    // A well-formed feed with zero entries is a legitimate empty result (no
    // matching posts/comments), same as the JSON API's empty children. Only a
    // non-feed body (HTML block page) is a failure — treating empty as failure
    // sent every no-result query on to the paid proxies (BRO-5916).
    if (!parsed && /<feed[\s>]/.test(xml)) {
      parsed = isCommentsUrl(url)
        ? [{ data: { children: [] } }, { data: { children: [] } }]
        : { data: { children: [], after: null } };
    }
    if (!parsed) {
      throw new Error(`Reddit RSS response not a parseable Atom feed: ${xml.slice(0, 150)}`);
    }
    stats.redditRss++;
    return parsed;
  }
}

/**
 * Fetch via Bright Data (primary proxy fallback)
 * Sends params in POST body (API validates body, not query params).
 * Uses BRIGHTDATA_ZONE (default web_unlocker2 — matches scraper.js; mcp_unlocker was deleted in the 2026 zone migration).
 */
async function fetchViaBrightData(url) {
  const token = process.env.BRIGHTDATA_TOKEN;
  if (!token) return null; // Not available

  // Daily breaker / per-run budget (BRO-3067) — mirrors scraper.js
  // fetchWithBrightData. Soft-fails (throws, doesn't latch brightDataDown) so
  // the caller falls through to Scrapingdog/ScrapingBee like a normal BD miss.
  const zone0 = process.env.BRIGHTDATA_ZONE || 'web_unlocker2';
  const bdVerdict = consultBrightData({ zone: zone0 });
  if (!bdVerdict.allowed) {
    if (bdVerdict.firstBlock) {
      try { recordBdCall({ url, fn: 'web-unlocker', success: false, status: 'budget_capped', purpose: 'budget_capped' }); } catch (_) {}
    }
    if (bdVerdict.reason === 'budget') brightDataCapped = true;
    throw new Error(`Bright Data ${bdVerdict.reason} cap reached — skipping for this call`);
  }

  stats.brightData++;

  // Try zone from env (default: web_unlocker2)
  const zones = [zone0];

  for (const zone of zones) {
    try {
      return await brightDataRequest(token, zone, url);
    } catch (e) {
      if (e.permanent) {
        brightDataDown = true;
        throw e;
      }
      console.warn(`  Bright Data ${zone}: ${e.message}`);
    }
  }

  brightDataDown = true;
  throw new Error('Bright Data: all zones failed');
}

/**
 * Single Bright Data API request — params in POST body
 */
function brightDataRequest(token, zone, url) {
  const body = JSON.stringify({ zone, url, format: 'raw' });

  return new Promise((resolve, reject) => {
    const req = https.request('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', reject);
      res.on('end', () => {
        try { recordBdCall({ url, fn: 'web-unlocker', success: res.statusCode === 200, status: res.statusCode, purpose: 'reddit' }); } catch (_) {}
        // Check for permanent zone errors in headers (zone disabled, trial exhausted, wrong type)
        const brdErrCode = res.headers['x-brd-err-code'];
        if (brdErrCode === 'client_10002' || brdErrCode === 'client_10090') {
          const brdErrMsg = res.headers['x-brd-err-msg'] || res.headers['x-brd-error'] || brdErrCode;
          const err = new Error(`Bright Data zone permanently unavailable: ${brdErrMsg}`);
          err.permanent = true;
          reject(err);
          return;
        }

        if (res.statusCode === 200) {
          if (!data) {
            // Empty body — zone error not caught by status code
            reject(new Error('response not JSON: (empty body)'));
            return;
          }
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            // Try to extract JSON from HTML wrapper
            const jsonMatch = data.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
            if (jsonMatch) {
              try { resolve(JSON.parse(jsonMatch[0])); return; } catch (_) { /* fall through */ }
            }
            reject(new Error(`response not JSON: ${data.slice(0, 200)}`));
          }
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          const err = new Error(`${res.statusCode} auth/quota issue`);
          err.permanent = true;
          reject(err);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.setTimeout(60000, () => req.destroy(new Error('request timed out after 60s idle')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Fetch URL directly from Reddit
 * Uses native fetch() (Node 18+) which has a different TLS fingerprint than
 * https.get() — Reddit blocks https.get() but allows fetch().
 */
async function fetchRedditDirect(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(60000),
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json'
    }
  });

  if (res.status === 200) {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      stats.redditDirect++;
      return parsed;
    } catch (e) {
      if (text.includes('<html') || text.includes('<!DOCTYPE')) {
        throw { code: 'HTML_RESPONSE', message: 'Reddit returned HTML instead of JSON' };
      }
      throw new Error(`JSON parse failed: ${text.slice(0, 100)}`);
    }
  } else if (res.status === 429) {
    throw { code: 'RATE_LIMITED', statusCode: 429 };
  } else if (res.status === 403) {
    throw { code: 'FORBIDDEN', statusCode: 403 };
  } else {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 100)}`);
  }
}

/**
 * Fetch URL with direct Reddit access, fallback to ScrapingBee
 */
let missingCredsNoted = false;
/** The credentials-missing message (BRO-7337): says plainly not to ask the owner for an app. */
function missingOauthCredsMessage() {
  return `Reddit OAuth credentials are not set; using the proxy chain. ${NEVER_ASK_REDDIT_APP}`;
}
function hasOauthCreds() {
  const has = Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
  if (!has && !missingCredsNoted) { missingCredsNoted = true; console.log(`  ${missingOauthCredsMessage()}`); }
  return has && !oauthDown;
}

/** Fetch (and cache) an app-only OAuth token via client_credentials. */
function getOauthToken() {
  if (oauthToken && Date.now() < oauthTokenExpiry - 60_000) {
    return Promise.resolve(oauthToken);
  }
  const body = 'grant_type=client_credentials';
  const basic = Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString('base64');
  const u = new URL(REDDIT_TOKEN_URL);
  const client = u.protocol === 'http:' ? require('http') : https;
  return new Promise((resolve, reject) => {
    const req = client.request(u, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basic}`,
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          if (res.statusCode === 401 || res.statusCode === 403) oauthDown = true;
          reject(new Error(`Reddit OAuth token ${res.statusCode}: ${data.slice(0, 120)} — ${NEVER_ASK_REDDIT_APP}`));
          return;
        }
        try {
          const j = JSON.parse(data);
          oauthToken = j.access_token;
          oauthTokenExpiry = Date.now() + (j.expires_in || 3600) * 1000;
          resolve(oauthToken);
        } catch (e) { reject(new Error(`Reddit OAuth token parse failed: ${data.slice(0, 80)}`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Reddit OAuth token request timed out after 30s'))); // BRO-5261
    req.end(body);
  });
}

/** Fetch a reddit .json URL via oauth.reddit.com with a bearer token. */
async function fetchViaOauth(url, isRetry = false) {
  const token = await getOauthToken();
  const oauthUrl = url.replace(/https:\/\/(www|old)\.reddit\.com/, REDDIT_OAUTH_BASE);
  const u = new URL(oauthUrl);
  const client = u.protocol === 'http:' ? require('http') : https;
  stats.redditDirect++;
  return new Promise((resolve, reject) => {
    client.get(u, { headers: { 'Authorization': `Bearer ${token}`, 'User-Agent': USER_AGENT } }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('error', reject);
      res.on('end', async () => {
        if (res.statusCode === 200) {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error(`Reddit OAuth response not JSON: ${data.slice(0, 80)}`)); }
        } else if (res.statusCode === 401 && !isRetry) {
          // Token expired server-side — refresh once
          oauthToken = null;
          oauthTokenExpiry = 0;
          try { resolve(await fetchViaOauth(url, true)); } catch (e2) { reject(e2); }
        } else if (res.statusCode === 401 && isRetry) {
          // Fresh token also rejected — app suspended/blocked. Latch so the
          // fleet doesn't pay a doomed mint + double-401 on every call.
          oauthDown = true;
          reject(new Error('Reddit OAuth 401 with fresh token — app blocked/suspended; disabling OAuth for this run'));
        } else if (res.statusCode === 429) {
          rateLimitCount++;
          stats.rateLimits++;
          reject(new Error('Reddit OAuth 429 rate limited'));
        } else {
          reject(new Error(`Reddit OAuth HTTP ${res.statusCode}: ${data.slice(0, 80)}`));
        }
      });
    }).on('error', reject).setTimeout(45000, function () { this.destroy(new Error('Reddit OAuth request timed out after 45s')); }); // BRO-5261
  });
}

async function fetchWithFallback(url, retryCount = 0, opts = {}) {
  // BRO-7337: Reddit is retired. Refuse before the circuit breaker and any network call, so a
  // refusal neither spends proxy credits nor counts as a provider failure.
  if (isRedditRetired()) throw new RedditRetiredError();
  // Circuit breaker: if too many consecutive failures, stop wasting time
  if (circuitBroken) {
    throw new Error('Circuit breaker open: all Reddit sources failing consistently. Aborting to save time.');
  }

  try {
    const result = await _fetchWithFallbackInner(url, retryCount, opts);
    // Success — reset circuit breaker counter
    consecutiveFailures = 0;
    return result;
  } catch (e) {
    consecutiveFailures++;
    if (consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD && !circuitBroken) {
      circuitBroken = true;
      console.error(`\n⚠ CIRCUIT BREAKER: ${consecutiveFailures} consecutive failures across all Reddit sources. Stopping further requests to avoid wasting the remaining timeout.`);
    }
    throw e;
  }
}

async function _fetchWithFallbackInner(url, retryCount = 0, opts = {}) {
  // Official OAuth API first when credentials exist — free, uncapped enough
  // (100/min), no proxy needed. Falls through to the proxy chain on failure.
  if (hasOauthCreds()) {
    try {
      // OAuth-specific spacing (not enforceRateLimit): decoupled from the
      // proxy path's clock so an OAuth failure that falls through doesn't
      // double-wait, and 100/min headroom doesn't crawl at proxy pace.
      const gap = OAUTH_DELAY - (Date.now() - lastOauthRequestTime);
      if (gap > 0) await sleep(gap);
      lastOauthRequestTime = Date.now();
      return await fetchViaOauth(url);
    } catch (e) {
      console.warn(`  Reddit OAuth failed: ${e.message}`);
    }
  }

  // Check if we should try Reddit direct again after cooldown
  if (useScrapingBee && (Date.now() - scrapingBeeSwitchTime) > SCRAPINGBEE_COOLDOWN) {
    console.log('  Cooldown elapsed, retrying Reddit direct...');
    useScrapingBee = false;
  }

  // If in proxy mode, try proxies first (free RSS ahead of the paid ones)
  if (useScrapingBee) {
    if (rssEligible(url, opts)) {
      try {
        return await fetchViaRedditRSS(url);
      } catch (e) {
        console.warn(`  Reddit RSS failed: ${e.message}`);
        opts = { ...opts, rssTried: true };
      }
    }
    // Try Bright Data (primary proxy)
    if (process.env.BRIGHTDATA_TOKEN && !brightDataDown && !brightDataCapped) {
      try {
        return await fetchViaBrightData(url);
      } catch (e) {
        console.warn(`  Bright Data failed: ${e.message}`);
      }
    }
    // Try Scrapingdog (cheap tier, before ScrapingBee to conserve SB credits)
    if (process.env.SCRAPINGDOG_API_KEY && !scrapingDogDown) {
      try {
        return await fetchViaScrapingDog(url);
      } catch (e) {
        console.warn(`  Scrapingdog failed: ${e.message}`);
      }
    }
    // Try ScrapingBee (last proxy resort)
    if (sbSwitchKey() && !scrapingBeeDown) {
      try {
        return await fetchViaScrapingBee(url);
      } catch (e) {
        console.warn(`  ScrapingBee failed: ${e.message}. Trying Reddit direct...`);
        useScrapingBee = false;
      }
    }
  }

  // All proxy sources down — fail fast instead of looping
  if (useScrapingBee && scrapingBeeDown && (brightDataDown || brightDataCapped) && scrapingDogDown) {
    stats.errors++;
    throw new Error('All sources unavailable: Reddit (403), Bright Data (down), Scrapingdog (down), ScrapingBee (down — see prior 401/402 reason)');
  }

  // Try Reddit direct
  await enforceRateLimit();

  try {
    return await fetchRedditDirect(url);
  } catch (e) {
    if (e.code === 'RATE_LIMITED') {
      rateLimitCount++;
      stats.rateLimits++;
      const delay = Math.min(120000, 30000 * Math.pow(2, retryCount)); // 30s → 60s → 120s
      console.warn(`  Rate limited (429), count: ${rateLimitCount}, waiting ${delay / 1000}s (delay now ${getAdaptiveDelay() / 1000}s)...`);

      if (retryCount < MAX_RETRIES) {
        stats.backoffRetries++;
        await sleep(delay);
        return _fetchWithFallbackInner(url, retryCount + 1, opts);
      }
      // Max retries — try proxies
      return switchToProxy(url, opts);
    }

    if (e.code === 'FORBIDDEN' || e.code === 'HTML_RESPONSE') {
      console.warn(`  Reddit ${e.code}, switching to proxy`);
      return switchToProxy(url, opts);
    }

    // Other errors
    stats.errors++;
    throw e;
  }
}

/**
 * Switch to proxy fallback chain: Bright Data → Scrapingdog → ScrapingBee
 */
async function switchToProxy(url, opts = {}) {
  // RSS fallback first: free, unauthenticated, and independent of every
  // proxy's credit budget. Only search endpoints have a .rss sibling.
  // Opt-in only (opts.allowRss) — RSS caps at 25 results with no real `after`
  // cursor (parseRedditAtom always returns after:null), which would silently
  // truncate callers that paginate for deep result sets (searchAllPosts via
  // searchSubreddit, used by scrape-reddit-sentiment.js requesting up to 300).
  // Opted in by brand-mention-sources.js (a capped counter) and, since BRO-5916,
  // scrape-reddit-sentiment.js (search + comments; it guards lossy samples).
  if (rssEligible(url, opts) && !opts.rssTried) {
    try {
      console.warn('  Reddit JSON blocked — trying free RSS fallback...');
      return await fetchViaRedditRSS(url);
    } catch (e) {
      console.warn(`  Reddit RSS fallback failed: ${e.message}`);
    }
  }

  useScrapingBee = true;
  scrapingBeeSwitchTime = Date.now();

  // Try Bright Data first (subject to the BD daily breaker/per-run budget)
  if (process.env.BRIGHTDATA_TOKEN && !brightDataDown && !brightDataCapped) {
    try {
      console.warn('  Switching to Bright Data proxy (will retry Reddit direct after 5 min cooldown)');
      return await fetchViaBrightData(url);
    } catch (e) {
      console.warn(`  Bright Data failed: ${e.message}`);
    }
  }

  // Try Scrapingdog (cheap tier, before ScrapingBee to conserve SB credits)
  if (process.env.SCRAPINGDOG_API_KEY && !scrapingDogDown) {
    try {
      console.warn('  Falling back to Scrapingdog');
      return await fetchViaScrapingDog(url);
    } catch (e) {
      console.warn(`  Scrapingdog failed: ${e.message}`);
    }
  }

  // Try ScrapingBee
  if (sbSwitchKey() && !scrapingBeeDown) {
    console.warn('  Falling back to ScrapingBee');
    return fetchViaScrapingBee(url);
  }

  // All proxies down
  stats.errors++;
  const reasons = [];
  if (brightDataDown) reasons.push('Bright Data (auth/quota)');
  if (brightDataCapped) reasons.push('Bright Data (per-run budget spent)');
  if (scrapingDogDown) reasons.push('Scrapingdog (down — invalid key or credits; see prior 401/403)');
  if (scrapingBeeDown) reasons.push('ScrapingBee (down — invalid key or credits; see prior 401/402)');
  if (!process.env.BRIGHTDATA_TOKEN) reasons.push('Bright Data (no token)');
  if (!process.env.SCRAPINGDOG_API_KEY) reasons.push('Scrapingdog (no key)');
  if (!sbSwitchKey()) reasons.push('ScrapingBee (no key)');
  throw new Error(`Reddit blocked and all proxies unavailable: ${reasons.join(', ')}`);
}

/**
 * Search subreddit for posts matching query
 */
async function searchSubreddit(subreddit, query, options = {}) {
  const { sort = 'relevance', time = 'all', limit = 100, after = null, allowRss = false } = options;

  const params = new URLSearchParams({
    q: query,
    restrict_sr: 'on',
    sort,
    t: time,
    limit: String(Math.min(limit, 100)),
    raw_json: '1'
  });

  if (after) params.set('after', after);

  const url = `https://www.reddit.com/r/${subreddit}/search.json?${params}`;
  return fetchWithFallback(url, 0, { allowRss });
}

/**
 * Get comments from a specific post
 */
async function getPostComments(subreddit, postId, options = {}) {
  const { limit = 500, depth = 10, allowRss = false } = options;
  const url = `https://www.reddit.com/r/${subreddit}/comments/${postId}.json?limit=${limit}&depth=${depth}&raw_json=1`;
  return fetchWithFallback(url, 0, { allowRss });
}

/**
 * Flatten nested comment tree into array
 */
function flattenComments(response) {
  const comments = [];

  function extractComments(children) {
    if (!children) return;
    for (const child of children) {
      if (child.kind === 't1' && child.data) {
        const { id, author, body, score } = child.data;
        if (body && body !== '[deleted]' && body !== '[removed]') {
          comments.push({ id, author, body, score: score || 0 });
        }
        if (child.data.replies?.data?.children) {
          extractComments(child.data.replies.data.children);
        }
      }
    }
  }

  if (Array.isArray(response) && response[1]?.data?.children) {
    extractComments(response[1].data.children);
  }
  return comments;
}

/**
 * Search for all posts matching query with pagination
 */
async function searchAllPosts(subreddit, query, maxResults = 500, { allowRss = false } = {}) {
  const allPosts = [];
  let after = null;

  while (allPosts.length < maxResults) {
    const response = await searchSubreddit(subreddit, query, { after, limit: 100, allowRss });
    const posts = response.data?.children || [];

    if (posts.length === 0) break;

    allPosts.push(...posts.map(p => p.data));
    after = response.data?.after;

    if (!after) break;

    if (allPosts.length % 100 === 0) {
      console.log(`    Fetched ${allPosts.length} posts...`);
    }
  }

  return allPosts.slice(0, maxResults);
}

/**
 * Collect comments from multiple posts
 */
async function collectCommentsFromPosts(subreddit, posts, maxComments = 1000, perPostMax = Infinity, { allowRss = false } = {}) {
  const allComments = [];

  for (const post of posts) {
    if (allComments.length >= maxComments) break;

    try {
      const response = await getPostComments(subreddit, post.id, { allowRss });
      const comments = flattenComments(response);
      // Cap any single post's contribution — a high-comment roundup/megathread
      // that slips past the title guard can't dominate the sentiment sample.
      const kept = Number.isFinite(perPostMax) ? comments.slice(0, perPostMax) : comments;
      // Stamp each comment with the thread it came from. The relevance classifier
      // uses the post title to tell whether the thread is actually about the target
      // PRODUCTION (vs. a novel/film/common phrase that merely shares the show's
      // name), so an ambiguous "I saw it" in an off-topic thread is rejected instead
      // of blindly attributed. See buzz-classifier.buildPrompt.
      for (const c of kept) {
        c.postTitle = post.title || '';
        c.postId = post.id;
      }
      allComments.push(...kept);

      if (allComments.length % 200 === 0) {
        console.log(`    Collected ${allComments.length} comments...`);
      }
    } catch (e) {
      console.warn(`    Failed to get comments for post ${post.id}: ${e.message}`);
    }
  }

  return allComments.slice(0, maxComments);
}

/**
 * Get session stats
 */
function getStats() {
  return { ...stats, rateLimitCount, usingScrapingBee: useScrapingBee, circuitBroken, consecutiveFailures };
}

/**
 * Reset state (for testing)
 */
function resetFallbackState() {
  oauthToken = null;
  oauthTokenExpiry = 0;
  oauthDown = false;
  useScrapingBee = false;
  scrapingBeeDown = false;
  brightDataDown = false;
  brightDataCapped = false;
  scrapingDogDown = false;
  sdTierIndex = 0;
  sdConsecutiveFailures = 0;
  sdBreakerSkips = 0;
  sbCrossRunVerdict = null;
  sbRunConsecutiveFailures = 0;
  scrapingBeeSwitchTime = 0;
  rateLimitCount = 0;
  lastRequestTime = 0;
  circuitBroken = false;
  consecutiveFailures = 0;
  Object.keys(stats).forEach(k => stats[k] = 0);
}

module.exports = {
  fetchViaOauth,
  missingOauthCredsMessage,
  isRedditRetired,
  RedditRetiredError,
  _oauthState: () => ({ oauthDown, hasCreds: hasOauthCreds() }),
  searchSubreddit,
  getPostComments,
  flattenComments,
  searchAllPosts,
  collectCommentsFromPosts,
  getStats,
  resetFallbackState,
  fetchWithFallback,
  fetchViaScrapingBee,
  fetchViaScrapingDog,
  fetchViaBrightData,
  shouldAttemptScrapingdog,
  fetchViaRedditRSS,
  toRssUrl,
  isListingUrl,
  rssEligible,
  htmlToMarkdownText,
  parseRedditAtom,
  parseRedditCommentsAtom,
  isCommentsUrl,
  switchToProxy
};
