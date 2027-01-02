/**
 * URL Discovery via Google SERP (shared module)
 *
 * Default provider chain: Bright Data ($0.0015/q, async 4-20s) → ScrapingBee (25 credits/q, sync 1-3s).
 * With preferSpeed=true: ScrapingBee first → Bright Data fallback.
 *
 * Used by:
 * - collect-review-texts.js (full text collection — has its own inline copy)
 * - rediscover-review-urls.js (URL rediscovery pre-processing)
 * - opening-night-poller.js (passes emptyAuthoritative:false — an empty SERP
 *   result there may mean "not published yet," not a genuine zero. Runs
 *   preferSpeed:false since its SERP only fires after a 3h gate, latency
 *   no longer being the binding constraint by then.)
 */

const fs = require('fs');
require('./cloud-proxy'); // BRO-6258: route ScrapingBee through the cloud egress proxy
const path = require('path');
const scraper = require('./scraper');
const { isScrapingBeeOff } = require('./sb-switch'); // BRO-8330: global SB off switch
// Explicit option key wins over the env key (original precedence); the switch blanks both.
const sbSwitchKey = (_env, cand) => (isScrapingBeeOff() ? '' : (cand || process.env.SCRAPINGBEE_API_KEY || ''));
const { domainMatchesExpected, setRegistryDomainAliases } = scraper;
const { isUrlYearOutsideWindow, hasTryoutUrlMarker } = require('./content-filters');
const { shouldRetryUndated, rowsThatCouldAnswer, isEarlierStagingUrl, DATE_FILTER_BLIND_OUTLETS } = require('./serp-undated-retry'); // BRO-10112
const { isLondonMarket } = require('./venue-classification');
const { reviewSearchKeyword } = require('./opening-night-discovery-policy');
const { urlLooksLikeReview, isSluglessReviewUrl } = require('./review-guards');
const { resolveOutletFromUrlIfPathInformed, timeoutEditionMismatch } = require('./review-normalization');
const { validateSerpCandidate } = require('./serp-candidate-validator');
const { evaluateSerpAcceptance, downgradeBaselineUrl } = require('./serp-review-acceptance');
const { isTransientScrapingdogError, scrapingdogErrorMessage } = require('./sd-transient-error');
const { isTimeOutLondonListing } = require('./timeout-london-url');
const { isBlockedReviewUrl } = require('./domain-filters');
const { resolveSerpLink, dropUnresolvableSerpResults } = require('./unresolvable-url');
const { recordBdCall, recordSdCall, recordSbCall } = require('./bd-telemetry');
const { serpQueryHash } = require('./provider-telemetry');
const { sdBilledCredits, withSpendFallback, withSpendShow, withSpendOutlet, currentSpendShowId } = require('./provider-telemetry');
const { showIdInPressWindow } = require('./serp-press-window-empty'); // BRO-9733
const { nonReviewTerm } = require('./serp-non-review-terms');
const { sbSerpMarketSkips } = require('./sb-market-gate');
const { consultBrightData } = require('./brightdata-caps');
const { consultScrapingdog, pressNightCapStatus } = require('./scrapingdog-caps');
const { consultScrapingbee } = require('./scrapingbee-caps');
const { creditsFor } = require('./provider-credits');

// Scrapingdog SERP — cheap primary ahead of BD/SB SERP. Google Light Search =
// 5 credits (~$0.45/1k) vs BD SERP (~$1.50/1k). Default ON (see scraper.js for
// the rollout rationale — same env var, same decision); set
// SCRAPER_USE_SCRAPINGDOG=0 to opt out.
const SCRAPINGDOG_API_KEY = process.env.SCRAPINGDOG_API_KEY;
const USE_SCRAPINGDOG = process.env.SCRAPER_USE_SCRAPINGDOG !== '0';

// Derive outlet-to-domain mapping from outlet-registry.json (single source of truth)
// Maps outlet IDs + aliases → primary domain for SERP URL discovery
// Also builds domainAliases map for domain matching (e.g., 1minutecritic.com → oneminutecritic.com)
const { foldDiacritics } = require('./title-match');

// Worktrees never have their own data/ (gitignored + symlinked in the main
// checkout, not copied on EnterWorktree), so the __dirname-relative path below
// resolves to a worktree root with no outlet-registry.json. Fall back to the
// canonical repo — same idiom audit-placeholder-venues.js's loadShows() uses
// (task #983).
const { MAIN_REPO_ROOT: CANONICAL_REPO } = require('./repo-root');

function buildOutletDomains() {
  const local = path.join(__dirname, '..', '..', 'data', 'outlet-registry.json');
  const registryPath = fs.existsSync(local) ? local : path.join(CANONICAL_REPO, 'data', 'outlet-registry.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const outlets = registry.outlets || registry;
  const map = {};
  const aliasMap = {}; // domain → Set of equivalent domains (from domainAliases)
  for (const [id, o] of Object.entries(outlets)) {
    if (!o.domain) continue;
    map[id] = o.domain;
    if (o.aliases) {
      for (const alias of o.aliases) {
        map[alias] = o.domain;
      }
    }
    // Build domain alias groups from registry's domainAliases field
    if (o.domainAliases && o.domainAliases.length > 0) {
      const allDomains = [o.domain, ...o.domainAliases];
      for (const d of allDomains) {
        if (!aliasMap[d]) aliasMap[d] = new Set();
        for (const other of allDomains) {
          if (other !== d) aliasMap[d].add(other);
        }
      }
    }
  }
  return { map, aliasMap };
}

const { map: OUTLET_DOMAINS, aliasMap: REGISTRY_DOMAIN_ALIASES } = buildOutletDomains();

// Whether an outlet is eligible for the per-outlet SERP discovery arm — i.e.
// whether it has a resolvable registry domain to restrict `site:` queries and
// validate result hosts against. 362 of 1,002 registry outlets carry
// `domain: null`; for those the host guard used to be vacuous (targetDomain
// resolved to '', so the check at the bottom of discoverCorrectUrl's result
// loop never fired) and ANY host was accepted as that outlet's review — how
// a facebook.com post got filed as "Telegraph Uk" (task #720) and how
// newsshopper.co.uk / theatreandartreviews.com articles got filed under
// "The Herald" / "Daily Echo" (task #766). Outlets with no registry domain
// are not eligible; callers must skip the SERP arm rather than fall back to
// an unrestricted search.
function isOutletEligibleForSerpDiscovery(outletId) {
  return !!OUTLET_DOMAINS[(outletId || '').toLowerCase()];
}

// Build a Google `site:` clause covering a domain AND its registry domainAliases.
// Outlets often publish on an alias TLD (theatreandtonic.com primary vs .co.uk live;
// londontheatrereviews.co.uk primary vs londontheatre.co.uk live); a single-domain
// query returns 0 and the review is silently missed (A Life in Four Seasons,
// 2026-06-16). Pure + exported so it's unit-testable. aliasOverride lets tests inject.
function buildSiteClause(domain, aliasOverride) {
  // Sanitize: a domain must be a non-empty token with no whitespace (a space would
  // emit malformed `site:foo bar`). Dedupe so alias===primary can't yield
  // `(site:a OR site:a)`. Returns '' for an unusable primary domain.
  const clean = (s) => (typeof s === 'string' ? s.trim() : '');
  const primary = clean(domain);
  if (!primary || /\s/.test(primary)) return '';
  const aliases = aliasOverride || REGISTRY_DOMAIN_ALIASES[domain];
  const aliasArr = aliases instanceof Set ? [...aliases] : (aliases || []);
  const domains = [...new Set([primary, ...aliasArr.map(clean)].filter(d => d && !/\s/.test(d)))];
  return domains.length > 1
    ? `(${domains.map(x => `site:${x}`).join(' OR ')})`
    : `site:${domains[0]}`;
}

// Generic / ambiguous show titles ("Sting", "Pride", "Mass", "Consumed") collide
// with unrelated content in SERP — a bare-title substring match accepts wrong-show
// results (Sting 2026 pulled Sting-the-musician's "The Last Ship" + "The Sting"/
// Harry Connick reviews, producing a fake live score). Definition: the title, minus
// a leading article, is a SINGLE word — that's where collisions are worst. Two-word
// titles ("War Horse", "Inter Alia") are specific enough; we deliberately don't
// flag them, to avoid tightening discovery on shows that don't need it.
//
// CALLER GOTCHA (ship-check 2026-07-24, #371): this word count is on the RAW
// title, not on a stopword/short-word-stripped token set. A caller whose base
// match specificity comes from a stripped token set (e.g. audit-show-review-
// gap.js's titleTokens(), which drops stopwords and words <3 chars) will see
// titles like "Oh, Mary!" -> ['mary'] or "Life of Pi" -> ['life'] — effectively
// ONE matchable token — even though isGenericShowTitle reports them as 2+ words
// and skips the disambiguation gate. If you pair this function with a stripped-
// token matcher, also gate on that matcher's own token count (see
// acceptSerpCensusResult in audit-show-review-gap.js for the fixed pattern).
// Pure + exported for unit testing.
function isGenericShowTitle(title) {
  if (!title || typeof title !== 'string') return false;
  const stripped = foldDiacritics(title).toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')      // drop punctuation (e.g. "CARE!" -> "care")
    .replace(/^\s*(the|a|an)\s+/, '')  // drop leading article
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return false;
  return stripped.split(' ').length === 1;
}

// For a generic-titled show, does a SERP candidate carry a disambiguator proving
// it's THIS production — a venue token or a cast/creative surname — somewhere in its
// title/url/snippet? Used as an extra acceptance gate so a bare-title match alone
// can't let wrong-show content through. Pure + exported for unit testing.
function hasDisambiguator(haystack, showInfo) {
  const h = (haystack || '').toLowerCase();
  if (!h) return false;
  // Venue tokens (significant words from the venue name). Common venue words are
  // excluded so "...at the theatre" can't pass.
  const venueTokens = foldDiacritics(showInfo.venue || '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 3 && !['theatre', 'theater', 'royal', 'open', 'house', 'main', 'park'].includes(w));
  if (venueTokens.some(t => h.includes(t))) return true;
  // Cast + creative surnames (last word of each name, length > 3).
  // NOTE: year was deliberately removed as a standalone signal — a wrong-show page
  // dated in the same year would defeat the gate (ship-check 2026-06-22). Venue +
  // people are the real disambiguators.
  const people = [
    ...(Array.isArray(showInfo.cast) ? showInfo.cast.map(c => (c && (c.name || c)) || '') : []),
    ...(Array.isArray(showInfo.creativeNames) ? showInfo.creativeNames : []),
    showInfo.leadActor || '',
  ].filter(Boolean);
  for (const p of people) {
    const surname = String(p).toLowerCase().trim().split(/\s+/).pop();
    if (surname && surname.length > 3 && h.includes(surname)) return true;
  }
  return false;
}

// Whether we have ENOUGH metadata to fairly disambiguate a generic-titled show.
// If a show has no cast and no creative names, we can't reliably tell its reviews
// from wrong-show content, so we DON'T enforce the gate (accept the small
// contamination risk rather than silently under-collect — the session-long
// priority). Venue alone is too weak to gate on. Pure + exported.
function canDisambiguateGenericTitle(showInfo) {
  const castN = Array.isArray(showInfo.cast) ? showInfo.cast.length : 0;
  const creativeN = Array.isArray(showInfo.creativeNames) ? showInfo.creativeNames.length : 0;
  return castN > 0 || creativeN > 0;
}

// Inject registry domain aliases into scraper.js for domainMatchesExpected()
setRegistryDomainAliases(REGISTRY_DOMAIN_ALIASES);

// Known domain redirects (old domain → new domain)
const DOMAIN_REDIRECTS = {
  'huffingtonpost.com': 'huffpost.com',
  'www.huffingtonpost.com': 'www.huffpost.com',
};

let _showsJsonCache = null;

// Per-show tryout/TV/film/world-premiere URL rejection counter.
// Keyed by showId (or '__global__' when no showId available).
// Exposed via getTryoutRejectionStats() for instrumentation / broadcast-time audit.
const _tryoutRejections = new Map();
function _recordTryoutRejection(showId, marker, url) {
  const key = showId || '__global__';
  if (!_tryoutRejections.has(key)) _tryoutRejections.set(key, []);
  _tryoutRejections.get(key).push({ marker, url });
}

function getTryoutRejectionStats() {
  const out = {};
  for (const [showId, entries] of _tryoutRejections.entries()) {
    out[showId] = { count: entries.length, entries };
  }
  return out;
}

function resetTryoutRejectionStats() {
  _tryoutRejections.clear();
}

// Another row with this title (any market): a revival or transfer (BRO-10112).
function hasSameTitleShow(showId) {
  const shows = (_showsJsonCache && _showsJsonCache.shows) || [];
  const own = shows.find(s => s.id === showId);
  if (!own) return true;
  const key = t => foldDiacritics(String(t || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');
  return shows.some(s => s.id !== showId && key(s.title) === key(own.title));
}

/**
 * Look up show title and year from shows.json
 */
function getShowInfo(showId) {
  try {
    if (!_showsJsonCache) {
      // SHOWS_JSON_PATH (tests' fixture) wins; otherwise the cwd copy, as before.
      const showsPath = process.env.SHOWS_JSON_PATH ? require('./shows-json-path').showsJsonPath() : path.join(process.cwd(), 'data/shows.json');
      _showsJsonCache = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    }
    const showEntry = _showsJsonCache.shows.find(s => s.id === showId);
    if (showEntry) {
      const leadActor = Array.isArray(showEntry.cast) && showEntry.cast.length > 0
        ? showEntry.cast[0].name : null;
      // Creative-team names (playwright/director/composer) used to disambiguate
      // generic one-word titles at SERP-acceptance time (Sting 2026 incident).
      const creativeNames = Array.isArray(showEntry.creativeTeam)
        ? showEntry.creativeTeam.map(c => (c && (c.name || c)) || '').filter(Boolean)
        : [];
      return {
        id: showEntry.id,
        title: showEntry.title,
        year: (showEntry.openingDate || '').substring(0, 4),
        category: showEntry.category || 'broadway',
        isNationalTour: showEntry.market === 'tour',
        openingDate: showEntry.openingDate || null,
        closingDate: showEntry.closingDate || null,
        previewsStartDate: showEntry.previewsStartDate || null,
        priorRuns: Array.isArray(showEntry.priorRuns) ? showEntry.priorRuns : null,
        tourLegs: Array.isArray(showEntry.tourLegs) ? showEntry.tourLegs : null,
        venue: showEntry.venue || showEntry.theater || null,
        cast: Array.isArray(showEntry.cast) ? showEntry.cast : [],
        creativeNames,
        leadActor,
        akaTitles: Array.isArray(showEntry.akaTitles) ? showEntry.akaTitles : [],
      };
    }
  } catch (e) { /* fall through */ }

  // Fallback to slug-derived. Populate enough fields that downstream
  // consumers (notably validateSerpCandidate) can reason about market /
  // venue without crashing on missing keys. Default category to broadway
  // because slug-only paths are almost always Broadway/OB rediscovery.
  const title = (showId || '').replace(/-\d{4}$/, '').replace(/-/g, ' ');
  const yearMatch = (showId || '').match(/-(\d{4})$/);
  return {
    id: showId || null,
    title: title || null,
    year: yearMatch ? yearMatch[1] : '',
    category: 'broadway',
    openingDate: null,
    closingDate: null,
    previewsStartDate: null,
    priorRuns: null,
    tourLegs: null,
    venue: null,
    cast: [],
    leadActor: null,
  };
}

// ============================================================================
// SERP Providers
// ============================================================================

let _scrapingBeeSerpExhausted = false;
let _brightDataConsecutiveFailures = 0;
let _brightDataBreakerOpenedAt = null; // ms timestamp; null = closed or never tripped
let _scrapingdogSerpFailures = 0;
let _scrapingdogBreakerOpenedAt = null; // ms timestamp; null = closed or never tripped
const MAX_CONSECUTIVE_FAILURES = 5;

// BRO-2939: once either consecutive-failure counter above hits
// MAX_CONSECUTIVE_FAILURES, the ONLY way it resets to 0 is a success on that
// same provider — but the guard that checks the counter returns null (skips
// the call) before a request is ever made, so a tripped breaker could never
// see the success needed to reset it. One bad patch of 5 consecutive
// failures (a transient outage) permanently redirected every remaining SERP
// query in the process to the next provider in the chain at several times
// the cost, for the rest of that run. Same NaN-guard shape as
// SERP_SB_MAX_CALLS_PER_RUN below: a malformed env value falls back to the
// default instead of silently disabling the cooldown (Infinity-like no-op).
// Rollback: setting this to a value longer than any run (e.g. a few hours)
// reproduces the pre-fix permanent-latch behavior without a code change —
// the cooldown just never elapses, so consecutiveFailureBreakerBlocked never
// returns halfOpen.
const _breakerCooldownRaw = parseInt(process.env.SERP_BREAKER_COOLDOWN_MS || '', 10);
const SERP_BREAKER_COOLDOWN_MS = Number.isFinite(_breakerCooldownRaw) && _breakerCooldownRaw > 0
  ? _breakerCooldownRaw
  : 10 * 60 * 1000; // 10 min default

/**
 * Pure half-open circuit-breaker decision, shared by the Scrapingdog and
 * Bright Data SERP consecutive-failure guards (BRO-2939). Generic — nothing
 * provider-specific — so one implementation backs both counters instead of
 * two copies drifting apart.
 *
 * `openedAt` is caller-owned state (this function never mutates it): the
 * caller passes back whatever this function last returned as `openedAt` on
 * the next call. Returns:
 *   - { blocked: false }                        — under threshold, breaker closed
 *   - { blocked: true, openedAt: now }           — just tripped this call
 *   - { blocked: true, openedAt }                — still cooling down (openedAt unchanged)
 *   - { blocked: false, halfOpen: true, openedAt } — cooldown elapsed: let exactly
 *     one probe call through. `openedAt` is unchanged here on purpose — only
 *     the probe's own outcome (success → null, failure → now) should move it;
 *     otherwise every check during the same tick would look like a fresh trip.
 */
function consecutiveFailureBreakerBlocked(failures, openedAt, now, maxFailures = MAX_CONSECUTIVE_FAILURES, cooldownMs = SERP_BREAKER_COOLDOWN_MS) {
  if (failures < maxFailures) return { blocked: false };
  if (openedAt === null) return { blocked: true, openedAt: now };
  if (now - openedAt >= cooldownMs) return { blocked: false, halfOpen: true, openedAt };
  return { blocked: true, openedAt };
}

// BD's consecutive-failure counter is incremented/reset from six sites across
// two sub-functions (SERP API poll loop + Web Unlocker), unlike Scrapingdog's
// single call site — these two helpers centralize the openedAt bookkeeping so
// every site stays correct without repeating the threshold check six times.
// _noteBdFailure re-arms the cooldown timer whenever the counter is AT/ABOVE
// threshold after incrementing — covering both the moment it first trips and
// a failed half-open probe (which re-enters here already at/above threshold).
function _noteBdFailure() {
  _brightDataConsecutiveFailures++;
  if (_brightDataConsecutiveFailures >= MAX_CONSECUTIVE_FAILURES) _brightDataBreakerOpenedAt = Date.now();
}
function _noteBdSuccess() {
  _brightDataConsecutiveFailures = 0;
  _brightDataBreakerOpenedAt = null;
}

// Diagnostic snapshot only: never advance a breaker to produce telemetry.
// SD initializes openedAt on the next blocked call, so its fifth failure can
// still have opened_at:null. probe means the dispatcher admitted a half-open
// request; both BD subpaths can share that admission.
function _serpBreakerSnapshot(failures, openedAt, probe) {
  return {
    consecutive_failures: failures,
    opened_at: openedAt,
    threshold: MAX_CONSECUTIVE_FAILURES,
    cooldown_ms: SERP_BREAKER_COOLDOWN_MS,
    probe: probe === true,
  };
}

// ScrapingBee SERP (store/google) costs ~25 credits/call and is SEPARATE from
// scraper.js's SB_CREDIT_BUDGET (page fetches) — sharing one flag would let a
// SERP burst black out the paywalled-outlet page-fetch fallback mid-run. The
// cap is PER PROCESS: matrix-sharded workflows (parallel_jobs=N) get N× this.
// SERP_NO_SB=1 skips SB SERP entirely (bulk/backfill runs — an empty SD+BD
// result there is almost always the true answer, not worth 25cr to re-ask).
const SB_SERP_CREDITS_PER_CALL = creditsFor('sb', 'serp');
// Scrapingdog SERP bills 5 credits/call. Sourced from creditsFor for the same
// reason as SB above: an unknown mode throws here instead of writing a NaN or
// undefined into the spend ledger, where it would read as free (BRO-3009 S1-T4;
// this replaced two inline `5 * attemptsMade` literals).
const SD_SERP_CREDITS_PER_CALL = creditsFor('sd', 'serp');
const _sbSerpCapRaw = parseInt(process.env.SERP_SB_MAX_CALLS_PER_RUN || '40', 10);
// NaN guard: a malformed env value would make `count >= NaN` never trip,
// silently disabling the cap — default to 40 instead.
const SERP_SB_MAX_CALLS_PER_RUN = Number.isFinite(_sbSerpCapRaw) ? _sbSerpCapRaw : 40;
let _sbSerpCallCount = 0;
let _sbSerpCapLogged = false;

// Rolling window health tracking for ScrapingBee SERP
const _scrapingBeeSerpResults = []; // true=success, false=failure
const ROLLING_WINDOW_SIZE = 20;
const ROLLING_FAILURE_THRESHOLD = 0.6; // disable if 60%+ failures
function _recordSerpResult(success) {
  _scrapingBeeSerpResults.push(success);
  if (_scrapingBeeSerpResults.length > ROLLING_WINDOW_SIZE) _scrapingBeeSerpResults.shift();
  if (_scrapingBeeSerpResults.length >= ROLLING_WINDOW_SIZE) {
    const failures = _scrapingBeeSerpResults.filter(r => !r).length;
    if (failures / ROLLING_WINDOW_SIZE >= ROLLING_FAILURE_THRESHOLD) {
      _scrapingBeeSerpExhausted = true;
    }
  }
}

/**
 * Search via ScrapingBee SERP API (returns structured JSON).
 * @param {string} query - Google search query
 * @param {string} apiKey - ScrapingBee API key
 * @param {Function} log - Logging function
 * @param {{ dateMin: Date, dateMax: Date }} [dateRange] - Optional date range filter
 * @returns {Array<{url: string, title: string}>|null} organic results, or null if provider unavailable
 */
// Geo derivation: explicit override > heuristic. Slug-discovery and other UK-
// only callers pass `geo: 'gb'` explicitly because their query strings don't
// contain the literal "West End" trigger word.
function _resolveGeo(query, override) {
  if (override) return override;
  return query.includes('West End') ? 'gb' : 'us';
}

/**
 * Search via Scrapingdog's Google endpoint (structured JSON, synchronous).
 * Returns [{url, title, snippet}] or null if unavailable/failed (so the chain
 * falls through to BD/SB). Bake-off 2026-06-21 confirmed clean organic results.
 */
/**
 * Small, query-free diagnostic for a failed Scrapingdog SERP call (BRO-3344).
 * ~4% of SD SERP calls return 400 across every script, and each one falls
 * through to BD then ScrapingBee (25 credits). The ledger had only the status,
 * so the cause was invisible. This records the provider's own error text and
 * the request's shape (no query text, so no review titles land in the ledger).
 */
function scrapingdogSerpFailureDetail(error, q, geo, page, dated) {
  const body = error && error.response && error.response.data;
  // Only the provider's own message/error string, never the raw body (it may
  // echo the request), with the key and the query text scrubbed out.
  let msg = null;
  if (body && typeof body === 'object') {
    const m = typeof body.message === 'string' ? body.message : (typeof body.error === 'string' ? body.error : null);
    msg = m;
  } else if (typeof body === 'string') msg = body;
  if (msg) {
    msg = String(msg).replace(/api_key=[^&\s"']*/gi, 'api_key=[redacted]');
    if (q && q.length >= 4) msg = msg.split(q).join('[query]');
    try { if (q) msg = msg.split(encodeURIComponent(q)).join('[query]'); } catch { /* malformed q */ }
  }
  return {
    msg: msg ? msg.slice(0, 160) : null,
    qlen: (q || '').length,
    quoted: /"/.test(q || ''),
    ops: ((q || '').match(/\b(site|after|before|intitle|inurl):/g) || []).length,
    nonAscii: /[^\x00-\x7f]/.test(q || ''),
    geo: geo || 'us',
    page: page || 0,
    dated: !!dated,
  };
}

// BRO-9840: from GitHub's servers Google answers the click tokens with its JavaScript page, so
// most results are dropped there. The site each one is on is still readable in its breadcrumb. A
// caller that can read a site itself passes `hiddenSites: []` and gets those front pages added.
// The 24h cache keeps them with the answer.
function noteHiddenSite(list, displayedLink) {
  const m = list && String(displayedLink || '').match(/^(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[\s/›])/i);
  if (m) list.push(`https://${m[1].toLowerCase()}/`);
}
// BRO-8829: the same dropped rows, whole (title, snippet, breadcrumb), for a caller that can recognise a page
// it already knows from them (census-hidden-match.js). Passed as `hiddenRows: []`; never holds a URL.
function noteHidden(attempt, r) {
  noteHiddenSite(attempt.hiddenSites, r.displayed_link);
  if (attempt.hiddenRows) attempt.hiddenRows.push({ title: r.title || '', snippet: r.description || r.snippet || '', displayed_link: r.displayed_link || '' });
}

// `attempt.ran` is set once a request is actually sent, so a caller can tell
// "Scrapingdog missed" from "Scrapingdog was skipped" (breaker, quota, cap).
async function _serpViaScrapingdog(query, log, dateRange, geo, preferSpeed, page = 0, attempt = {}) {
  if (!USE_SCRAPINGDOG || !SCRAPINGDOG_API_KEY) return null;

  // Circuit breaker (mirrors BD/SB SERP): once Scrapingdog SERP has failed
  // MAX_CONSECUTIVE_FAILURES times in a row this run, stop trying it first so a
  // degraded provider doesn't burn a credit + latency on every query before the
  // BD/SB fallback runs. BRO-2939: a permanent per-process latch (the only reset
  // was a success, but a tripped breaker never got called again to earn one) sent
  // every remaining query in the run to ScrapingBee at 5x the cost. Half-open
  // now: after SERP_BREAKER_COOLDOWN_MS, exactly one probe call gets through
  // below (isProbe) — its own outcome decides whether the breaker fully closes
  // or restarts the cooldown.
  const _breakerNow = Date.now();
  const _breakerVerdict = consecutiveFailureBreakerBlocked(_scrapingdogSerpFailures, _scrapingdogBreakerOpenedAt, _breakerNow);
  if (_breakerVerdict.blocked) {
    _scrapingdogBreakerOpenedAt = _breakerVerdict.openedAt;
    return null;
  }
  const isProbe = _breakerVerdict.halfOpen === true;
  // Actual-exhaustion circuit breaker — same quota check scraper.js's
  // fetchWithScrapingdog uses, shared/memoized across both call sites per
  // process (trips only when the prepaid pool is truly empty; pace projections
  // are log/health-check-only since the 2026-07-26 BD recharge incident).
  // Fire-and-forget: a live /account round-trip must never add latency to
  // SERP discovery (see scraper.js's fetchWithScrapingdog).
  scraper.checkScrapingdogQuotaOnce();
  if (scraper.sdQuotaExceeded) return null;

  // Daily circuit breaker (card #1252) — second SD chokepoint, mirrors
  // fetchWithScrapingdog's consultScrapingdog() check in scraper.js. Blocked
  // → return null, same shape as every other miss in this function, so the
  // caller's BD/SB fallback chain (line ~803) routes around it.
  if (!consultScrapingdog().allowed) return null;

  // Logged only once we're past every other gate — otherwise a quota/daily
  // breaker that's exhausted independently of this one would make the log
  // claim a probe fired on every call while the unrelated gate stays shut.
  if (isProbe) log(`    ⟳ Scrapingdog SERP breaker half-open — probing after ${Math.round(SERP_BREAKER_COOLDOWN_MS / 60000)}min cooldown`);

  const axios = require('axios');
  attempt.ran = true;
  const callAttempt = attempt; // the retry loop below shadows `attempt`
  let q = query;
  if (dateRange) {
    const fmtD = d => d.toISOString().split('T')[0];
    q += ` after:${fmtD(dateRange.dateMin)} before:${fmtD(dateRange.dateMax)}`;
  }

  // Retry once on transient errors (timeouts, network resets, 5xx) before
  // falling back to BD/SB — these are free per the A0 billing probe and often
  // clear on a second attempt. Non-transient (4xx) failures are not retried.
  // Skipped entirely under preferSpeed (opening-night polling): a 30s SD
  // timeout followed by a 30s retry would blow well past the freshness window
  // that flow exists to protect — fail fast to BD/SB there instead. Also
  // skipped on a half-open probe: retrying a call we already suspect is
  // dead just bills a second credit for no benefit — a probe gets one bare
  // attempt and lets the cooldown handle the next try.
  const MAX_ATTEMPTS = (preferSpeed || isProbe) ? 1 : 2;
  let lastError = null;
  let attemptsMade = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attemptsMade++;
    try {
      const response = await axios.get('https://api.scrapingdog.com/google/', {
        // page is 0-indexed (page:1 returns Google results 11-20). Deep pages
        // are where the long-tail blogs live — a naive "<title> review" search
        // put jadar.uk / cheekylittlematinee on page 2 for The Car Man while
        // page 1 was ticketing and social chaff (task #872 measurement).
        params: { api_key: SCRAPINGDOG_API_KEY, query: q, results: 10, country: geo || 'us', page },
        timeout: 30000,
      });
      const data = response.data || {};
      const organic = data.organic_results || data.organic_data || [];
      _scrapingdogSerpFailures = 0;
      _scrapingdogBreakerOpenedAt = null;
      // credits reflects actual attempts made — a retried call bills twice.
      recordSdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, !!dateRange), host: 'serp.scrapingdog', fn: 'serp', success: true, status: 200, credits: SD_SERP_CREDITS_PER_CALL * attemptsMade, breaker: _serpBreakerSnapshot(_scrapingdogSerpFailures, _scrapingdogBreakerOpenedAt, isProbe) });
      // BRO-7171 Stage 2b: `link` is often an opaque google.com/url?q=CAES...
      // token now. Recover the page URL from the result's other fields, else
      // drop it and report the count so the chain does not take an all-token
      // answer as "Google found nothing".
      // BRO-8721: with resolveOpaque (URL_FIND only) the tokens are kept in
      // place and resolved by a paced GET (serp-opaque-resolve.js); the ones
      // left unresolved are dropped as before.
      let rows = [];
      for (const r of organic.slice(0, 10)) {
        const resolved = resolveSerpLink(r);
        const base = { title: r.title || '', snippet: r.description || r.snippet || '', date: r.date || r.published_date || null };
        if (!resolved) {
          const token = r.link || r.url || r.redirect_link || '';
          if (callAttempt.resolveOpaque && token) rows.push({ ...base, url: token, displayed_link: r.displayed_link || '', _token: true });
          else { callAttempt.opaque = (callAttempt.opaque || 0) + 1; noteHidden(callAttempt, r); }
          continue;
        }
        if (resolved.url !== (r.link || r.url)) callAttempt.recovered = (callAttempt.recovered || 0) + 1;
        rows.push({ ...base, url: resolved.url, ...(resolved.reconstructed ? { urlReconstructed: true } : {}) });
      }
      if (rows.some((x) => x._token)) {
        const rr = await require('./serp-opaque-resolve').resolveOpaqueResults(rows, query);
        callAttempt.tokenResolved = (callAttempt.tokenResolved || 0) + rr.resolved;
        callAttempt.unresolvedWorth = (callAttempt.unresolvedWorth || 0) + rr.unresolvedWorth;
        if (rr.unresolvedWorth) log(`    ⚠ opaque Google links not resolved: ${JSON.stringify(rr.misses)}`);
        rows = rr.results;
      }
      const out = [];
      for (const x of rows) {
        if (x._token && !x.tokenResolved) { callAttempt.opaque = (callAttempt.opaque || 0) + 1; noteHidden(callAttempt, x); continue; }
        const { _token, displayed_link, ...row } = x; // eslint-disable-line no-unused-vars
        out.push(row);
      }
      if (callAttempt.opaque || callAttempt.recovered || callAttempt.tokenResolved) log(`    ⚠ Scrapingdog SERP: opaque Google redirect links: ${callAttempt.recovered || 0} recovered, ${callAttempt.tokenResolved || 0} resolved by redirect, ${callAttempt.opaque || 0} dropped (no recoverable target)`);
      return out;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      // BRO-6492: SD's "Something went wrong" 400 clears on a resend.
      const isTransient = isTransientScrapingdogError({ status, message: scrapingdogErrorMessage(error.response?.data) });
      if (isTransient && attempt < MAX_ATTEMPTS) continue;
      break;
    }
  }

  _scrapingdogSerpFailures++;
  // A failed probe restarts the cooldown from now rather than leaving the
  // stale openedAt in place — otherwise a genuinely-dead provider would get
  // probed on every single query once the first cooldown expired instead of
  // once per cooldown window.
  if (isProbe) _scrapingdogBreakerOpenedAt = _breakerNow;
  // SD bills only successful requests (A0 billing probe, see sdBilledCredits) —
  // booking failures at 5cr overstated SD SERP spend in the ledger (BRO-3325).
  recordSdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, !!dateRange), host: 'serp.scrapingdog', fn: 'serp', success: false, status: lastError.response?.status || (lastError.message || 'error').slice(0, 80), credits: sdBilledCredits(false, SD_SERP_CREDITS_PER_CALL * attemptsMade), detail: scrapingdogSerpFailureDetail(lastError, q, geo, page, !!dateRange), breaker: _serpBreakerSnapshot(_scrapingdogSerpFailures, _scrapingdogBreakerOpenedAt, isProbe) });
  log(`    ✗ Scrapingdog SERP error (${_scrapingdogSerpFailures}/${MAX_CONSECUTIVE_FAILURES}): ${lastError.message} — falling back to BD/SB`);
  return null;
}

async function _serpViaScrapingBee(query, apiKey, log, dateRange, page = 0) {
  if (isScrapingBeeOff()) return null; // BRO-9399: permanent, whatever key a caller passed
  // Fire-and-forget: a process that only ever calls the SERP path (never the
  // page-fetch fetchWithScrapingBee) would otherwise never trigger the
  // proactive /usage check, leaving scraper.sbCreditsLow false all run even
  // with the account genuinely exhausted (task S1-T6, scraping cost v3).
  if (apiKey) scraper.checkScrapingBeeCredits();
  if (_scrapingBeeSerpExhausted || !apiKey || scraper.sbCreditsLow) return null;
  // BRO-3010 daily breaker: blocks only on an ENFORCED trip. This regular
  // SERP has other providers in its chain; the typed news/images SERP
  // (_serpTypedViaScrapingBee) has none and is deliberately left ungated.
  const sbBreaker = consultScrapingbee();
  if (!sbBreaker.allowed) {
    if (sbBreaker.firstBlock) recordSbCall({ host: 'serp.scrapingbee', fn: 'day-cap', success: false, status: 'budget_capped', credits: 0 });
    return null;
  }
  if (_sbSerpCallCount >= SERP_SB_MAX_CALLS_PER_RUN) {
    if (!_sbSerpCapLogged) {
      _sbSerpCapLogged = true;
      log(`    ⚠ ScrapingBee SERP per-run cap hit (${SERP_SB_MAX_CALLS_PER_RUN} calls ≈ ${SERP_SB_MAX_CALLS_PER_RUN * SB_SERP_CREDITS_PER_CALL} credits) — skipping SB SERP for the rest of this run`);
      recordSbCall({ host: 'serp.scrapingbee', fn: 'serp-cap-hit', success: false, status: 'cap', credits: 0 });
    }
    return null;
  }

  const axios = require('axios');
  const RETRYABLE_STATUSES = new Set([500, 502, 503]);
  const MAX_ATTEMPTS = 2;
  const RETRY_DELAY_MS = 3000;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const params = { api_key: apiKey, search: query };
      // ScrapingBee's /store/google page param is 1-indexed; our page is
      // 0-indexed (0 = first page), so only send it past the first page.
      if (page > 0) params.page = page + 1;
      if (dateRange) {
        // Use Google's after:/before: operators (ScrapingBee doesn't support tbs param)
        const fmtD = d => d.toISOString().split('T')[0];
        params.search += ` after:${fmtD(dateRange.dateMin)} before:${fmtD(dateRange.dateMax)}`;
      }
      if (isScrapingBeeOff()) return null; // BRO-9399: checked again at the request
      _sbSerpCallCount++;
      const response = await axios.get('https://app.scrapingbee.com/api/v1/store/google', {
        params,
        timeout: 30000,
      });
      const data = response.data;
      _recordSerpResult(true);
      recordSbCall({ qh: serpQueryHash(query, undefined, page, !!dateRange), host: 'serp.scrapingbee', fn: 'serp', success: true, status: 200, credits: SB_SERP_CREDITS_PER_CALL });
      return (data.organic_results || data.results || []).map(r => ({
        url: r.url || r.link,
        title: r.title || '',
        snippet: r.description || r.snippet || '',
        date: r.date || r.published_date || null,
      }));
    } catch (error) {
      const status = error.response?.status;
      // credits: 0 — ScrapingBee does not bill failed (4xx/5xx/timeout) requests;
      // recording 25 here would inflate the cost report's attribution.
      recordSbCall({ qh: serpQueryHash(query, undefined, page, !!dateRange), host: 'serp.scrapingbee', fn: 'serp', success: false, status: status || (error.message || 'error').slice(0, 80), credits: 0 });
      if (status === 401 || status === 403 || status === 429) {
        _scrapingBeeSerpExhausted = true;
        log(`    ⚠ ScrapingBee SERP exhausted (${status}) — falling back to Bright Data`);
        return null;
      }
      // Retry on 500-series errors
      if (RETRYABLE_STATUSES.has(status) && attempt < MAX_ATTEMPTS) {
        log(`    ↻ ScrapingBee SERP ${status}, retrying in ${RETRY_DELAY_MS / 1000}s (attempt ${attempt}/${MAX_ATTEMPTS})`);
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      _recordSerpResult(false);
      const failCount = _scrapingBeeSerpResults.filter(r => !r).length;
      log(`    ✗ ScrapingBee SERP error (${failCount}/${ROLLING_WINDOW_SIZE} recent failures): ${error.message}`);
      if (_scrapingBeeSerpExhausted) {
        log(`    ⚠ ScrapingBee SERP disabled — ${Math.round(failCount / ROLLING_WINDOW_SIZE * 100)}% failure rate exceeds threshold`);
      }
      return null;
    }
  }
  return null;
}

/**
 * Search via Bright Data SERP API (structured JSON, async polling).
 * Falls back to Web Unlocker (HTML parsing) if SERP API unavailable.
 * @param {string} query - Google search query
 * @param {string} apiKey - Bright Data API token
 * @param {Function} log - Logging function
 * @param {{ dateMin: Date, dateMax: Date }} [dateRange] - Optional date range filter
 * @returns {Array<{url: string, title: string}>|null} organic results, or null if provider unavailable
 */
async function _serpViaBrightData(query, apiKey, log, dateRange, geo, page = 0, attempt = null) {
  if (!apiKey) return null;

  // Half-open breaker (BRO-2939, mirrors the Scrapingdog fix above — see
  // consecutiveFailureBreakerBlocked): a permanent per-process latch here is
  // higher-impact than Scrapingdog's, since BD is the default primary SERP
  // provider (serpChainOrder puts it before ScrapingBee unless preferSpeed).
  // Sub-increments inside _serpViaBrightDataSerpApi/_serpViaBrightDataWebUnlocker
  // re-arm this same cooldown whenever they push the counter back to/above
  // threshold — see the comment by each increment site below.
  const _bdBreakerNow = Date.now();
  const _bdBreakerVerdict = consecutiveFailureBreakerBlocked(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, _bdBreakerNow);
  if (_bdBreakerVerdict.blocked) {
    _brightDataBreakerOpenedAt = _bdBreakerVerdict.openedAt;
    return null;
  }

  // Daily circuit breaker + per-run budget (S2-T4). This is the single BD SERP
  // dispatcher — both sub-paths below (serp-api and serp-unlocker) bill the
  // SAME zone (_BD_SERP_ZONE), so one consult here covers both. Returning null
  // is the established "provider unavailable" signal: the chain falls through
  // to ScrapingBee, and an emptyAuthoritative:false caller still gets its
  // fallback rather than a cached empty answer.
  const bdVerdict = consultBrightData({ zone: _BD_SERP_ZONE });
  if (!bdVerdict.allowed) {
    log(`    ⏭ BD SERP skipped — ${bdVerdict.reason === 'breaker' ? 'daily circuit breaker tripped' : 'per-run BD budget exhausted'}`);
    // First withheld call only — see the same note in scraper.js: one row per
    // process, so a capped run can't flush real spend rows out of the ledger.
    if (bdVerdict.firstBlock) {
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, !!dateRange), host: 'serp.brightdata', fn: 'serp-api', success: false, status: 'budget_capped', purpose: 'budget_capped' });
    }
    return null;
  }

  // Logged only once we're past the daily/per-run budget gate too — otherwise
  // an exhausted budget (independent of this breaker) would make the log
  // claim a probe fired on every call for as long as the budget stays capped.
  if (_bdBreakerVerdict.halfOpen) log(`    ⟳ Bright Data SERP breaker half-open — probing after ${Math.round(SERP_BREAKER_COOLDOWN_MS / 60000)}min cooldown`);

  const fmtD = d => d.toISOString().split('T')[0];
  const dateQuery = dateRange ? ` after:${fmtD(dateRange.dateMin)} before:${fmtD(dateRange.dateMax)}` : '';
  const fullQuery = query + dateQuery;

  // Try synchronous SERP API first (fastest, returns structured JSON directly)
  const syncResult = await _serpViaBrightDataWebUnlocker(fullQuery, apiKey, log, geo, page, _bdBreakerVerdict.halfOpen, attempt);
  if (syncResult !== null) return syncResult;

  // BRO-6482: the async SERP API fallback is off by default. Ledger
  // 2026-10-25..28: 2 successes in 385 attempts; the other 383 hit the 20s
  // poll limit, so every Web Unlocker failure cost another ~20s for nothing.
  // A null here falls through to the next SERP provider, same as before.
  if (!bdSerpAsyncFallbackEnabled()) return null;

  // Second consult before the async fallback (ship-check finding). These two
  // sub-paths are SEPARATE billed requests, so one consult per _serpViaBrightData
  // call would let a budget of N permit up to 2N billed requests. Consulting
  // again here keeps the counter honest — and lets the budget stop the retry
  // even when the first attempt was admitted.
  const retryVerdict = consultBrightData({ zone: _BD_SERP_ZONE });
  if (!retryVerdict.allowed) {
    log('    ⏭ BD SERP async fallback skipped — Bright Data cap reached');
    return null;
  }

  // Fallback: async SERP API (polling-based, slower but more reliable)
  return _serpViaBrightDataSerpApi(fullQuery, apiKey, log, geo, page, _bdBreakerVerdict.halfOpen, attempt);
}

/**
 * Pure decision function (BRO-6482): run Bright Data's async SERP API after a
 * Web Unlocker failure? Off unless BD_SERP_ASYNC_FALLBACK is "1" or "true";
 * set it to re-enable if Bright Data's async endpoint starts answering again.
 */
function bdSerpAsyncFallbackEnabled(env = process.env) {
  const v = String(env.BD_SERP_ASYNC_FALLBACK || '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

const _BD_CUSTOMER = process.env.BRIGHTDATA_CUSTOMER || 'hl_a2c64a47';
const _BD_SERP_ZONE = process.env.BRIGHTDATA_SERP_ZONE || 'serp_api1';

async function _serpViaBrightDataSerpApi(query, apiKey, log, geoOverride, page = 0, isProbe = false, attempt = null) {
  try {
    // Use Google UK for West End queries, Google US for Broadway/OB
    // (explicit override wins — see _resolveGeo for UK-only slug-discovery callers)
    const geo = _resolveGeo(query, geoOverride);
    const _q = page > 0 ? { q: query, gl: geo, start: page * 10 } : { q: query, gl: geo };
    const submitRes = await fetch(
      `https://api.brightdata.com/serp/req?customer=${_BD_CUSTOMER}&zone=${_BD_SERP_ZONE}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ query: _q }),
        signal: AbortSignal.timeout(15000),
      }
    );
    if (!submitRes.ok) {
      _noteBdFailure();
      log(`    ✗ BD SERP API submit ${submitRes.status} (${_brightDataConsecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}) — trying Web Unlocker`);
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: false, status: submitRes.status, breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
      return null; // Fall through to Web Unlocker
    }
    const submitData = await submitRes.json();
    const responseId = submitData.response_id;
    if (!responseId) {
      _noteBdFailure();
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: false, status: 'no_response_id', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
      return null;
    }

    // Poll for results (max 20s)
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 2000));
      const pollRes = await fetch(
        `https://api.brightdata.com/serp/get_result?customer=${_BD_CUSTOMER}&zone=${_BD_SERP_ZONE}&response_id=${responseId}`,
        {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (pollRes.status === 202) continue;
      if (!pollRes.ok) {
        _noteBdFailure();
        recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: false, status: pollRes.status, breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
        return null;
      }
      const data = await pollRes.json();
      if (data.organic) {
        // BRO-7531: a parsed answer with an organic list is the only Bright Data
        // reply that counts as "really answered" (see shouldAskOtherSecondOpinion).
        if (attempt) attempt.structured = isParsedSerpAnswer(data);
        _noteBdSuccess();
        recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: true, status: 200, breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
        return data.organic.slice(0, 10).map(r => ({
          url: r.link || r.url || '',
          title: r.title || '',
          snippet: r.description || r.snippet || '',
          date: r.date || r.published_date || null,
        }));
      }
      if (data.response_id) continue;
      _noteBdSuccess();
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: true, status: 'empty', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
      return [];
    }
    _noteBdFailure();
    log('    ⚠ BD SERP API timeout (20s) — trying Web Unlocker');
    recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: false, status: 'timeout', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
    return null;
  } catch (error) {
    _noteBdFailure();
    log(`    ✗ BD SERP API error: ${error.message} — trying Web Unlocker`);
    recordBdCall({ qh: serpQueryHash(query, undefined, page, false), host: 'serp.brightdata', fn: 'serp-api', success: false, status: error.message?.slice(0, 80) || 'error', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
    return null;
  }
}

async function _serpViaBrightDataWebUnlocker(query, apiKey, log, geoOverride, page = 0, isProbe = false, attempt = null) {
  const axios = require('axios');
  // Use SERP zone — Web Unlocker (mcp_unlocker) can't access Google Search
  const geo = _resolveGeo(query, geoOverride);
  const startParam = page > 0 ? `&start=${page * 10}` : '';
  const googleUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&num=10&hl=en&gl=${geo}${startParam}`;

  try {
    const response = await axios.post('https://api.brightdata.com/request', {
      zone: _BD_SERP_ZONE,
      url: googleUrl,
      format: 'raw',
    }, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      timeout: 30000,
    });

    const data = response.data;

    // Structured JSON response (unlikely from Web Unlocker but handle it)
    if (data && typeof data === 'object' && Array.isArray(data.organic)) {
      if (attempt) attempt.structured = isParsedSerpAnswer(data); // BRO-7531, see shouldAskOtherSecondOpinion
      _noteBdSuccess();
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-unlocker', success: true, status: 200, fallbackFrom: 'serp-api', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
      return data.organic.slice(0, 10).map(r => ({
        url: r.link || r.url || '',
        title: r.title || '',
        snippet: r.description || r.snippet || '',
        date: r.date || r.published_date || null,
      }));
    }

    // Raw HTML — parse with regex
    const html = typeof data === 'string' ? data : '';
    if (!html || html.length < 500) {
      recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-unlocker', success: false, status: 'short_html', fallbackFrom: 'serp-api', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
      return [];
    }

    const results = [];
    const hrefRegex = /href="(https?:\/\/(?!(?:www\.)?google\.)[^"]+)"/g;
    const titleRegex = /<h3[^>]*>([^<]+)<\/h3>/g;
    let match;

    const seenUrls = new Set();
    while ((match = hrefRegex.exec(html)) !== null) {
      let url = match[1];
      if (url.includes('/url?q=')) {
        try { url = new URL(url).searchParams.get('q') || url; } catch (e) {}
      }
      if (url.includes('google.com') || url.includes('googleapis.com')) continue;
      if (url.includes('webcache.') || url.includes('translate.')) continue;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      results.push({ url, title: '' });
    }

    let titleIdx = 0;
    while ((match = titleRegex.exec(html)) !== null && titleIdx < results.length) {
      results[titleIdx].title = match[1].replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
      titleIdx++;
    }

    _noteBdSuccess();
    recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-unlocker', success: true, status: 200, fallbackFrom: 'serp-api', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
    return results.slice(0, 10);
  } catch (error) {
    _noteBdFailure();
    log(`    ✗ Bright Data Web Unlocker error (${_brightDataConsecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${error.message}`);
    if (_brightDataConsecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      log(`    ⚠ Bright Data SERP breaker open after ${MAX_CONSECUTIVE_FAILURES} consecutive failures — cooling down ${Math.round(SERP_BREAKER_COOLDOWN_MS / 60000)}min before the next probe`);
    }
    recordBdCall({ qh: serpQueryHash(query, typeof geo !== 'undefined' ? geo : undefined, page, false), host: 'serp.brightdata', fn: 'serp-unlocker', success: false, status: error.message?.slice(0, 80) || 'error', fallbackFrom: 'serp-api', breaker: _serpBreakerSnapshot(_brightDataConsecutiveFailures, _brightDataBreakerOpenedAt, isProbe) });
    return null;
  }
}

// ============================================================================
// SERP provider chain helper
// ============================================================================

/**
 * Try SERP providers in order based on preferSpeed flag.
 * Default (preferSpeed=false): BrightData first (cheap), ScrapingBee fallback (fast).
 * preferSpeed=true: ScrapingBee first (sync ~1-3s), BrightData fallback.
 * BRO-6867: on press-night flows where Scrapingdog already answered, preferSpeed
 * is ignored (effectivePreferSpeed) so Bright Data goes first and ScrapingBee is
 * asked only if Bright Data fails. SERP_SB_SECOND_OPINION=1 restores SB-first.
 *
 * @returns {{ results: Array|null, provider: string }}
 *   results=null means both providers are down; []=searched but nothing found.
 */
const _serpCache = require('./serp-cache');
const _serpNegativeCache = require('./serp-negative-cache');
const _serpGatherNegativeCache = require('./serp-gather-negative-cache'); // BRO-8323
const { isOffDomainOnlyAnswer, shouldReaskIgnoredSiteFilter, preferReaskAnswer } = require('./serp-site-filter');
const { shouldSkipSecondOpinion, shouldReaskEmptyWithoutSecondOpinion, datedEmptyReasks, shouldEscalateOffDomainAnswer, shouldAskOtherSecondOpinion, shouldAuditThirdOpinion, isParsedSerpAnswer, effectivePreferSpeed } = require('./serp-second-opinion-policy');

/**
 * Pure decision function: ordered BD/SB provider names for the SERP chain.
 * Extracted for testability (CLAUDE.md rule 15). Scrapingdog runs before this
 * chain and is gated separately. skips entries: 'scrapingbee' | 'brightdata'
 * | 'scrapingdog'. SERP_NO_SB=1 (env) adds 'scrapingbee' — used by bulk
 * backfill runs where an empty SD+BD result should be accepted, not re-asked
 * on SB at ~25 credits/query.
 */
function serpChainOrder(preferSpeed, skips = new Set()) {
  const order = preferSpeed ? ['scrapingbee', 'brightdata'] : ['brightdata', 'scrapingbee'];
  return order.filter(p => !skips.has(p));
}

/**
 * Pure decision function (task #213): should a Scrapingdog SERP result of 0
 * organic hits be accepted as the final answer instead of falling through to
 * BD/SB? sdResults is the raw return of _serpViaScrapingdog: null means SD
 * didn't run or its own request failed (must fall through); [] means SD's
 * request SUCCEEDED and found nothing (empty-authoritative candidate).
 *
 * emptyAuthoritative (default true) is an explicit per-call option, NOT
 * preferSpeed — a codebase-review pass caught that preferSpeed doesn't
 * correlate with "this query might resolve later": opening-night-poller.js
 * (the one flow where empty genuinely can mean "not published yet") calls
 * with preferSpeed:false ("BD-first: SERP only runs after 3h gate so latency
 * no longer critical"), while OTHER callers (reconcile-recoupment-claims.js,
 * scrape-off-broadway-alliance.js) pass preferSpeed:true purely for speed on
 * queries where a stale empty answer is harmless. Gating on preferSpeed would
 * have let the poller's fresh discovery get permanently cached as "no
 * results" by SD's very first empty answer, silently hiding reviews published
 * within the 24h SERP cache TTL. Extracted for testability per CLAUDE.md rule 15.
 *
 * opaqueDropped (BRO-7171 Stage 2b): an [] produced by dropping Google's opaque
 * redirect tokens is not "Google found nothing"; it is "Google found results we
 * could not read", so it is never authoritative.
 */
function shouldAcceptEmptyScrapingdogSerp(sdResults, emptyAuthoritative, opaqueDropped = 0) {
  return sdResults !== null && sdResults.length === 0 && emptyAuthoritative !== false && !(opaqueDropped > 0);
}

function _effectiveSerpSkips(skipProviders) {
  const skips = new Set(skipProviders || []);
  if (process.env.SERP_NO_SB === '1') skips.add('scrapingbee');
  return skips;
}

const { serpQueryBudgetAllows } = require('./serp-query-cap');
let _serpQueryCount = 0;
let _serpQueryCapLogged = false;
function getSerpQueryCount() { return _serpQueryCount; }
function _resetSerpQueryCountForTests() { _serpQueryCount = 0; _serpQueryCapLogged = false; }

// BRO-9733: same-run duplicate searches. The scraper-spend ledger (Dec 19-21) showed ~1,300 Scrapingdog searches a
// day repeating the exact same query inside the same process within 60 seconds (2,826 of them from gather-reviews,
// e.g. the alternate-title retry rebuilding the original query). Nothing new can appear on Google in that minute, so
// identical calls inside RUN_MEMO_TTL_MS share one answer (in-flight calls share the promise). This never spans runs
// or ticks, so press-window freshness (the poller's per-tick re-asks, gather's opening-night mode) is untouched.
// Failures (null results) and EMPTY answers are never memoized: an empty can turn into a hit within the minute when a
// review is indexed, and press-window callers deliberately re-ask (ship-check review, Dec 21). Off switch: SERP_RUN_MEMO_DISABLED=1. Under node --test the memo is
// off unless a test sets globalThis.__SERP_RUN_MEMO_TEST__ (mocked chains expect each call to reach the provider).
const RUN_MEMO_TTL_MS = 60 * 1000;
const _runMemo = new Map();
function _runMemoActive() {
  if (process.env.SERP_RUN_MEMO_DISABLED === '1') return false;
  if (process.env.NODE_TEST_CONTEXT && !globalThis.__SERP_RUN_MEMO_TEST__) return false;
  return true;
}
const _storeIds = new WeakMap(); let _storeSeq = 0;
function _storeId(store) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) return store ? String(store) : null;
  if (!_storeIds.has(store)) _storeIds.set(store, ++_storeSeq);
  return _storeIds.get(store);
}
function _runMemoKey(query, dateRange, preferSpeed, geoOverride, skipProviders, emptyAuthoritative, negativeCacheTtlMs, page, chainOpts) {
  const d = (x) => (x instanceof Date ? x.toISOString() : x || '');
  return JSON.stringify([query, dateRange ? [d(dateRange.dateMin), d(dateRange.dateMax)] : null, !!preferSpeed, geoOverride || '',
    skipProviders && typeof skipProviders === 'object' && typeof skipProviders[Symbol.iterator] === 'function' ? [...skipProviders].map(String).sort() : skipProviders || null, emptyAuthoritative !== false,
    negativeCacheTtlMs || null, page || 0, chainOpts && chainOpts.secondOpinion === false ? 0 : 1,
    // Every chainOpts field that changes the answer must be in the key (resolveOpaque returns more rows; the negative
    // store picks gather vs poller). A new chainOpts field needs adding here too.
    !!(chainOpts && chainOpts.resolveOpaque), !!(chainOpts && chainOpts.hiddenSites), !!(chainOpts && chainOpts.hiddenRows), (chainOpts && chainOpts.emptyReasks) || 1, !!(chainOpts && chainOpts.outcome), _storeId(chainOpts && chainOpts.negativeCacheStore),
    // The live chain reads the spend-tagged show (market gates, press-window guard), so answers never cross shows.
    currentSpendShowId() || null]);
}
async function _serpWithChain(query, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, geoOverride, skipProviders, emptyAuthoritative = true, negativeCacheTtlMs = null, page = 0, chainOpts = {}) {
  const run = () => _serpWithChainLive(query, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, geoOverride, skipProviders, emptyAuthoritative, negativeCacheTtlMs, page, chainOpts);
  // hiddenSites / hiddenRows are filled as a side effect, which a replayed answer cannot do.
  if (!_runMemoActive() || (chainOpts && (chainOpts.hiddenSites || chainOpts.hiddenRows || chainOpts.outcome))) return run();
  const key = _runMemoKey(query, dateRange, preferSpeed, geoOverride, skipProviders, emptyAuthoritative, negativeCacheTtlMs, page, chainOpts);
  const now = Date.now();
  for (const [k, v] of _runMemo) if (now - v.at > RUN_MEMO_TTL_MS) _runMemo.delete(k);
  const hit = _runMemo.get(key);
  const copy = (r) => (r && Array.isArray(r.results) ? { ...r, results: r.results.map((x) => (x && typeof x === 'object' ? { ...x } : x)) } : r);
  const reusable = (r) => r && Array.isArray(r.results) && r.results.length > 0;
  if (hit) {
    let r = null;
    try { r = await hit.promise; } catch (_) { r = null; } // the first caller's failure is its own; ask live below
    if (reusable(r)) {
      (log || console.log)('    ↺ Same search ran under a minute ago in this run: reusing its answer (BRO-9733)');
      return copy(r);
    }
  }
  const promise = run();
  _runMemo.set(key, { at: now, promise });
  let r;
  try { r = await promise; } catch (e) { if (_runMemo.get(key) && _runMemo.get(key).promise === promise) _runMemo.delete(key); throw e; }
  if (!reusable(r)) { if (_runMemo.get(key) && _runMemo.get(key).promise === promise) _runMemo.delete(key); }
  return copy(r);
}
function _resetSerpRunMemoForTests() { _runMemo.clear(); }

async function _serpWithChainLive(query, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, geoOverride, skipProviders, emptyAuthoritative = true, negativeCacheTtlMs = null, page = 0, chainOpts = {}) {
  const _skips = _effectiveSerpSkips(skipProviders);
  // BRO-7531: false = a clean Scrapingdog empty stands for this tick (still never
  // cached 24h). Only meaningful with emptyAuthoritative:false. See
  // serp-second-opinion-policy.js.
  const secondOpinion = !(chainOpts && chainOpts.secondOpinion === false);
  // BRO-8323: gather-reviews' non-Broadway press-night passes use the 2.5h gather store; everything else the poller's 45-min one.
  const _negStore = chainOpts && chainOpts.negativeCacheStore === 'gather' ? _serpGatherNegativeCache : _serpNegativeCache;
  // BRO-8721: resolve Google's opaque click tokens (paced GETs). Opt-in (URL_FIND),
  // and never on a fast or press-night flow, which must not wait on pacing.
  const _resolveOpaque = !!(chainOpts && chainOpts.resolveOpaque) && !preferSpeed && emptyAuthoritative !== false;
  // Relevant tokens left unresolved (breaker/cap/busy): the answer is
  // incomplete, so it is never written to the 24h cache.
  let _unresolvedWorth = 0;
  // BRO-7531: on emptyAuthoritative:false flows a `site:` answer with zero
  // on-domain results is Google's "no exact match" filler, i.e. an empty in
  // disguise. Never serve it from, or write it to, the 24h cache there.
  const _offDomainOnly = (rs) => emptyAuthoritative === false && isOffDomainOnlyAnswer(query, rs, domainMatchesExpected);
  // 24h disk cache — same query within TTL returns cached results, no API call.
  // Cuts duplicate SERP spend across orchestrator iterations, poller dispatches,
  // gather-reviews runs targeting the same shows. See scripts/lib/serp-cache.js.
  //
  // dateMax is rounded to weekly buckets in the cache key (downstream SERP call
  // still uses the precise dateMax). Without this, calculateDateWindow's
  // now+30d window made the cache key churn daily on every open show — neutering
  // the cache for the highest-volume case. Weekly buckets keep results stable
  // enough that one cached snapshot serves a whole week of queries with near-
  // identical Google windows.
  const _weeklyBucket = (d) => {
    if (!d) return '';
    const wkMs = 7 * 24 * 60 * 60 * 1000;
    return new Date(Math.floor(d.getTime() / wkMs) * wkMs).toISOString().split('T')[0];
  };
  const resolvedGeo = _resolveGeo(query, geoOverride);
  const _marketSkips = sbSerpMarketSkips(currentSpendShowId());
  const cacheOpts = {
    geo: resolvedGeo,
    ...(_marketSkips.size ? { nosb: '1' } : {}),
    // BRO-8721: answers with resolved tokens hold more results; keep them apart.
    ...(_resolveOpaque ? { ro: '1' } : {}),
    // BRO-8829: an entry written without hidden rows must not answer a caller that counts them.
    ...(chainOpts && chainOpts.hiddenRows ? { hr: '1' } : {}),
    dateMin: dateRange ? dateRange.dateMin.toISOString().split('T')[0] : '',
    dateMax: dateRange ? _weeklyBucket(dateRange.dateMax) : '',
    // Page MUST be part of the key or page 2/3 of a paginated sweep returns
    // page 1's cached results (task #872 — the deep-page arm would silently
    // become three copies of the same ten URLs).
    ...(page > 0 ? { page: String(page) } : {}),
  };
  const cached = _serpCache.get(query, cacheOpts);
  // emptyAuthoritative:false (press night): a cached EMPTY answer written before
  // the reviews were indexed must not win (BRO-5914), so fall through to live.
  // BRO-9733: same for emptyAuthoritative callers when the spend-tagged show is inside its press-night window.
  const _pressWindowEmptyGuard = emptyAuthoritative && showIdInPressWindow(currentSpendShowId());
  const _cachedEmptyStale = (!emptyAuthoritative || _pressWindowEmptyGuard) && cached && Array.isArray(cached.results) && cached.results.length === 0;
  // BRO-7171 Stage 2b: entries cached before opaque-token filtering may hold
  // google /url?q=CAES... or /goto tokens. Serve the readable rest; an entry that
  // was ALL tokens is a miss (asking live beats serving 24h of nothing).
  const _cachedClean = cached && Array.isArray(cached.results) ? dropUnresolvableSerpResults(cached.results) : null;
  const _cachedAllOpaque = !!_cachedClean && _cachedClean.dropped > 0 && _cachedClean.results.length === 0;
  const _cachedOffDomainStale = !!cached && _offDomainOnly(cached.results);
  if (cached && !_cachedEmptyStale && !_cachedAllOpaque && !_cachedOffDomainStale) {
    log(`    📦 SERP cache hit: "${query.slice(0, 60)}..."`);
    if (chainOpts && chainOpts.hiddenSites) chainOpts.hiddenSites.push(...(cached.hiddenSites || []));
    if (chainOpts && chainOpts.hiddenRows) chainOpts.hiddenRows.push(...(cached.hiddenRows || []));
    return { results: _cachedClean ? _cachedClean.results : cached.results, provider: `${cached.provider}-cached` };
  }

  // Short negative-result cache (T11): opt-in only, via negativeCacheTtlMs from
  // serp-negative-cache-policy.js. Distinct from the 24h cache above — this
  // exists specifically for emptyAuthoritative:false callers (the poller's SERP
  // backup layer), where a genuine empty result is normally never cached at all
  // because "no results yet" often means "not published yet." OB/WE shows can
  // tolerate a 45-min window of that risk to cut repeat BD/SB spend across
  // consecutive poll ticks; Broadway never sets this (see policy file).
  if (negativeCacheTtlMs) {
    const negCached = _negStore.get(query, cacheOpts);
    if (negCached) {
      log(`    📦 SERP negative-cache hit (${Math.round(negativeCacheTtlMs / 60000)}min): "${query.slice(0, 60)}..."`);
      return { results: negCached.results, provider: `${negCached.provider}-negcached` };
    }
  }

  // Press-night per-show cap (BRO-5914). Check-only, and AFTER the cache reads
  // so a capped show still gets free cached answers. Covers every provider in
  // the chain: SD can be skipped (breaker, quota, flag) without lifting it.
  // null = "all providers unavailable" -> '__SERP_UNAVAILABLE__', which ends
  // this show's SERP phase only; the tag is per show-night, so other shows run.
  const _pnCap = pressNightCapStatus();
  if (_pnCap.exceeded) {
    log(`    ⛔ Press-night spend cap (${_pnCap.reason}) — no SERP providers called for this show`);
    return { results: null, provider: 'press-night-capped' };
  }

  // Per-process live-query cap (SERP_QUERY_BUDGET, BRO-7171; default off).
  // After both cache reads, so cached answers stay free; one count per query
  // however many providers the chain below tries. null -> '__SERP_UNAVAILABLE__'
  // (non-evidence: callers do not advance serpRetryCount on it).
  const _qCap = serpQueryBudgetAllows(_serpQueryCount, process.env.SERP_QUERY_BUDGET);
  if (!_qCap.allowed) {
    if (!_serpQueryCapLogged) {
      log(`    ⛔ SERP query budget reached (${_qCap.budget} live queries this process) — no SERP providers called`);
      _serpQueryCapLogged = true;
    }
    return { results: null, provider: 'serp-query-capped' };
  }
  _serpQueryCount++;

  // Scrapingdog first (flag-gated, ~3x cheaper than BD SERP). On a real fetch
  // failure (null) it falls through to the existing BD/SB chain, which stays
  // as the safety net.
  let _fallbackFrom = null;
  // A skip-truncated chain (SERP_NO_SB / skipProviders) must not park answers a
  // normal run would have escalated: see the cache-poisoning note further down.
  const _chainTruncated = _skips.size > 0;
  // BRO-8323: a Scrapingdog re-ask that FAILED leaves the first (known-unreliable) answer
  // unconfirmed, so it must not be parked in the short negative cache.
  let _reaskFailed = false;
  let _sdFiller = null; // off-domain-only Scrapingdog answer that was escalated
  // BRO-7531: Scrapingdog's request went out and came back as a literal, readable
  // empty. A failure, an all-opaque answer, or off-domain filler (the site:
  // filter was ignored) says nothing about the outlet, so it is no opinion.
  let _sdClean = false;
  // BRO-6867: Scrapingdog's request went out and came back (any readable shape).
  let _sdAnswered = false;
  const _hiddenRows = (chainOpts && chainOpts.hiddenRows) || null;
  if (USE_SCRAPINGDOG && SCRAPINGDOG_API_KEY && !_skips.has('scrapingdog')) {
    const _hiddenSites = (chainOpts && chainOpts.hiddenSites) || null;
    let sdAttempt = { resolveOpaque: _resolveOpaque, hiddenSites: _hiddenSites, hiddenRows: _hiddenRows ? [] : null };
    let sdResults = await _serpViaScrapingdog(query, log, dateRange, resolvedGeo, preferSpeed, page, sdAttempt);
    // BRO-7531: one same-vendor re-ask (5 credits, same yield as a first ask) in
    // two cases. (1) Scrapingdog ignored the site: filter (roughly 1 ask in 3)
    // and answered with unrelated domains. (2) A clean empty on a flow that has
    // no ScrapingBee / Bright Data second opinion: its empties are wrong often
    // enough that one must not stand alone. Only an answer with usable results
    // replaces the first. Lives here, not in _serpViaScrapingdog, so image/other
    // callers do not inherit it. Never more than one re-ask per query.
    const _reaskIgnored = shouldReaskIgnoredSiteFilter(query, sdResults, domainMatchesExpected);
    const _reaskEmpty = !_reaskIgnored && shouldReaskEmptyWithoutSecondOpinion(sdResults, emptyAuthoritative, secondOpinion, sdAttempt.opaque);
    if (_reaskIgnored || _reaskEmpty) {
      const why = _reaskIgnored ? 'site: filter was ignored (all results off-domain)' : '0 results and no second opinion for this market';
      const reAttempt = { resolveOpaque: _resolveOpaque, hiddenSites: _hiddenSites, hiddenRows: _hiddenRows ? [] : null };
      const again = await _serpViaScrapingdog(query, log, dateRange, resolvedGeo, preferSpeed, page, reAttempt);
      if (preferReaskAnswer(query, again, domainMatchesExpected)) {
        log(`    ↻ Scrapingdog SERP: ${why} — re-ask returned ${_reaskIgnored ? 'on-domain ' : ''}results`);
        sdResults = again;
        sdAttempt = reAttempt;
      } else {
        if (again === null) _reaskFailed = true;
        log(`    ↻ Scrapingdog SERP: ${why} — re-ask ${again === null ? 'failed' : again.length === 0 ? 'came back empty' : 'was off-domain again'}, keeping the first answer`);
      }
    }
    // BRO-10189: a date-ranged empty is wrong more often than right; ask again before believing it.
    const _emptyReasks = datedEmptyReasks({ query, dated: !!dateRange, sdResults, emptyAuthoritative, opaqueDropped: sdAttempt.opaque, emptyReasks: (chainOpts && chainOpts.emptyReasks) || 1 });
    for (let i = 1; i <= _emptyReasks; i++) {
      if (!serpQueryBudgetAllows(_serpQueryCount, process.env.SERP_QUERY_BUDGET).allowed) { // unproven, like a failed re-ask
        _reaskFailed = true;
        if (chainOpts && chainOpts.outcome) chainOpts.outcome.unprovenEmpty = true;
        break;
      }
      _serpQueryCount++; // a paid ask, so it counts against SERP_QUERY_BUDGET
      const reAttempt = { resolveOpaque: _resolveOpaque, hiddenSites: _hiddenSites, hiddenRows: _hiddenRows ? [] : null };
      const again = await _serpViaScrapingdog(query, log, dateRange, resolvedGeo, preferSpeed, page, reAttempt);
      if (again === null) { // unproven empty: kept for this ask, not cached, and the caller can tell
        _reaskFailed = true;
        if (chainOpts && chainOpts.outcome) chainOpts.outcome.unprovenEmpty = true;
        break;
      }
      sdResults = again;
      sdAttempt = reAttempt;
      if (again.length > 0 || reAttempt.opaque > 0) { log(`    ↻ Scrapingdog SERP: empty answer to a dated query was false, re-ask ${i} returned results`); break; }
    }
    // Only the kept answer's hidden rows, so a re-ask is not counted twice.
    if (_hiddenRows) _hiddenRows.push(...sdAttempt.hiddenRows);
    // Relevant results Scrapingdog hid behind unresolved tokens: the chain's
    // answer is incomplete whichever provider ends up answering (no cache).
    _unresolvedWorth += sdAttempt.unresolvedWorth || 0;
    if (sdResults && sdResults.length > 0) {
      if (!_offDomainOnly(sdResults)) {
        if (!(sdAttempt.unresolvedWorth > 0)) _serpCache.set(query, cacheOpts, { results: sdResults, provider: 'scrapingdog', ...(_hiddenSites && _hiddenSites.length ? { hiddenSites: _hiddenSites } : {}), ...(_hiddenRows && _hiddenRows.length ? { hiddenRows: _hiddenRows } : {}) });
        return { results: sdResults, provider: 'scrapingdog' };
      }
      if (!shouldEscalateOffDomainAnswer(true, emptyAuthoritative, secondOpinion)) {
        log('    ↺ Scrapingdog SERP: no on-domain results for the site: query — not cached 24h (press-night flow)');
        if (negativeCacheTtlMs && !_chainTruncated && !_reaskFailed) _negStore.set(query, cacheOpts, { results: sdResults, provider: 'scrapingdog' });
        return { results: sdResults, provider: 'scrapingdog' };
      }
      // Press night with a second opinion: off-domain filler is an empty in
      // disguise, so it reaches ScrapingBee / Bright Data like a literal empty.
      // If they find nothing either, the filler is returned as before (uncached).
      log('    ↺ Scrapingdog SERP: no on-domain results for the site: query — asking the second-opinion providers');
      _sdFiller = sdResults;
    }
    // Empty-authoritative mode (task #213): sdResults !== null means SD's own
    // request SUCCEEDED and found 0 organic results — that's an answer, not a
    // gap. Log analysis of 10 recent CI runs showed 88% of BD SERP calls were
    // immediately preceded by exactly this case (an SD success with 0 results),
    // not an SD failure — BD was re-asking a question SD had already answered.
    // emptyAuthoritative:false (opening-night-poller.js) is EXEMPT: there,
    // empty commonly means "review hasn't published yet," so it must still
    // fall through to BD/SB rather than being cached/accepted as a final
    // answer. NOT gated on preferSpeed — see shouldAcceptEmptyScrapingdogSerp.
    if (shouldAcceptEmptyScrapingdogSerp(sdResults, emptyAuthoritative, sdAttempt.opaque)) {
      log('    ✓ Scrapingdog SERP: 0 organic results — accepting as authoritative, skipping BD/SB');
      if (!_pressWindowEmptyGuard && !_reaskFailed) _serpCache.set(query, cacheOpts, { results: [], provider: 'scrapingdog-empty' }); // BRO-9733
      return { results: [], provider: 'scrapingdog-empty' };
    }
    // BRO-7531: markets that opted out of the second opinion (OB / off-West-End
    // press nights). The empty stands for this tick; it is NOT written to the
    // 24h cache, so the next tick asks Scrapingdog again.
    if (shouldSkipSecondOpinion(sdResults, emptyAuthoritative, secondOpinion, sdAttempt.opaque)) {
      log('    ✓ Scrapingdog SERP: 0 organic results — final for this tick (no second opinion for this market), not cached');
      if (negativeCacheTtlMs && !_chainTruncated && !_reaskFailed) _negStore.set(query, cacheOpts, { results: [], provider: 'scrapingdog-empty-uncached' });
      return { results: [], provider: 'scrapingdog-empty-uncached' };
    }
    // Reaching BD/SB after an SD request really went out: tag their ledger
    // rows (BRO-3344). A skipped SD (breaker/quota/cap) is not a fallback.
    // An all-opaque SD answer is tagged apart from an SD failure (provider-telemetry).
    if (sdAttempt.ran) _fallbackFrom = sdAttempt.opaque > 0 && Array.isArray(sdResults) ? 'scrapingdog-opaque' : 'scrapingdog';
    _sdClean = !!sdAttempt.ran && Array.isArray(sdResults) && sdResults.length === 0 && !(sdAttempt.opaque > 0);
    _sdAnswered = !!sdAttempt.ran && Array.isArray(sdResults);
  }

  const _entries = {
    scrapingbee: { fn: _serpViaScrapingBee, key: scrapingBeeKey, name: 'scrapingbee' },
    brightdata: { fn: _serpViaBrightData, key: brightDataKey, name: 'brightdata' },
  };
  // BRO-8323: ScrapingBee is Broadway's tier. A non-Broadway show's chain drops it (_marketSkips,
  // computed with the cache key above). Kept out of _skips on purpose: _chainTruncated would stop
  // caching that market's empty answers. Those answers sit under their own cache partition (nosb)
  // so a Broadway lookup of the same query text never reads an empty that SB was never asked.
  const _chainSkips = _marketSkips.size ? new Set([..._skips, ..._marketSkips]) : _skips;
  const _chain = serpChainOrder(effectivePreferSpeed({ preferSpeed, emptyAuthoritative, sdAnswered: _sdAnswered }), _chainSkips).map(name => _entries[name]);
  if (_chain.length === 0) {
    if (_sdFiller) return { results: _sdFiller, provider: 'scrapingdog' };
    log('    ⚠ All SERP providers skipped (skipProviders/SERP_NO_SB) — no results');
    return { results: null, provider: 'none' };
  }
  const primary = _chain[0];
  const fallback = _chain[1] || null;

  // Geo override only flows to BD providers — ScrapingBee's SERP endpoint does
  // not accept a country param (its /store/google endpoint geo-localizes by SB's
  // own proxy pool, not by a request param). Pass undefined to SB to keep the
  // existing behavior.
  const bdGeo = geoOverride;
  const _bdAttempt = {};
  const _withGeo = (fn) => (q, k, l, dr) => (fn === _serpViaBrightData
    ? fn(q, k, l, dr, bdGeo, page, _bdAttempt)
    : fn(q, k, l, dr, page));

  // BRO-7171 Stage 2b: Bright Data / ScrapingBee return Google's relative
  // /goto?url=CAES... tokens too, with no breadcrumb to rebuild from. Drop them
  // here, the one point every BD/SB answer passes through.
  // Tokens dropped here make an empty answer "unreadable", not "nothing found",
  // so such an empty answer is never cached (see shouldCache below).
  let _tokensDropped = 0;
  const _readable = async (rs) => {
    if (!Array.isArray(rs)) return rs;
    if (_resolveOpaque) {
      const rr = await require('./serp-opaque-resolve').resolveOpaqueResults(rs, query);
      _unresolvedWorth += rr.unresolvedWorth;
      rs = rr.results;
    }
    const d = dropUnresolvableSerpResults(rs);
    _tokensDropped += d.dropped;
    // BRO-10236: a caller counting hidden results must hear about these too, not only Scrapingdog's.
    if (_hiddenRows && d.dropped) {
      const kept = new Set(d.results.map((r) => r.title));
      const known = new Set(_hiddenRows.map((r) => r.title));
      for (const r of rs) if (r && !kept.has(r.title) && !known.has(r.title || '')) noteHidden({ hiddenRows: _hiddenRows }, r);
    }
    return d.results;
  };
  let results = await _readable(await withSpendFallback(_fallbackFrom, () => _withGeo(primary.fn)(query, primary.key, log, dateRange)));
  let provider = primary.name;
  // BRO-7531, widened by BRO-6867 (owner option A): on a press-night flow, when
  // Scrapingdog answered at all (empty, filler or opaque links) and
  // Bright Data (asked first) then really answered with nothing, ScrapingBee is
  // not asked as a third vendor on this pass. That two-vendor empty is never
  // parked (not in the 24h cache, not in the 45-min negative cache), so the
  // next pass asks all of them again. A small audit sample still
  // asks, so a review only ScrapingBee would have found shows up in the logs
  // (THIRD-OPINION-HIT). Every other case asks the other vendor as before.
  const _primaryEmpty = !results || results.length === 0;
  const _thirdCtx = {
    primaryName: primary.name, primaryResults: results, primaryStructured: _bdAttempt.structured === true,
    tokensDropped: _tokensDropped, sdClean: _sdClean, sdAnswered: _sdAnswered, emptyAuthoritative,
  };
  const _skipThird = _primaryEmpty && !shouldAskOtherSecondOpinion(_thirdCtx);
  const _auditThird = _skipThird && shouldAuditThirdOpinion();
  const _thirdSkipped = !!fallback && _skipThird && !_auditThird;
  if (fallback && _primaryEmpty && (!_skipThird || _auditThird)) {
    const fbResults = await _readable(await withSpendFallback(primary.key ? primary.name : _fallbackFrom, () => _withGeo(fallback.fn)(query, fallback.key, log, dateRange)));
    if (fbResults && fbResults.length > 0) {
      if (_auditThird && !_offDomainOnly(fbResults)) {
        console.warn(`THIRD-OPINION-HIT [${fallback.name}] found ${fbResults.length} result(s) after Scrapingdog and ${primary.name} answered with nothing: ${query}`);
      }
      results = fbResults;
      provider = fallback.name;
    } else if (!results && !fbResults) {
      results = null; // Both providers down
    }
  } else if (fallback && _skipThird) {
    log(`    ↷ ${fallback.name} not asked: Scrapingdog and ${primary.name} both answered with nothing (press-night flow, asked again next pass)`);
  }

  // The second opinion found nothing (or was down): hand back Scrapingdog's
  // off-domain answer as before. It is never cached 24h (see _resultsOffDomainOnly).
  if (_sdFiller && (!results || results.length === 0)) {
    results = _sdFiller;
    provider = 'scrapingdog';
  }

  // Cache successful results. Empty arrays ARE cached for routine flows because
  // "no organic results" is a stable answer. EXCEPTION: emptyAuthoritative:false
  // (opening-night-poller.js) — there, an empty array often means "review
  // hasn't dropped yet" — caching it would hide a freshly-published review for
  // up to 24h. So we skip caching empty results on that path; routine
  // gather-reviews scans still benefit from negative caching. Keyed on
  // emptyAuthoritative, not preferSpeed — see shouldAcceptEmptyScrapingdogSerp
  // for why preferSpeed doesn't correlate with "might resolve later" (a
  // codebase-review pass found opening-night-poller.js passes preferSpeed:false).
  // Never cache empty results from a skip-truncated chain: a backfill run with
  // SERP_NO_SB would otherwise cache "no results" and suppress a later normal
  // run's SB fallback for the cache TTL (cache poisoning across modes).
  const _resultsOffDomainOnly = results !== null && _offDomainOnly(results);
  const shouldCache = results !== null
    && !(_unresolvedWorth > 0)
    && !_resultsOffDomainOnly
    && !(_tokensDropped > 0 && results.length === 0)
    && !(emptyAuthoritative === false && results.length === 0)
    && !(_pressWindowEmptyGuard && results.length === 0) // BRO-9733
    && !(_chainTruncated && results.length === 0);
  if (shouldCache) {
    _serpCache.set(query, cacheOpts, { results, provider, ...(_hiddenRows && _hiddenRows.length ? { hiddenRows: _hiddenRows } : {}) });
  } else if (
    negativeCacheTtlMs
    && results !== null
    && (results.length === 0 || _resultsOffDomainOnly)
    && emptyAuthoritative === false
    && !_chainTruncated
    && !_thirdSkipped
    && !(_tokensDropped > 0 && results.length === 0)
    && !_reaskFailed
  ) {
    // T11: the 24h cache above intentionally skipped this write (empty +
    // emptyAuthoritative:false), but the caller opted into a short negative
    // cache for this market — stash it there instead, on that store's own short TTL (45 min poller, 2.5h gather).
    _negStore.set(query, cacheOpts, { results, provider });
  }
  return { results, provider };
}

// ============================================================================
// Main discovery function
// ============================================================================

/**
 * Discover correct URL for a review via Google SERP search.
 * Default provider chain: Bright Data (cheap) → ScrapingBee (fast fallback).
 * With preferSpeed=true: ScrapingBee (fast) → Bright Data (fallback).
 *
 * @param {Object} review - Review object with showId, outletId, outlet, url
 * @param {string} scrapingBeeKey - ScrapingBee API key (can be empty)
 * @param {Object} [options] - Optional settings
 * @param {string} [options.brightDataKey] - Bright Data API token (fallback provider)
 * @param {Function} [options.log] - Logging function (default: console.log)
 * @param {{ dateMin: Date, dateMax: Date }} [options.dateRange] - Optional date range for Google's tbs filter
 * @param {boolean} [options.returnMetadata] - If true, return { url, serpTitle } instead of just url
 * @param {boolean} [options.preferSpeed] - If true, use ScrapingBee first (sync, ~1-3s) instead of BrightData (async, ~4-20s). Use for time-sensitive flows like opening night polling.
 * @param {boolean} [options.forceHistorical] - If true, skip date filter entirely from the first query (best for pre-2005 shows where Google date metadata is unreliable).
 * @param {boolean} [options.emptyAuthoritative] - Default true. If false, a Scrapingdog SERP success with 0 results does NOT short-circuit the BD/SB fallback and is never cached — use for flows where "no results yet" may mean "not published yet" (e.g. opening-night-poller.js).
 * @param {number|null} [options.negativeCacheTtlMs] - Opt-in short negative-result cache for emptyAuthoritative:false callers (T11 — see scripts/lib/serp-negative-cache-policy.js). Default null (no negative caching, existing behavior).
 * @param {'gather'|null} [options.negativeCacheStore] - Which negative cache: 'gather' = 2.5h store kept in the 24h cache dir (gather-reviews non-Broadway press night, BRO-8323); default the poller's 45-min store.
 * @param {boolean} [options.secondOpinion] - Default true. Set false (with emptyAuthoritative:false) to accept a clean Scrapingdog empty for this call without re-asking ScrapingBee/Bright Data; the empty is still never written to the 24h cache. Policy: scripts/lib/serp-second-opinion-policy.js (BRO-7531).
 * @returns {string|null|'__SERP_UNAVAILABLE__'|{url: string, serpTitle: string}} - Discovered URL (or object if returnMetadata)
 */
/**
 * BRO-8721: URL_FIND's retry queries after the first finds nothing usable.
 * 'surname': site + quoted title + critic surname; 'bare': site + quoted title.
 * Neither carries "review" / "Broadway" / the year. Pure; null = not applicable.
 */
function urlFindVariantQuery(variant, { siteClause = '', serpTitle, outletName = '', criticName = '' }) {
  if (!serpTitle) return null;
  const scope = siteClause ? `${siteClause} "${serpTitle}"` : `"${serpTitle}" "${outletName}"`;
  if (variant === 'surname') {
    const surname = String(criticName || '').trim().split(/\s+/).pop();
    return surname && surname.length >= 2 ? `${scope} ${surname}` : null;
  }
  if (variant === 'bare') return scope;
  return null;
}
const URL_FIND_VARIANTS = Object.freeze(['surname', 'bare']);

/**
 * BRO-8721 (urlFind only): the result's snippet says it is a review: a theatre
 * review word, or the critic's full name ("..., Helen Shaw writes."). The New
 * Yorker's "Tom Stoppard Resurrects the Past in Leopoldstadt" at /magazine/
 * carries none in its title or URL. Pure.
 */
function snippetSignalsReview(snippet, criticName) {
  const s = String(snippet || '').toLowerCase();
  if (!s) return false;
  if (/\b(?:review|reviewed|theat(?:er|re)|stage[sd]?|staging|musical|broadway|west end|playwright|production|revival|directed by|performance)\b/.test(s)) return true;
  const name = String(criticName || '').trim().toLowerCase();
  return name.includes(' ') && s.includes(name);
}

async function discoverCorrectUrl(review, scrapingBeeKey, options = {}) {
  // Attribute every query variant and provider attempt to the requested outlet
  // and show. The shared async context also preserves fallback_from and keeps
  // simultaneous discoveries apart, without storing query text in the ledger.
  return withSpendShow(review.showId, () => withSpendOutlet(review.outletId, async () =>
    toArticleUrl(await _discoverCorrectUrl(review, scrapingBeeKey, options))));
}

// BRO-6486: Google indexes WordPress photo-attachment pages
// (<review>/attachment/<photo>/), which hold no review text. Every SERP caller
// (collect-review-texts, gather-reviews wrongUrl retry, rediscover) stores what
// this returns as review.url, so hand back the parent article instead.
function toArticleUrl(result) {
  const { wordpressAttachmentParentUrl } = require('./non-review-url-patterns');
  if (typeof result === 'string') return wordpressAttachmentParentUrl(result) || result;
  if (result && typeof result === 'object' && typeof result.url === 'string') {
    const parent = wordpressAttachmentParentUrl(result.url);
    return parent ? { ...result, url: parent } : result;
  }
  return result;
}

/**
 * Links once adopted for this review and taken back. Callers build their own search object and mostly leave the field out
 * (the collector would have fetched the same Variety reprint for Rocky again, BRO-9183), so the file itself is asked too.
 */
function rejectedAdoptions(review) {
  const own = Array.isArray(review.serpRejectedUrls) ? review.serpRejectedUrls : [];
  let stored = [];
  try { if (review.filePath) stored = JSON.parse(require('fs').readFileSync(review.filePath, 'utf8')).serpRejectedUrls || []; } catch { /* no file yet */ }
  return [...new Set([...own, ...(Array.isArray(stored) ? stored : [])])];
}

async function _discoverCorrectUrl(review, scrapingBeeKey, options = {}) {
  const rejectedUrls = rejectedAdoptions(review);
  const log = options.log || console.log;
  const brightDataKey = options.brightDataKey || '';
  let dateRange = options.dateRange || null;
  const returnMetadata = options.returnMetadata || false;
  const preferSpeed = options.preferSpeed || false;
  const forceHistorical = options.forceHistorical || false;
  const emptyAuthoritative = options.emptyAuthoritative !== false;
  const negativeCacheTtlMs = options.negativeCacheTtlMs || null;
  // BRO-7531: see serp-second-opinion-policy.js. Default keeps the second opinion.
  // BRO-8721 urlFind (gap-recovery URL_FIND, whose fetch + acceptance gate
  // proves every candidate): resolve opaque Google tokens, read all 10
  // results, and take a review signal from the snippet too.
  const urlFindMode = options.urlFind === true;
  const queryVariant = urlFindMode ? (options.queryVariant || null) : null;
  const chainOpts = { secondOpinion: options.secondOpinion !== false, negativeCacheStore: options.negativeCacheStore || null, resolveOpaque: urlFindMode };

  if (!scrapingBeeKey && !brightDataKey) return '__SERP_UNAVAILABLE__';

  const showInfo = getShowInfo(review.showId);
  if (!showInfo.title) return null;

  // Auto-compute date range when caller doesn't provide one (prevents cross-production SERP contamination)
  // Skip entirely for historical mode — Google's date filter is unreliable for articles >5 years old.
  if (!forceHistorical && !dateRange && showInfo) {
    dateRange = calculateDateWindow(showInfo);
  }

  // Get domain for the outlet (explicit override > OUTLET_DOMAINS map)
  const outletId = (review.outletId || '').toLowerCase();
  const domain = options.domainOverride || OUTLET_DOMAINS[outletId];

  // Extract old URL's domain for fallback matching — hoisted above the
  // eligibility gate below so a domainless outlet with a legitimate existing
  // review URL can still anchor host verification to it (preserves dead-link
  // recovery for rediscover-review-urls.js / recover-serp-text.js /
  // retry-wrong-urls.js on domainless outlets that are already correctly
  // attributed).
  let oldDomain = '';
  try {
    oldDomain = new URL(review.url).hostname.replace(/^www\./, '');
  } catch (e) {}

  // Skip outlets with no resolvable registry domain AND no existing review
  // URL to anchor to — see isOutletEligibleForSerpDiscovery for why. Checked
  // before any SERP call (saves the API cost too). A domainless outlet that
  // already has a correctly-attributed review.url is NOT skipped here —
  // oldDomain still gives the host-check loop below something real to
  // verify candidates against; only the fully-vacuous case (no registry
  // domain AND no anchor at all) is blocked. That fully-vacuous case is
  // exactly how the-herald/daily-echo/telegraph-uk misattributions happened
  // (task #766) — those were fresh discoveries with no prior URL.
  if (!options.domainOverride && !isOutletEligibleForSerpDiscovery(outletId) && !oldDomain) {
    log(`    ⊘ Skipping SERP discovery for "${outletId}": no registry domain and no existing URL to anchor to (host guard would be vacuous, task #766)`);
    return null;
  }

  // Build search query — include year to disambiguate revivals
  // Include critic name as an unquoted boost when available and trustworthy.
  // Web-search sourced reviews often have fabricated critic names — skip those.
  // A show whose declared priorRuns fall in a DIFFERENT year spans more than
  // one year, so no single year token is correct — pinning the query to the
  // CURRENT engagement's year makes the earlier run's press unfindable. Drop
  // the token only for those shows; the widened SERP date window plus
  // validateSerpCandidate's venue/cast/creative disambiguators carry the
  // anti-contamination load. A prior run in the SAME calendar year keeps the
  // token: dropping it would forfeit a real disambiguator for nothing.
  // [GUARD:PRIOR-RUN-DISCOVERY]
  const priorStartForQuery = earliestPriorRunStart(showInfo);
  const spansPriorRuns = !!priorStartForQuery && !!showInfo.year
    && priorStartForQuery.getUTCFullYear() !== parseInt(showInfo.year, 10);
  const yearClause = (showInfo.year && !spansPriorRuns) ? ` ${showInfo.year}` : '';
  const criticName = (review.criticName && review.criticName !== 'Unknown'
    && review.source !== 'web-search') ? review.criticName : '';
  const criticClause = criticName ? ` ${criticName}` : '';
  const outletName = review.outlet || outletId;

  // For historical shows with recent revivals, anchor SERP to the right production
  // by including the lead actor name. "Bernadette Peters Gypsy Broadway review 2003"
  // surfaces the correct production; "Gypsy Broadway review 2003" returns only the revival.
  const leadActorClause = (forceHistorical && showInfo.leadActor)
    ? ` "${showInfo.leadActor}"` : '';

  // Use market-appropriate search term based on show category
  const marketTerm = reviewSearchKeyword(showInfo);

  // Strip venue/subtitle suffix for alternate search (e.g., "The Tempest - Globe" → "The Tempest")
  // Reviewers omit these suffixes, so SERP with the full title returns 0 results.
  // Also handles "Dog Man - The Musical" → "Dog Man", "Midnight - A New Original..." → "Midnight"
  const primaryTitle = showInfo.title.includes(' - ')
    ? showInfo.title.split(' - ')[0].trim()
    : null;
  // Press titles (shows.json akaTitles): "Billy Crystal 860" is reviewed as
  // "860", so a quoted listing-title query found almost none of its reviews
  // (2026-10-21). Tried in turn after the full title and accepted as a match.
  const altTitles = [primaryTitle, ...(showInfo.akaTitles || [])]
    .filter((t, i, a) => typeof t === 'string' && t.trim().length >= 3
      && t.toLowerCase() !== showInfo.title.toLowerCase()
      && a.findIndex((u) => typeof u === 'string' && u.toLowerCase() === t.toLowerCase()) === i)
    .map((t) => t.trim());

  // Sanitize title for SERP: replace & with "and" to avoid URL encoding issues
  const serpTitle = showInfo.title.replace(/\s*&\s*/g, ' and ');

  let query;
  if (queryVariant) {
    // BRO-8721: headlines at the New Yorker, NYT, Times etc. rarely say
    // "review", "Broadway" or the year, so URL_FIND retries without them.
    query = urlFindVariantQuery(queryVariant, { siteClause: domain ? buildSiteClause(domain) : '', serpTitle, outletName, criticName });
    if (!query) return null;
    // Google's date filter misses old articles (see Fallback 3): none for a show closed >3y.
    const closed = showInfo.closingDate ? new Date(showInfo.closingDate) : null;
    if (closed && (Date.now() - closed.getTime()) > 3 * 365 * 24 * 3600 * 1000) dateRange = null;
  } else if (domain) {
    query = `${buildSiteClause(domain)} "${serpTitle}"${leadActorClause} ${marketTerm}${yearClause}${criticClause}`;
  } else {
    query = `"${serpTitle}"${leadActorClause} ${marketTerm}${yearClause} "${outletName}"${criticClause}`;
  }

  log(`  [URL Discovery] Searching: ${query}`);

  // Provider chain: BD first (cheap) unless preferSpeed (opening night → SB first)
  let { results, provider } = await _serpWithChain(query, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, undefined, undefined, emptyAuthoritative, negativeCacheTtlMs, 0, chainOpts);

  // Both providers down
  if (results === null) {
    log('    ✗ All SERP providers unavailable');
    return '__SERP_UNAVAILABLE__';
  }

  // BRO-7531: an answer with no on-domain result is "nothing found" (the host
  // gate below rejects every row), so let the fallback queries run on it too.
  // They used to run only on a literally empty answer, which skipped the
  // alternate-title / no-site / no-date retries whenever the filter was ignored.
  const undatedRetryInput = {
    outletId, category: showInfo.category, closingDate: showInfo.closingDate,
    // No opening date means no year term in the query: do not retry.
    startDate: showInfo.openingDate && (showInfo.previewsStartDate || showInfo.openingDate),
    hasPriorRuns: !!(showInfo.priorRuns && showInfo.priorRuns.length),
    hasDateRange: !!dateRange, callerDateRange: !!options.dateRange,
    hasSameTitleShow: hasSameTitleShow(review.showId),
  };
  // BRO-10471: when a date-blind outlet can still be asked without the date filter,
  // a page that does not name the show is no answer either.
  const blindRetry = DATE_FILTER_BLIND_OUTLETS.includes(outletId) && shouldRetryUndated(undatedRetryInput);
  const _dropOffDomainOnly = (q, rs) => {
    if (isOffDomainOnlyAnswer(q, rs, domainMatchesExpected)) {
      log('    ↺ No on-domain result for the site: query — treating as empty so the fallback searches run');
      return [];
    }
    if (!blindRetry || !rs.length) return rs;
    const named = rowsThatCouldAnswer(rs, {
      onDomain: (u) => { try { return domainMatchesExpected((domain || oldDomain).replace(/^www\./, ''), new URL(u).hostname.replace(/^www\./, '')); } catch { return false; } },
      // the link already on file is skipped by the loop below, so it is no answer
      urlNamesShow: (u) => u !== String(review.url || '').toLowerCase() && [showInfo.title, ...altTitles].some((t) => urlLooksLikeReview(u, t)),
      isNonReview: (r) => !!nonReviewTerm({ title: (r.title || '').toLowerCase(), url: String(r.url || r.link).toLowerCase(), showTitle: showInfo.title }),
    });
    if (named.length < rs.length) log(`    ↺ Ignoring ${rs.length - named.length} result(s) that cannot be this show's review`);
    return named;
  };
  results = _dropOffDomainOnly(query, results);

  // oldDomain computed above (before the eligibility gate) — reused here.
  // A URL_FIND variant is itself the retry: no fallback queries behind it (BRO-8721).
  if (!results.length && queryVariant) {
    log('    ✗ No search results found');
    return null;
  }
  if (!results.length) {
    // Fallback 1: retry with stripped title (e.g., "The Tempest" instead of "The Tempest - Globe")
    // Reviewers omit venue/subtitle suffixes, causing 0 SERP hits for the full title
    for (const altTitle of altTitles) {
      if (results.length) break;
      let strippedQuery;
      if (domain) {
        strippedQuery = `${buildSiteClause(domain)} "${altTitle}" ${marketTerm}${yearClause}${criticClause}`;
      } else {
        strippedQuery = `"${altTitle}" ${marketTerm}${yearClause} "${outletName}"${criticClause}`;
      }
      log(`    Retry with alternate title: ${strippedQuery}`);
      ({ results, provider } = await _serpWithChain(strippedQuery, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, undefined, undefined, emptyAuthoritative, negativeCacheTtlMs, 0, chainOpts));
      provider = provider ? provider + '-stripped' : null;
      if (results === null) {
        log('    ✗ All SERP providers unavailable');
        return '__SERP_UNAVAILABLE__';
      }
      results = _dropOffDomainOnly(strippedQuery, results);
    }
  }

  if (!results.length) {
    // Fallback 2: broader search without site: restriction, using outlet + critic name
    // This catches articles Google didn't index under the domain (URL changes, redirects)
    if (criticName && (domain || oldDomain)) {
      const fallbackQuery = `"${serpTitle}" "${outletName}" "${criticName}" ${marketTerm}${yearClause}`;
      log(`    Fallback search (no site:): ${fallbackQuery}`);
      ({ results, provider } = await _serpWithChain(fallbackQuery, scrapingBeeKey, brightDataKey, log, dateRange, preferSpeed, undefined, undefined, emptyAuthoritative, negativeCacheTtlMs, 0, chainOpts));
      provider = provider ? provider + '-fallback' : null;
      if (results === null) {
        log('    ✗ All SERP providers unavailable');
        return '__SERP_UNAVAILABLE__';
      }
      // BRO-10112: for a date-blind outlet, an unrelated page from Fallback 2 must not stop the undated retry.
      if (DATE_FILTER_BLIND_OUTLETS.includes(outletId)) results = _dropOffDomainOnly(query, results);
    }

    // Fallback 3: drop the date filter, for historical shows (closed >3 years ago)
    // and for off-Broadway outlets whose pages Google cannot date (BRO-10112).
    // The year keyword in the query is then the disambiguator. Rule:
    // lib/serp-undated-retry.js.
    if (!results || !results.length) {
      if (shouldRetryUndated(undatedRetryInput)) {
        const noDateQuery = domain
          ? `${buildSiteClause(domain)} "${serpTitle}" ${marketTerm}${yearClause}${criticClause}`
          : `"${serpTitle}" ${marketTerm}${yearClause} "${outletName}"${criticClause}`;
        log(`    Fallback 3 (no date filter): ${noDateQuery}`);
        ({ results, provider } = await _serpWithChain(noDateQuery, scrapingBeeKey, brightDataKey, log, null, preferSpeed, undefined, undefined, emptyAuthoritative, negativeCacheTtlMs, 0, chainOpts));
        provider = provider ? provider + '-undated' : null;
        if (results) results = results.filter(r => !isEarlierStagingUrl({ urlYear: urlYearOf(r.url || r.link), openingYear: showInfo.year, closingDate: showInfo.closingDate }));
        if (results === null) {
          log('    ✗ All SERP providers unavailable');
          return '__SERP_UNAVAILABLE__';
        }
      }
    }

    if (!results || !results.length) {
      log('    ✗ No search results found');
      return null;
    }
  }

  log(`    Using ${provider} (${results.length} results)`);

  // Filter and match results
  const targetDomain = domain || oldDomain;

  for (const result of results.slice(0, urlFindMode ? 10 : 5)) {
    const url = result.url || result.link;
    if (!url) continue;

    const urlLower = url.toLowerCase();
    try { if (new URL(url).pathname === '/') continue; } catch (e) {}

    // Canonical blocked-host/path guard (social, ticket, aggregator, reference).
    // This loop used to have NO host guard at all, and for an outlet with no
    // registry `domain` (14 of the 103 West End SERP outlets, e.g. the ghost
    // `telegraph-uk` entry) targetDomain is '' — so the domain check below never
    // fires and ANY host is accepted under that outlet's id. That is how
    // tao-of-glass-west-end-2026 ended up with a facebook.com/thestage post
    // stored as a "Telegraph Uk" review (task #720). Shared with the rest of the
    // pipeline via lib/domain-filters so the block-list stays single-source.
    //
    // The eligibility gate above (isOutletEligibleForSerpDiscovery) already
    // returns before this loop runs for any outlet with no registry domain, so
    // targetDomain below is never '' in practice — the explicit `!targetDomain`
    // branch just below is defense-in-depth against a future caller that
    // passes domainOverride:'' or otherwise bypasses that gate (task #766).
    if (isBlockedReviewUrl(url)) {
      log(`    ✗ Blocked non-review host/path: ${url.substring(0, 80)}`);
      continue;
    }

    if (urlLower.includes('/search?') || urlLower.includes('/tag/') || urlLower.includes('/category/')) continue;
    // Time Out London per-show listing (/london/theatre/<show>, no "review" in
    // slug) is not a review; accepting it hid the real /london/news/ review
    // (BRO-4399, The Standard of Living).
    if (isTimeOutLondonListing(url)) {
      log(`    ✗ Time Out London listing page, not a review: ${url.substring(0, 80)}`);
      continue;
    }
    if (urlLower.includes('/attachment/') || urlLower.match(/\.(jpg|jpeg|png|gif|webp)$/)) continue;
    // TheaterMania /shows/ pages are listing pages, not reviews
    if (urlLower.includes('theatermania.com/shows/')) continue;

    // Tryout / TV / film / world-premiere URL prefilter (Schmigadoon 2026 Bug #8).
    // Rejects SERP results whose URL slug names a non-Broadway production of the
    // same title — Kennedy Center / Apple TV / pre-Broadway / Old Globe / etc.
    // Category gate: only apply to broadway/west-end/off-broadway shows; for
    // historical/touring lookups we may legitimately want those results.
    const isBroadwayLike = ['broadway', 'west-end', 'off-broadway', 'off-west-end'].includes(showInfo.category);
    if (isBroadwayLike) {
      const tryoutCheck = hasTryoutUrlMarker(url);
      if (tryoutCheck.rejected) {
        _recordTryoutRejection(review.showId, tryoutCheck.marker, url);
        log(`    [SKIP] Tryout/non-Broadway URL marker "${tryoutCheck.marker}": ${url.substring(0, 100)}`);
        continue;
      }
    }

    // Skip URLs whose embedded year is outside the production window.
    // A declared prior run readmits EXACTLY the years that run spans — not a
    // shifted floor. Passing the prior year in as `openingYear` would compound
    // isUrlYearOutsideWindow's own -3y grace, so a 2026 return with a 2022
    // prior run would start accepting 2019 same-title revival URLs that
    // NOTHING downstream rejects. [GUARD:PRIOR-RUN-DISCOVERY]
    const openYear = showInfo.year ? parseInt(showInfo.year) : null;
    const closeYear = showInfo.closingDate ? new Date(showInfo.closingDate).getFullYear() : null;
    if (openYear && isUrlYearOutsideWindow(url, openYear, closeYear, showInfo)
        && !isUrlYearInPriorRun(url, showInfo.priorRuns)
        && !isUrlYearInTourLeg(url, showInfo.tourLegs)) {
      log(`    [SKIP] URL year outside production window: ${url}`);
      continue;
    }

    // Skip if same as the current URL
    if (url === review.url) continue;

    let urlDomain = '';
    try {
      urlDomain = new URL(url).hostname.replace(/^www\./, '');
    } catch (e) { continue; }

    if (!targetDomain) continue; // vacuous guard — never trust a host with nothing to check it against
    if (!domainMatchesExpected(targetDomain.replace(/^www\./, ''), urlDomain)) continue;

    // Path-split edition guard (BRO-4153): the bare-domain check above cannot
    // tell timeout.com/london from timeout.com/newyork apart — both satisfy
    // "domain matches timeout.com" for EITHER outletId, which is exactly how
    // a timeout-london rediscovery run once accepted a Time Out NEW YORK URL
    // as its "corrected" review (school-girls-or-the-african-mean-girls-play-2026).
    // Reject a candidate whose path resolves to a DIFFERENT declared edition
    // than the outlet this discovery run is trying to fill.
    const pathResolved = resolveOutletFromUrlIfPathInformed(url);
    if (pathResolved && pathResolved.outletId !== outletId) {
      log(`    ✗ Path-split edition mismatch (expected "${outletId}", URL resolves to "${pathResolved.outletId}"): ${url.substring(0, 80)}`);
      continue;
    }
    // BRO-8393: a city edition with NO registered outlet (timeout.com/chicago)
    // resolves to null above, so it also needs the explicit edition check.
    const editionMismatch = timeoutEditionMismatch(outletId, url);
    if (editionMismatch) {
      log(`    ✗ ${editionMismatch.reason}`);
      continue;
    }

    const title = (result.title || '').toLowerCase();

    // Token-based match against the CANONICAL title (not a showId-derived
    // slug — a showId like "dad-dont-read-this-off-broadway-2026" bakes in
    // the category suffix, which no real review URL or headline ever
    // contains, so that comparison could never fire). Reuses the same
    // urlLooksLikeReview() helper the cross-show slug guard below already
    // calls on `url` — it already folds in the comma-subtitle short-title
    // fallback (shortTitleCandidate, the Beaches incident) via
    // urlTitleWordsPass, and is the established pattern for treating a
    // prose title as if it were a URL (see urlOrTitleLooksLikeReview).
    // [BRO-1351]
    const titleHasShow = urlLooksLikeReview(title, showInfo.title)
      || altTitles.some((t) => urlLooksLikeReview(title, t));
    const urlHasShow = urlLooksLikeReview(urlLower, showInfo.title)
      || altTitles.some((t) => urlLooksLikeReview(urlLower, t));
    const reviewTerms = ['review', 'theater', 'theatre', 'stage', 'musical', 'broadway', 'west end',
      'culture', 'arts', 'entertainment', 'article'];
    const titleHasReview = reviewTerms.some(t => title.includes(t));
    // BRO-10112: Off-Off-Online never writes a review word in the headline or URL;
    // the census knows its dated article URLs are reviews.
    const urlHasReview = reviewTerms.some(t => urlLower.includes(t))
      || require('./outlet-census-sources').isCensusReviewUrl(outletId, url);

    // Reject non-review content: interviews, box office reports, ticket/cast announcements, photos
    // (names that merely contain such a word, like London Box Office, do not count: BRO-9879)
    const isNonReview = !!nonReviewTerm({ title, url: urlLower, showTitle: showInfo.title });
    if (isNonReview) {
      log(`    ✗ Skipping non-review: ${url.substring(0, 80)}...`);
      continue;
    }

    if (!titleHasShow && !urlHasShow) continue;
    const isTimeoutListing = urlDomain.includes('timeout.com') && urlLower.includes('/theater/');
    const snippetHasReview = urlFindMode && snippetSignalsReview(result.snippet, criticName);
    if (!titleHasReview && !urlHasReview && !isTimeoutListing && !snippetHasReview) continue;

    // Generic-title disambiguation gate (Sting 2026 incident). For a single-word /
    // ambiguous title, a bare-title substring match isn't enough proof — the result
    // must also carry a disambiguator (venue / cast / creative surname / opening year)
    // in its title, URL, or snippet. Without one, it's likely wrong-show contamination
    // (Sting-the-musician's "The Last Ship", "The Sting" Harry Connick, etc.). Scoped
    // to generic titles only, so normal-title discovery is byte-identical.
    if (isGenericShowTitle(showInfo.title) && canDisambiguateGenericTitle(showInfo)) {
      const hay = `${title} ${urlLower} ${(result.snippet || '').toLowerCase()}`;
      if (!hasDisambiguator(hay, showInfo)) {
        log(`    ✗ Generic title "${showInfo.title}" without disambiguator (venue/cast/creative): ${url.substring(0, 80)}`);
        continue;
      }
    }

    // Cross-show URL slug guard: verify URL path contains show title words.
    // Catches SERP results where Google returns the right domain but wrong show
    // (e.g., Monte Cristo review when searching for Becky Shaw).
    //
    // Slugless-domain exemption (FT /content/{uuid}): these URLs carry no title
    // words in the path, so the strict urlLooksLikeReview() slug check rejects every
    // legitimate FT review. For slugless domains ONLY, disambiguate via the SERP
    // result TITLE instead (titleHasShow, computed above — a substring match that is
    // robust to "Show, Venue — review" headlines where word-boundary matching breaks
    // on the comma). The remaining guards that keep wrong FT /content/ articles out:
    //   - the domain-restricted, date-bounded SERP query (site:ft.com "title" review ${year})
    //   - the nonReviewTerm TITLE filter above (now includes obituaries/tributes),
    //     which is the content-type defense the URL-path /obituar reject can't give a
    //     slugless URL
    //   - the titleHasReview requirement above
    //   - validateSerpCandidate below (cross-market / wrong-production markers)
    // Scoped to slugless URLs so non-FT discovery behavior is byte-identical.
    const isSlugless = isSluglessReviewUrl(url);
    if (showInfo.title && !isSlugless && !urlLooksLikeReview(url, showInfo.title)) {
      log(`    ✗ URL slug doesn't match "${showInfo.title}": ${url.substring(0, 80)}`);
      continue;
    }
    if (isSlugless && !titleHasShow) {
      log(`    ✗ Slugless URL, show title not in result title for "${showInfo.title}": ${url.substring(0, 80)}`);
      continue;
    }

    // Search providers can ignore the date window for historical productions.
    const siblingRun = require('./serp-sibling-run').siblingRunForCandidate(showInfo, _showsJsonCache?.shows, result.date);
    if (siblingRun) {
      log(`    ✗ SERP date clusters with sibling ${siblingRun}: ${url.substring(0, 80)}`);
      continue;
    }

    // Pre-fetch wrong-production validator: inspect title + snippet for
    // sibling-venue / cross-market markers. Rejects same-titled results
    // from prior productions (Hamlet 1995 Belasco, RSC tour, etc.) and
    // cross-market hits (UK production for an OB target). High-precision —
    // only reject on POSITIVE evidence of a different production.
    const candValidation = validateSerpCandidate({
      show: { id: review.showId, ...showInfo },
      candidate: { url, title: result.title, snippet: result.snippet },
    });
    if (!candValidation.ok) {
      log(`    ✗ ${candValidation.reason}: ${candValidation.detail} — ${url.substring(0, 80)}`);
      continue;
    }

    // BRO-10189: on a national tour the title alone also finds the film, the Broadway run and news items.
    if (showInfo.isNationalTour) {
      const problem = require('./regional-serp-discovery').tourSerpHitProblem({ market: 'tour', title: showInfo.title }, { url, title: result.title, snippet: result.snippet });
      if (problem) {
        log(`    ✗ Not a review of this tour (${problem}): ${url.substring(0, 80)}`);
        continue;
      }
    }

    // BRO-4409: non-review shapes / different work sharing a title token.
    // BRO-4546: previousUrl refuses swapping a review-slugged URL for a
    // non-review article from the same outlet (box-office/news/profile).
    // Known-bad urls (wrong-article flags) are not a baseline.
    const acceptance = evaluateSerpAcceptance({ url, title: result.title, snippet: result.snippet, showTitle: showInfo.title, previousUrl: downgradeBaselineUrl(review) });
    if (!acceptance.ok) {
      log(`    ✗ SERP acceptance (${acceptance.reason}): ${url.substring(0, 80)}`);
      continue;
    }
    // A URL a previous run adopted and a human/audit reverted must not come back.
    if (rejectedUrls.includes(url)) {
      log(`    ✗ Previously rejected adoption (serpRejectedUrls): ${url.substring(0, 80)}`);
      continue;
    }

    log(`    ✓ Found via ${provider}${queryVariant ? ` (query variant: ${queryVariant})` : ''}${result.tokenResolved ? ' (opaque Google link resolved)' : ''}: ${url}`);
    return returnMetadata ? { url, serpTitle: result.title || '' } : url;
  }

  log('    ✗ No matching URL found in search results');
  return null;
}

/**
 * Earliest usable openingDate across a show's declared priorRuns, as a Date,
 * or null when the show declares none (the normal case).
 *
 * priorRuns declares that an EARLIER run of this same production is in scope
 * (venue transfer, return engagement, Olivier-winning original run). The
 * rebuild-side guards already honour it via isWithinPriorRun(); discovery did
 * not, so the earlier run's press was unreachable — the SERP date window and
 * the year token both pinned every query to the CURRENT engagement.
 * Confirmed live 2026-08-02 on brainiac-live-west-end-2026: every per-outlet
 * query read `"Brainiac Live" West End review 2026`, so the 2024 Marylebone
 * corpus behind its 2025 Olivier win could never surface. [GUARD:PRIOR-RUN-DISCOVERY]
 *
 * @param {{priorRuns?: Array<{openingDate?: string}>}} show
 * @returns {Date|null}
 */
function earliestPriorRunStart(show) {
  if (!show || !Array.isArray(show.priorRuns) || show.priorRuns.length === 0) return null;
  let earliest = null;
  for (const run of show.priorRuns) {
    // BRO-5724: inheritReviews:false declares a SEPARATE earlier production;
    // its press is out of scope, so it must not widen discovery (BRO-7312:
    // Harry Potter one-part 2026's window reached back to the 2016 run).
    if (!run || !run.openingDate || run.inheritReviews === false) continue;
    const d = new Date(run.openingDate);
    if (isNaN(d.getTime())) continue;
    if (!earliest || d.getTime() < earliest.getTime()) earliest = d;
  }
  return earliest;
}

/**
 * Same as earliestPriorRunStart, but for a declared tourLegs window (venue
 * stops of the CURRENT touring production) instead of priorRuns (a distinct
 * earlier production). Widens discovery the same way: a tour leg predating
 * the show's primary opening date must still be reachable by SERP queries.
 *
 * @param {{tourLegs?: Array<{startDate?: string}>}} show
 * @returns {Date|null}
 */
function earliestTourLegStart(show) {
  if (!show || !Array.isArray(show.tourLegs) || show.tourLegs.length === 0) return null;
  let earliest = null;
  for (const leg of show.tourLegs) {
    if (!leg || !leg.startDate) continue;
    const d = new Date(leg.startDate);
    if (isNaN(d.getTime())) continue;
    if (!earliest || d.getTime() < earliest.getTime()) earliest = d;
  }
  return earliest;
}

// Year as a standalone path token, delimited by "/" OR "-": WordPress dates
// give /2015/07/29/, but slug-style permalinks give -2015- or /2015-the-car-
// man-review/. The slash-only form left 481 dash-form URLs on disk invisible
// to readmission — including one on a show that DOES declare the run
// (ship-check 2026-08-02, #872). Anchored on both sides so an article ID
// like /a12019x/ can't be read as a year. This is urlYearOf's fallback;
// callers use that function so season and date precedence rules stay shared.
const URL_YEAR_PATTERN = /[/-]((?:19|20)\d{2})(?:[/-]|$)/;

// BroadwayWorld article slugs end in a compact publish date with no year
// token: /los-angeles/article/Review-THE-HOPE-THEORY-at-Geffen-Playhouse-20240507.
// URL_YEAR_PATTERN cannot see it, so a 2024 regional review read as current on
// a 2026 show (BRO-4583). Valid month and day only, so a long numeric id is
// not misread as a date.
const BWW_COMPACT_DATE_PATTERN = /-((?:19|20)\d{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\/?$/;

/**
 * A URL-year rejection signal, never publication metadata. Prefer /YYYY/
 * path segments and BWW's dated suffix over ambiguous slug tokens. Season
 * ranges and artsdesk's headline years are not publication years.
 * @param {string} url
 * @returns {number|null}
 */
function urlYearOf(url) {
  if (!url) return null;
  const withoutSeasons = String(url).replace(/\b((?:19|20)\d{2})-((?:19|20)\d{2})\b/g,
    (range, from, to) => Number(to) === Number(from) + 1 ? '' : range);
  let host = '';
  let pathname = withoutSeasons;
  try { const u = new URL(withoutSeasons); host = u.hostname.toLowerCase(); pathname = u.pathname; } catch { /* retain legacy token matching for nonstandard URLs */ }
  const m = pathname.match(/\/((?:19|20)\d{2})(?=\/|$)/);
  if (m) return parseInt(m[1], 10);
  if (/(^|\.)broadwayworld\.com$/.test(host)) {
    // -20010101 is BWW's undated placeholder. Do not fall through to a
    // subject year such as NETWORK's 1976 when that placeholder is present.
    if (/-20010101\/?$/.test(pathname)) return null;
    const c = pathname.match(BWW_COMPACT_DATE_PATTERN);
    if (c) return parseInt(c[1], 10);
  }
  // Artsdesk has undated headline slugs: 1959 and 1960 describe the subject,
  // including mid-slug references such as "barts-1960-masterpiece".
  if (/(^|\.)theartsdesk\.com$/.test(host)) return null;
  // BRO-4548: CurtainUp's only year is a two-digit filename suffix.
  if (/(^|\.)curtainup\.com$/.test(host)) return require('./content-filters').curtainupSuffixYear(withoutSeasons);
  // BRO-5545: NYTG's old /reviews/<slug>NN.htm pages carry the same suffix.
  if (/(^|\.)newyorktheatreguide\.com$/.test(host)) {
    const y = require('./content-filters').nytgSuffixYear(withoutSeasons);
    if (y) return y;
  }
  const token = withoutSeasons.match(URL_YEAR_PATTERN);
  return token ? parseInt(token[1], 10) : null;
}

/**
 * Does a URL's embedded /YYYY/ fall inside a year a declared prior run spans?
 *
 * Exact — not a shifted floor. Used as a narrow readmission on top of
 * isUrlYearOutsideWindow so a declared prior run buys back its OWN years and
 * nothing more. (Handing the prior year to isUrlYearOutsideWindow as
 * `openingYear` instead would stack its -3y grace on top: a 2022 prior run
 * would silently start accepting 2019 URLs.)
 *
 * @param {string} url
 * @param {Array<{openingDate?: string, closingDate?: string}>} priorRuns
 * @returns {boolean}
 */
function isUrlYearInPriorRun(url, priorRuns) {
  if (!url || !Array.isArray(priorRuns) || priorRuns.length === 0) return false;
  const urlYear = urlYearOf(url);
  if (urlYear === null) return false;
  for (const run of priorRuns) {
    if (!run || !run.openingDate || run.inheritReviews === false) continue; // BRO-5724 opt-out: not in scope
    const open = new Date(run.openingDate);
    if (isNaN(open.getTime())) continue;
    const close = run.closingDate ? new Date(run.closingDate) : null;
    const from = open.getUTCFullYear();
    const to = (close && !isNaN(close.getTime())) ? close.getUTCFullYear() : from;
    if (urlYear >= from && urlYear <= to) return true;
  }
  return false;
}

/**
 * Same as isUrlYearInPriorRun, but for a declared tourLegs window instead of
 * priorRuns. A tour leg readmits exactly the years IT spans.
 *
 * @param {string} url
 * @param {Array<{startDate?: string, endDate?: string}>} tourLegs
 * @returns {boolean}
 */
function isUrlYearInTourLeg(url, tourLegs) {
  if (!url || !Array.isArray(tourLegs) || tourLegs.length === 0) return false;
  const urlYear = urlYearOf(url);
  if (urlYear === null) return false;
  for (const leg of tourLegs) {
    if (!leg || !leg.startDate) continue;
    const start = new Date(leg.startDate);
    if (isNaN(start.getTime())) continue;
    const end = leg.endDate ? new Date(leg.endDate) : null;
    const from = start.getUTCFullYear();
    const to = (end && !isNaN(end.getTime())) ? end.getUTCFullYear() : from;
    if (urlYear >= from && urlYear <= to) return true;
  }
  return false;
}

/**
 * Calculate a date window for SERP queries to avoid cross-production contamination.
 * Returns { dateMin: Date, dateMax: Date } or null if no dates available.
 *
 * A show that declares priorRuns widens dateMin back to its earliest declared
 * prior-run opening (minus the same 7-day pre-press margin) so the earlier
 * run's reviews are inside the SERP window.
 *
 * This is a real widening of what discovery can surface, and downstream
 * acceptance is NOT a full backstop: isWithinPriorRun() is date-only (it never
 * consults venue), so a same-market, same-title OTHER production reviewed
 * inside the declared interval would pass. That is the trust boundary
 * priorRuns already carries corpus-wide — it is an operator declaration, hand-
 * written per show with a sourced note, not an inferred field. Declare it only
 * with verified dates.
 */
function calculateDateWindow(show) {
  const opening = show.openingDate ? new Date(show.openingDate) : null;
  const closing = show.closingDate ? new Date(show.closingDate) : null;
  const previews = show.previewsStartDate ? new Date(show.previewsStartDate) : null;

  if (!opening && !previews) return null;

  const now = new Date();
  const DAY = 86400000;

  // Start: previewsStart - 7 days, or openingDate - 30 days
  let dateMin = previews
    ? new Date(previews.getTime() - 7 * DAY)
    : new Date(opening.getTime() - 30 * DAY);

  // Widen back to the earliest declared prior run, when one exists.
  const priorStart = earliestPriorRunStart(show);
  if (priorStart) {
    const priorMin = new Date(priorStart.getTime() - 7 * DAY);
    if (priorMin.getTime() < dateMin.getTime()) dateMin = priorMin;
  }

  // Same widening for the earliest declared tourLeg (current-production
  // continuity at an earlier venue stop, not a distinct earlier production).
  const tourLegStart = earliestTourLegStart(show);
  if (tourLegStart) {
    const tourLegMin = new Date(tourLegStart.getTime() - 7 * DAY);
    if (tourLegMin.getTime() < dateMin.getTime()) dateMin = tourLegMin;
  }

  // End: earliest of (closingDate + 30, today + 30, openingDate + 180)
  const candidates = [new Date(now.getTime() + 30 * DAY)];
  if (closing) candidates.push(new Date(closing.getTime() + 30 * DAY));
  if (opening) candidates.push(new Date(opening.getTime() + 180 * DAY));
  const dateMax = new Date(Math.min(...candidates.map(d => d.getTime())));

  return { dateMin, dateMax };
}

/**
 * Format a Date as MM/DD/YYYY for Google's tbs parameter.
 */
function formatDateForGoogle(d) {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

/**
 * Build the Google tbs date-range parameter string.
 * @param {{ dateMin: Date, dateMax: Date }} dateRange
 * @returns {string} e.g. "cdr:1,cd_min:1/1/2024,cd_max:6/1/2024"
 */
function buildDateTbs(dateRange) {
  return `cdr:1,cd_min:${formatDateForGoogle(dateRange.dateMin)},cd_max:${formatDateForGoogle(dateRange.dateMax)}`;
}

/**
 * Check if a URL's domain matches the expected domain for an outlet.
 * Returns true if the URL is valid for the outlet (or if no domain is registered).
 * Used by aggregator scrapers that create review files directly (bypassing gather-reviews.js).
 *
 * For domainless registry outlets (domain: null — the same ~360-outlet set that made
 * isOutletEligibleForSerpDiscovery's read-side guard vacuous, task #766), there is no
 * host to check against, so this still passes the URL through — but callers MUST treat
 * `unvalidated: true` as a visibility signal (log/flag), not silently swallow it, or a
 * wrong-host URL for a domainless outlet goes through with zero validation and zero trace.
 *
 * @param {string} url - The review URL
 * @param {string} outletId - Normalized outlet ID
 * @returns {{ valid: boolean, reason?: string, unvalidated?: boolean }}
 */
function validateUrlDomain(url, outletId) {
  if (!url || !outletId) return { valid: true };
  // Lowercase lookup, matching isOutletEligibleForSerpDiscovery (line ~81) — a
  // mixed-case outletId (e.g. "Telegraph") would otherwise miss its registered
  // domain and get wrongly stamped unvalidated:true, poisoning the exact
  // backfill signal this guard exists to produce.
  const expectedDomain = OUTLET_DOMAINS[String(outletId).toLowerCase()];
  if (!expectedDomain) {
    return { valid: true, unvalidated: true, reason: `no registered domain for outlet "${outletId}" — URL host not checked` };
  }
  // AP wire copy lives on partner newspapers' hosts (BRO-5289: online.wsj.com/article/AP<32 hex>.html);
  // the AP id in the path, not the host, says it is the Associated Press's review.
  if (String(outletId).toLowerCase() === 'ap') {
    try { if (require('./ap-wire-detect').AP_WIRE_URL.test(new URL(url).pathname)) return { valid: true }; } catch { /* fall through to the host check */ }
  }
  try {
    const urlDomain = new URL(url).hostname.replace(/^www\./, '');
    // The Observer's UK reviews are hosted by the Guardian. Use the same
    // directional publishing-group exception as the outlet mismatch audit.
    const resolved = require('./review-normalization').resolveOutletFromUrl(url);
    if (require('./aggregator-domains').isSharedDomainOutlet(resolved?.outletId, String(outletId).toLowerCase())) return { valid: true };
    if (!domainMatchesExpected(expectedDomain.replace(/^www\./, ''), urlDomain)) {
      return { valid: false, reason: `URL domain ${urlDomain} doesn't match outlet ${outletId} (expected ${expectedDomain})` };
    }
    // Path-split edition guard (BRO-4153): the bare-domain check above cannot
    // tell timeout.com/london from timeout.com/newyork apart — both satisfy
    // "domain matches timeout.com" for EITHER outlet. Reject a URL whose path
    // resolves to a DIFFERENT declared edition than outletId itself.
    const pathResolved = resolveOutletFromUrlIfPathInformed(url);
    if (pathResolved && pathResolved.outletId !== String(outletId).toLowerCase()) {
      return { valid: false, reason: `URL ${url} is a path-split edition of "${pathResolved.outletId}", not "${outletId}"` };
    }
    // BRO-8393: unregistered city editions (timeout.com/chicago) resolve to
    // null above and used to validate as Time Out New York.
    const editionMismatch = timeoutEditionMismatch(outletId, url);
    if (editionMismatch) return { valid: false, reason: editionMismatch.reason };
    return { valid: true };
  } catch {
    return { valid: true }; // Invalid URL — let downstream handle
  }
}

/**
 * BRO-7162 F14: is any SERP provider configured? serpQuery's chain starts with ScrapingDog, but the old gate
 * looked only at ScrapingBee/Bright Data, so a ScrapingDog-only environment was refused before the chain ran.
 * Callers use this instead of testing SCRAPINGBEE_API_KEY / BRIGHTDATA_TOKEN themselves.
 */
function hasSerpProvider(opts = {}) {
  // An explicit '' means "no SB key" (sbSwitchKey would fall back to the env key and leak it into tests).
  const sb = isScrapingBeeOff() ? '' : ((opts.scrapingBeeKey ?? process.env.SCRAPINGBEE_API_KEY) || '');
  const bd = opts.brightDataKey ?? process.env.BRIGHTDATA_TOKEN;
  const sdKey = opts.scrapingdogKey ?? process.env.SCRAPINGDOG_API_KEY;
  const sdOn = opts.useScrapingdog ?? (process.env.SCRAPER_USE_SCRAPINGDOG !== '0');
  return !!(sb || bd || (sdKey && sdOn));
}

/**
 * General-purpose Google SERP query.
 * Provider chain: Bright Data (cheap) → ScrapingBee (25 credits/query fallback).
 * With preferSpeed=true: ScrapingBee first → Bright Data fallback.
 *
 * @param {string} query - Google search query
 * @param {Object} [options] - Optional settings
 * @param {string} [options.scrapingBeeKey] - ScrapingBee API key (env: SCRAPINGBEE_API_KEY)
 * @param {string} [options.brightDataKey] - Bright Data token (env: BRIGHTDATA_TOKEN)
 * @param {Function} [options.log] - Logging function (default: console.log)
 * @param {number} [options.nbResults] - Max results to return (default: 10)
 * @param {{ dateMin: Date, dateMax: Date }} [options.dateRange] - Optional date range filter
 * @param {boolean} [options.preferSpeed] - If true, ScrapingBee first (for time-sensitive flows)
 * @param {boolean} [options.emptyAuthoritative] - Default true. Set false when "no results yet" may mean "not published yet" (see shouldAcceptEmptyScrapingdogSerp).
 * @param {number|null} [options.negativeCacheTtlMs] - Opt-in short negative-result cache for emptyAuthoritative:false callers (T11 — see scripts/lib/serp-negative-cache-policy.js). Default null (no negative caching, existing behavior).
 * @param {boolean} [options.secondOpinion] - Default true. Set false (with emptyAuthoritative:false) to accept a clean Scrapingdog empty for this call without re-asking ScrapingBee/Bright Data; the empty is still never written to the 24h cache. Policy: scripts/lib/serp-second-opinion-policy.js (BRO-7531).
 * @param {Array} [options.hiddenRows] - BRO-8829: caller's array, filled with {title, snippet, displayed_link} for each result whose link the provider hid.
 * @param {number} [options.emptyReasks=1] - BRO-10189: re-asks of an empty answer to a dated query (max 3).
 * @param {object} [options.outcome] - BRO-10189: caller's object; unprovenEmpty is set when an empty answer could not be re-asked.
 * @returns {Array<{url: string, title: string}>|null} organic results, or null if all providers unavailable
 */
async function serpQuery(query, options = {}) {
  const sbKey = sbSwitchKey(process.env, options.scrapingBeeKey);
  const bdKey = options.brightDataKey || process.env.BRIGHTDATA_TOKEN || '';
  const log = options.log || console.log;
  const dateRange = options.dateRange || null;
  const preferSpeed = options.preferSpeed || false;
  const nbResults = options.nbResults || 10;
  // Explicit geo override for callers whose queries don't contain "West End"
  // but target UK-only sites (e.g. slug discovery for SeatPlan/LBO/LTD).
  const geo = options.geo;
  // Per-caller provider skips (e.g. ['scrapingbee'] on bulk backfills);
  // SERP_NO_SB=1 env adds 'scrapingbee' globally inside the chain.
  const skipProviders = options.skipProviders;
  // Default true. Set false for flows where "no results yet" may mean "not
  // published yet" rather than a genuine zero (see shouldAcceptEmptyScrapingdogSerp).
  const emptyAuthoritative = options.emptyAuthoritative !== false;
  const negativeCacheTtlMs = options.negativeCacheTtlMs || null;
  // 0-indexed Google result page (0 = results 1-10, 1 = 11-20, …). Default 0
  // preserves every existing caller's behavior; the SERP census uses it to
  // read past page 1, where niche outlets actually rank (task #872).
  const page = Number.isInteger(options.page) && options.page > 0 ? options.page : 0;

  if (!hasSerpProvider({ scrapingBeeKey: sbKey, brightDataKey: bdKey })) {
    log('    ⚠ No SERP API keys available (SCRAPINGBEE_API_KEY / BRIGHTDATA_TOKEN / SCRAPINGDOG_API_KEY)');
    return null;
  }

  const { results } = await _serpWithChain(query, sbKey, bdKey, log, dateRange, preferSpeed, geo, skipProviders, emptyAuthoritative, negativeCacheTtlMs, page, { secondOpinion: options.secondOpinion !== false, resolveOpaque: options.resolveOpaque === true, hiddenSites: Array.isArray(options.hiddenSites) ? options.hiddenSites : null, hiddenRows: Array.isArray(options.hiddenRows) ? options.hiddenRows : null, emptyReasks: options.emptyReasks || 1, outcome: options.outcome || null });
  if (!results) return null;

  return results.slice(0, nbResults);
}

/**
 * ScrapingBee store/google search_type=news|images call, shared by
 * serpNewsQuery()/serpImagesQuery() below. ScrapingBee is the only provider
 * in the chain that supports these search types (BD/SD SERP products here
 * are organic-only) — same retry/exhaustion shape as _serpViaScrapingBee's
 * organic path, minus the fallback tiers there's nothing to fall back to.
 * Returns the RAW parsed response body (not normalized) — callers each
 * expect a different shape (news: organic_results/news_results with
 * url/title/snippet; images: images/image_results with base64 `.image`
 * inline thumbnails) that predates this shared chokepoint and downstream
 * code already depends on.
 */
async function _serpTypedViaScrapingBee(query, apiKey, searchType, nbResults, log) {
  if (isScrapingBeeOff()) return { ok: false, exhausted: true, failed: true, data: null }; // BRO-9399
  const axios = require('axios');
  const RETRYABLE_STATUSES = new Set([500, 502, 503]);
  const MAX_ATTEMPTS = 2;
  const RETRY_DELAY_MS = 3000;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const params = { api_key: apiKey, search: query, search_type: searchType };
      if (nbResults) params.nb_results = nbResults;
      const response = await axios.get('https://app.scrapingbee.com/api/v1/store/google', {
        params,
        timeout: 30000,
      });
      recordSbCall({ qh: serpQueryHash(query, undefined, 0, false, searchType), host: `serp.scrapingbee.${searchType}`, fn: 'serp', success: true, status: 200, credits: SB_SERP_CREDITS_PER_CALL });
      return { ok: true, exhausted: false, data: response.data };
    } catch (error) {
      const status = error.response?.status;
      recordSbCall({ qh: serpQueryHash(query, undefined, 0, false, searchType), host: `serp.scrapingbee.${searchType}`, fn: 'serp', success: false, status: status || (error.message || 'error').slice(0, 80), credits: 0 });
      if (status === 401 || status === 403 || status === 429) {
        log(`    ⚠ ScrapingBee ${searchType} SERP exhausted (${status})`);
        return { ok: false, exhausted: true, failed: true, data: null };
      }
      if (RETRYABLE_STATUSES.has(status) && attempt < MAX_ATTEMPTS) {
        log(`    ↻ ScrapingBee ${searchType} SERP ${status}, retrying in ${RETRY_DELAY_MS / 1000}s (attempt ${attempt}/${MAX_ATTEMPTS})`);
        await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      // Non-auth failure (timeout, DNS/reset, non-retryable 4xx, exhausted
      // 5xx retries) — NOT the same as "call succeeded, zero results".
      // ship-check (Codex) caught this collapsing into a silent empty
      // response in the first pass: fetch-show-images-auto.js's BD fallback
      // and discover-opening-night-reviews.js's error logging both keyed off
      // `ok`/`exhausted` alone and never fired. Callers below check `failed`.
      log(`    ✗ ScrapingBee ${searchType} SERP error: ${error.message}`);
      return { ok: false, exhausted: false, failed: true, data: null };
    }
  }
  return { ok: false, exhausted: false, failed: true, data: null };
}

/**
 * Google News SERP via ScrapingBee (ledger-instrumented — task #1005, sibling
 * of #998). Was previously hand-rolled per-caller with a raw store/google
 * fetch that never called recordSbCall(), leaving news-search spend invisible
 * to data/audit/scraper-spend-ledger.jsonl regardless of which script called it.
 * @param {string} query
 * @param {Object} [options]
 * @param {string} [options.scrapingBeeKey] - default: env SCRAPINGBEE_API_KEY
 * @param {number} [options.nbResults] - default 10
 * @param {Function} [options.log] - default console.log
 * @returns {{exhausted: boolean, failed: boolean, results: Array<{url: string, title: string, description: string}>}|null}
 *   null when no ScrapingBee key is configured at all. `failed:true` means the
 *   call itself broke (network/HTTP error, incl. exhaustion) — distinct from
 *   a genuine zero-result search (`failed:false, results:[]`). Callers that
 *   used to `throw`/fall back on ANY error must check `failed`, not just
 *   `exhausted` — see _serpTypedViaScrapingBee's doc comment.
 */
async function serpNewsQuery(query, options = {}) {
  const sbKey = sbSwitchKey(process.env, options.scrapingBeeKey);
  const log = options.log || console.log;
  const nbResults = options.nbResults || 10;
  if (!sbKey) {
    log('    ⚠ No ScrapingBee API key available for news SERP');
    return null;
  }
  const res = await _serpTypedViaScrapingBee(query, sbKey, 'news', nbResults, log);
  if (!res.ok) return { exhausted: res.exhausted, failed: true, results: [] };
  const data = res.data || {};
  const results = (data.organic_results || data.news_results || data.results || []).map(r => ({
    url: r.url || r.link,
    title: r.title || '',
    description: r.description || r.snippet || '',
  })).filter(r => r.url);
  return { exhausted: false, failed: false, results };
}

const SD_SERP_IMAGES_CREDITS_PER_CALL = creditsFor('sd', 'serp-images');
let _sdImagesFailures = 0;
let _sdImagesBreakerOpenedAt = null;

/**
 * Pure: Scrapingdog google_images response → the candidate shape image
 * callers already read. Each result carries a direct full-size image URL
 * (`imageUrl`, from `original`) plus `_directUrl: true`, so callers download it
 * the way they download Bright Data hits; `image` keeps the inline thumbnail
 * only when it is a data: URI. `url` is the page the image sits on.
 */
function normalizeScrapingdogImageResults(data) {
  const raw = (data && (data.images_results || data.image_results)) || [];
  return raw.map((r) => {
    const page = r.link || r.url || '';
    let domain = '';
    try { domain = page ? new URL(page).hostname : ''; } catch { /* keep source */ }
    const thumb = typeof r.image === 'string' ? r.image : '';
    const imageUrl = (typeof r.original === 'string' && /^https?:\/\//.test(r.original)) ? r.original
      : (/^https?:\/\//.test(thumb) ? thumb : null);
    return {
      image: thumb.startsWith('data:image/') ? thumb : null,
      imageUrl,
      url: page,
      title: r.title || '',
      domain: domain || r.source || '',
      width: Number(r.original_width) || null,
      height: Number(r.original_height) || null,
      _directUrl: true,
    };
  }).filter((r) => r.imageUrl || r.image);
}

/**
 * Pure: provider order for an images SERP (BRO-3377). Scrapingdog first (10
 * credits against ScrapingBee's 25); ScrapingBee only as the fallback.
 */
function imagesSerpChainOrder({ sdKey, sbKey, skip } = {}) {
  const skips = skip instanceof Set ? skip : new Set(skip || []);
  if (process.env.SERP_NO_SB === '1') skips.add('scrapingbee');
  const order = [];
  if (sdKey && USE_SCRAPINGDOG && !skips.has('scrapingdog')) order.push('scrapingdog');
  if (sbKey && !skips.has('scrapingbee')) order.push('scrapingbee');
  return order;
}

/** Scrapingdog google_images call. null = unavailable/failed (caller falls back). */
async function _serpImagesViaScrapingdog(query, sdKey, nbResults, log, attempt = {}) {
  const verdict = consecutiveFailureBreakerBlocked(_sdImagesFailures, _sdImagesBreakerOpenedAt, Date.now());
  if (verdict.blocked) { _sdImagesBreakerOpenedAt = verdict.openedAt; return null; }
  scraper.checkScrapingdogQuotaOnce();
  if (scraper.sdQuotaExceeded) return null;
  if (!consultScrapingdog().allowed) return null;
  const axios = require('axios');
  attempt.ran = true;
  try {
    const response = await axios.get('https://api.scrapingdog.com/google_images', {
      params: { api_key: sdKey, query, country: 'us' },
      timeout: 30000,
    });
    // A 200 without an images list is an error payload, not "Google found
    // nothing": fall back instead of treating it as a final empty answer.
    const d = response.data;
    if (!d || typeof d !== 'object' || !(Array.isArray(d.images_results) || Array.isArray(d.image_results))) {
      const e = new Error('no images_results in Scrapingdog response');
      e.response = { status: 200, data: d };
      throw e;
    }
    _sdImagesFailures = 0;
    _sdImagesBreakerOpenedAt = null;
    recordSdCall({ qh: serpQueryHash(query, undefined, 0, false, 'images'), host: 'serp.scrapingdog.images', fn: 'serp', success: true, status: 200, credits: SD_SERP_IMAGES_CREDITS_PER_CALL, breaker: _serpBreakerSnapshot(_sdImagesFailures, _sdImagesBreakerOpenedAt, verdict.halfOpen) });
    return normalizeScrapingdogImageResults(response.data).slice(0, nbResults);
  } catch (error) {
    _sdImagesFailures++;
    if (verdict.halfOpen) _sdImagesBreakerOpenedAt = Date.now();
    const status = error.response?.status;
    recordSdCall({ qh: serpQueryHash(query, undefined, 0, false, 'images'), host: 'serp.scrapingdog.images', fn: 'serp', success: false, status: status || (error.message || 'error').slice(0, 80), credits: sdBilledCredits(false, SD_SERP_IMAGES_CREDITS_PER_CALL), breaker: _serpBreakerSnapshot(_sdImagesFailures, _sdImagesBreakerOpenedAt, verdict.halfOpen) });
    log(`    ✗ Scrapingdog images SERP error (${_sdImagesFailures}/${MAX_CONSECUTIVE_FAILURES}): ${error.message} — trying the next images tier`);
    return null;
  }
}

/**
 * Google Images SERP, ledger-instrumented (task #1005). Scrapingdog first,
 * ScrapingBee fallback (BRO-3377). Results come in two shapes callers handle:
 * Scrapingdog `{imageUrl, url, _directUrl:true}` (download imageUrl) and
 * ScrapingBee raw `{image: base64 data URI, url}`. A Scrapingdog success with
 * zero results is final (same rule as organic SERP: re-asking ScrapingBee at
 * 2.5x the price rarely finds what Google itself did not return).
 * @param {string} query
 * @param {Object} [options]
 * @param {string} [options.scrapingBeeKey] - default: env SCRAPINGBEE_API_KEY
 * @param {string} [options.scrapingdogKey] - default: env SCRAPINGDOG_API_KEY
 * @param {number} [options.nbResults] - default 20
 * @param {string[]} [options.skipProviders] - e.g. ['scrapingbee'] once SB is exhausted this run
 * @param {Function} [options.log] - default console.log
 * @returns {{exhausted: boolean, failed: boolean, results: Array, provider?: string}|null}
 *   null when no images SERP key is configured. `exhausted` is ScrapingBee's
 *   credit/auth failure only. `failed:true` means every tier broke.
 */
async function serpImagesQuery(query, options = {}) {
  const sbKey = sbSwitchKey(process.env, options.scrapingBeeKey);
  const sdKey = options.scrapingdogKey || process.env.SCRAPINGDOG_API_KEY || '';
  const log = options.log || console.log;
  const nbResults = options.nbResults || 20;
  const order = imagesSerpChainOrder({ sdKey, sbKey, skip: options.skipProviders });
  if (!sdKey && !sbKey) {
    log('    ⚠ No images SERP key available (SCRAPINGDOG_API_KEY / SCRAPINGBEE_API_KEY)');
    return null;
  }
  let exhausted = false;
  let tried = null;
  for (const provider of order) {
    if (provider === 'scrapingdog') {
      const sdAttempt = {};
      const results = await _serpImagesViaScrapingdog(query, sdKey, nbResults, log, sdAttempt);
      if (results) return { exhausted: false, failed: false, results, provider };
      if (sdAttempt.ran) tried = 'scrapingdog';
      continue;
    }
    const res = await withSpendFallback(tried, () => _serpTypedViaScrapingBee(query, sbKey, 'images', nbResults, log));
    if (!res.ok) { exhausted = res.exhausted; continue; }
    const data = res.data || {};
    return { exhausted: false, failed: false, results: data.images || data.image_results || [], provider };
  }
  return { exhausted, failed: true, results: [] };
}

module.exports = {
  rejectedAdoptions,
  hasSerpProvider,
  _serpWithChainForTests: _serpWithChain,
  _resetSerpRunMemoForTests,
  RUN_MEMO_TTL_MS,
  getSerpQueryCount,
  _resetSerpQueryCountForTests,
  OUTLET_DOMAINS,
  REGISTRY_DOMAIN_ALIASES,
  DOMAIN_REDIRECTS,
  isOutletEligibleForSerpDiscovery,
  buildSiteClause,
  isGenericShowTitle,
  hasDisambiguator,
  canDisambiguateGenericTitle,
  discoverCorrectUrl,
  toArticleUrl,
  serpQuery,
  serpNewsQuery,
  serpImagesQuery,
  normalizeScrapingdogImageResults,
  scrapingdogSerpFailureDetail,
  imagesSerpChainOrder,
  serpChainOrder,
  urlFindVariantQuery,
  URL_FIND_VARIANTS,
  snippetSignalsReview,
  bdSerpAsyncFallbackEnabled,
  shouldAcceptEmptyScrapingdogSerp,
  consecutiveFailureBreakerBlocked,
  getShowInfo,
  calculateDateWindow,
  earliestPriorRunStart,
  isUrlYearInPriorRun,
  earliestTourLegStart,
  isUrlYearInTourLeg,
  URL_YEAR_PATTERN,
  urlYearOf,
  buildDateTbs,
  validateUrlDomain,
  getTryoutRejectionStats,
  resetTryoutRejectionStats,
  // Exported for tests only (S2-T4): lets the cap check at the BD SERP
  // dispatcher be exercised directly, instead of inferring it from a full
  // discoverCorrectUrl() run that would spend real SD/SB/BD calls.
  _serpViaBrightData,
};
