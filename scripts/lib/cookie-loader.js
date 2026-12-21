/**
 * Shared Cookie Loader
 *
 * Single source of truth for loading browser cookies across all scripts.
 * 3-tier fallback: COOKIES_BUNDLE_* env vars → individual env vars → local files.
 *
 * Used by: collect-review-texts.js, check-cookie-health.js,
 *          recover-wsj-subscriber.js, recollect-for-scores.js
 *
 * Diagnostics go to stderr (BRO-4780): stdout from a library loaded inside a
 * `node --test` worker shares the runner's serialized stream and can trip
 * "Unable to deserialize cloned data" (main run 37407347107).
 *
 * audit-secret-scan-always-trace: required by 20 scripts (over the scanner's
 * shared-module threshold), but its only env reads are the computed
 * process.env[`${envVar}_META`] companions, which the secret-gap audit must
 * see so a workflow wiring X_COOKIES without X_COOKIES_META is flagged (BRO-4186).
 */

const fs = require('fs');
const path = require('path');

// Project root (where data/ lives)
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const COOKIE_DIR = path.join(PROJECT_ROOT, 'data', 'cookies');

// ============================================================================
// Domain → env var / file key mapping (single source of truth)
// ============================================================================

const COOKIE_DOMAIN_MAP = {
  'wsj.com': { envVar: 'WSJ_COOKIES', fileKey: 'wsj' },
  'newyorker.com': { envVar: 'NEWYORKER_COOKIES', fileKey: 'newyorker' },
  'nytimes.com': { envVar: 'NYT_COOKIES', fileKey: 'nytimes' },
  'vulture.com': { envVar: 'VULTURE_COOKIES', fileKey: 'vulture' },
  'nymag.com': { envVar: 'VULTURE_COOKIES', fileKey: 'vulture' },
  'washingtonpost.com': { envVar: 'WAPO_COOKIES', fileKey: 'wapo' },
  'ft.com': { envVar: 'FT_COOKIES', fileKey: 'ft' },
  'timeout.com': { envVar: 'TIMEOUT_COOKIES', fileKey: 'timeout' },
  'nypost.com': { envVar: 'NYPOST_COOKIES', fileKey: 'nypost' },
  'nydailynews.com': { envVar: 'NYDAILYNEWS_COOKIES', fileKey: 'nydailynews' },
  'deadline.com': { envVar: 'DEADLINE_COOKIES', fileKey: 'deadline' },
  'observer.com': { envVar: 'OBSERVER_COOKIES', fileKey: 'observer' },
  'hollywoodreporter.com': { envVar: 'THR_COOKIES', fileKey: 'hollywoodreporter' },
  'variety.com': { envVar: 'VARIETY_COOKIES', fileKey: 'variety' },
  'indiewire.com': { envVar: 'INDIEWIRE_COOKIES', fileKey: 'indiewire' },
  'ew.com': { envVar: 'EW_COOKIES', fileKey: 'ew' },
  'theatermania.com': { envVar: 'THEATERMANIA_COOKIES', fileKey: 'theatermania' },
  'huffpost.com': { envVar: 'HUFFPOST_COOKIES', fileKey: 'huffpost' },
  'huffingtonpost.com': { envVar: 'HUFFPOST_COOKIES', fileKey: 'huffpost' },
  'usatoday.com': { envVar: 'USATODAY_COOKIES', fileKey: 'usatoday' },
  'northjersey.com': { envVar: 'NORTHJERSEY_COOKIES', fileKey: 'northjersey' },
  'bloomberg.com': { envVar: 'BLOOMBERG_COOKIES', fileKey: 'bloomberg' },
  'thestage.co.uk': { envVar: 'THESTAGE_COOKIES', fileKey: 'thestage' },
  'talkinbroadway.com': { envVar: 'TALKINBROADWAY_COOKIES', fileKey: 'talkinbroadway' },
  'backstage.com': { envVar: 'BACKSTAGE_COOKIES', fileKey: 'backstage' },
  'amny.com': { envVar: 'AMNY_COOKIES', fileKey: 'amny' },
  'frontmezzjunkies.com': { envVar: 'FRONTMEZZJUNKIES_COOKIES', fileKey: 'frontmezzjunkies' },
  'telegraph.co.uk': { envVar: 'TELEGRAPH_COOKIES', fileKey: 'telegraph' },
  'thetimes.co.uk': { envVar: 'THETIMES_COOKIES', fileKey: 'thetimes' },
  'thetimes.com': { envVar: 'THETIMES_COOKIES', fileKey: 'thetimes' },
  'standard.co.uk': { envVar: 'STANDARD_COOKIES', fileKey: 'standard' },
  'independent.co.uk': { envVar: 'INDEPENDENT_COOKIES', fileKey: 'independent' },
  'chicagotribune.com': { envVar: 'CHICAGOTRIBUNE_COOKIES', fileKey: 'chicagotribune' },
  'thewrap.com': { envVar: 'THEWRAP_COOKIES', fileKey: 'thewrap' },
  'nbcnewyork.com': { envVar: 'NBCNEWYORK_COOKIES', fileKey: 'nbcnewyork' },
  'newsday.com': { envVar: 'NEWSDAY_COOKIES', fileKey: 'newsday' },
  'curtainup.com': { envVar: 'CURTAINUP_COOKIES', fileKey: 'curtainup' },
  'theaterscene.net': { envVar: 'THEATERSCENE_COOKIES', fileKey: 'theaterscene' },
  // BRO-9525: the Mail+ e-edition (Daily Mail print reviews since ~Nov 2026). Only the
  // e-edition hosts: dailymail.co.uk / www.dailymail.com stay cookie-free.
  'newspaper.dailymail.com': { envVar: 'MAILPLUS_COOKIES', fileKey: 'mailplus' },
  'mailplus.co.uk': { envVar: 'MAILPLUS_COOKIES', fileKey: 'mailplus' },
};

// Reverse map: fileKey → envVar (for check-cookie-health which looks up by fileKey)
const FILE_KEY_TO_ENV_VAR = {};
for (const config of Object.values(COOKIE_DOMAIN_MAP)) {
  FILE_KEY_TO_ENV_VAR[config.fileKey] = config.envVar;
}

// ============================================================================
// Bundle loading (Tier 1: COOKIES_BUNDLE_* env vars)
// ============================================================================

let _bundleCache = null;
let _bundleMetaCache = null;

/**
 * Extraction meta for one outlet inside a decoded bundle. Per-outlet
 * `_meta.outlets[key]` (written by extract-safari-cookies.py since BRO-4183)
 * beats the bundle-level `_meta`, because one bundle can mix outlets
 * refreshed at different times (renew-cookies.js vs Safari extraction).
 * Returns null when neither carries a timestamp.
 */
function bundleOutletMeta(bundle, outletKey) {
  const meta = bundle && bundle._meta && typeof bundle._meta === 'object' ? bundle._meta : null;
  if (!meta) return null;
  const perOutlet = meta.outlets && typeof meta.outlets === 'object' ? meta.outlets[outletKey] : null;
  if (perOutlet && (perOutlet.extractedAt || perOutlet.extractedAtUnix)) return perOutlet;
  if (meta.extractedAt || meta.extractedAtUnix) {
    const { outlets, ...bundleLevel } = meta;
    return bundleLevel;
  }
  return null;
}

/**
 * Parse all COOKIES_BUNDLE_* env vars into a single map: { fileKey: [cookies] }
 * Cached after first call.
 *
 * Bundles may also contain a `_meta` key (object, not array) with extraction
 * metadata — extracted into _bundleMetaCache and not surfaced as cookies.
 */
function loadBundles() {
  if (_bundleCache !== null) return _bundleCache;
  _bundleCache = {};
  _bundleMetaCache = {};

  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith('COOKIES_BUNDLE_') || !val) continue;
    try {
      const decoded = Buffer.from(val, 'base64').toString('utf-8');
      const bundle = JSON.parse(decoded);
      if (typeof bundle === 'object' && !Array.isArray(bundle)) {
        for (const [outletKey, cookies] of Object.entries(bundle)) {
          if (outletKey.startsWith('_')) continue;
          if (Array.isArray(cookies) && cookies.length > 0) {
            const meta = bundleOutletMeta(bundle, outletKey);
            // Same outlet in two bundles (e.g. a leftover higher-numbered
            // secret from when the extractor produced more bundles): the
            // entry with the newer known timestamp wins, and a known
            // timestamp beats an unknown one (a meta-less copy is a
            // pre-_meta leftover). Unknown on both sides keeps the
            // historical last-one-read-wins behavior.
            if (_bundleCache[outletKey]) {
              const prev = metaUnixTime(_bundleMetaCache[outletKey]);
              const next = metaUnixTime(meta);
              if (prev !== null && (next === null || prev > next)) continue;
            }
            _bundleCache[outletKey] = cookies;
            if (meta) _bundleMetaCache[outletKey] = meta;
            else delete _bundleMetaCache[outletKey];
          }
        }
      }
    } catch (e) {
      console.error(`  ⚠ Failed to parse ${key}: ${e.message}`);
    }
  }

  const count = Object.keys(_bundleCache).length;
  if (count > 0) {
    console.error(`  🍪 Loaded cookie bundles: ${count} outlets from COOKIES_BUNDLE_* env vars`);
  }
  return _bundleCache;
}

let _fileMetaCache = null;

function loadFileMeta() {
  if (_fileMetaCache !== null) return _fileMetaCache;
  _fileMetaCache = {};
  const metaPath = path.join(COOKIE_DIR, '_extracted-at.json');
  if (!fs.existsSync(metaPath)) return _fileMetaCache;
  try {
    _fileMetaCache = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  } catch (e) {
    // Surface — otherwise staleness silently passes for every outlet.
    console.error(`  ⚠ Failed to parse ${metaPath}: ${e.message}`);
  }
  return _fileMetaCache;
}

/**
 * Return extraction metadata for a fileKey, or null.
 * Shape: { extractedAt: ISOString, extractedAtUnix: number, source: 'bundle'|'env'|'file' }
 * Tier-aware as of task #881: mirrors loadCookiesByFileKey's actual tier
 * selection rather than always reporting bundle meta — otherwise
 * check-cookie-health.js could report an outlet stale off an old bundle
 * timestamp while the loader was actually using a fresher Tier-2 secret (or
 * vice versa). The selection guard below intentionally mirrors
 * loadCookiesByFileKey's (`bundleCookies && envRawVal`, i.e. COOKIE
 * presence) rather than meta presence — a bundle with cookies but no `_meta`
 * still gets selected by selectFresherCookieTier's bundle-wins default, and
 * this function must agree with that or it can report a tier that isn't the
 * one actually in use.
 */
function loadCookieMeta(fileKey) {
  const bundles = loadBundles();
  const bundleCookies = bundles[fileKey];
  const bundleMeta = _bundleMetaCache && _bundleMetaCache[fileKey];

  const envVar = FILE_KEY_TO_ENV_VAR[fileKey];
  const envRawVal = envVar && process.env[envVar];
  const envMeta = envRawVal ? loadEnvMeta(envVar) : null;

  let selectedTier = null;
  if (bundleCookies && envRawVal) {
    selectedTier = selectFresherCookieTier(bundleMeta, envMeta);
  } else if (bundleCookies) {
    selectedTier = 'bundle';
  } else if (envRawVal) {
    selectedTier = 'env';
  }

  if (selectedTier === 'bundle' && bundleMeta && (bundleMeta.extractedAt || bundleMeta.extractedAtUnix)) {
    return { ...bundleMeta, source: 'bundle' };
  }
  if (selectedTier === 'env' && envMeta && (envMeta.extractedAt || envMeta.extractedAtUnix)) {
    return { ...envMeta, source: 'env' };
  }

  const fileMeta = loadFileMeta()[fileKey];
  if (fileMeta && (fileMeta.extractedAt || fileMeta.extractedAtUnix)) {
    return { ...fileMeta, source: 'file' };
  }
  return null;
}

/**
 * Tier-2 (individual env var secret, e.g. WSJ_COOKIES) extraction metadata,
 * read from a companion `${envVar}_META` env var — base64-encoded JSON
 * shaped like a bundle's `_meta`. Scripts that push an individual cookie
 * secret (e.g. wsj-otp-login.js --push) push this alongside it so
 * selectFresherCookieTier() has something to compare against; without it,
 * Tier 2 has no known freshness and Tier 1 keeps winning by default.
 */
function loadEnvMeta(envVar) {
  const val = process.env[`${envVar}_META`];
  if (!val) return null;
  try {
    const decoded = Buffer.from(val, 'base64').toString('utf-8');
    const meta = JSON.parse(decoded);
    if (meta && typeof meta === 'object' && (meta.extractedAt || meta.extractedAtUnix)) {
      return meta;
    }
  } catch (e) {
    console.error(`  ⚠ Failed to parse ${envVar}_META env var: ${e.message}`);
  }
  return null;
}

function metaUnixTime(meta) {
  if (!meta) return null;
  if (Number.isFinite(meta.extractedAtUnix)) return meta.extractedAtUnix;
  if (meta.extractedAt) {
    const parsed = Date.parse(meta.extractedAt);
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
  }
  return null;
}

/**
 * Decide which tier is fresher when BOTH a Tier-1 bundle entry and a Tier-2
 * individual env var secret exist for the same outlet. Pure function so it's
 * directly unit-testable (see cookie-loader.test.mjs) rather than only
 * exercisable through a live CI run.
 *
 * Only switches to 'env' when both timestamps are known AND env is strictly
 * newer — any missing/unparseable timestamp on either side falls back to the
 * historical default ('bundle' always wins when present), so outlets with no
 * meta on either tier see no behavior change from before this function
 * existed (task #881).
 */
function selectFresherCookieTier(bundleMeta, envMeta) {
  const bundleUnix = metaUnixTime(bundleMeta);
  const envUnix = metaUnixTime(envMeta);
  if (bundleUnix !== null && envUnix !== null && envUnix > bundleUnix) {
    return 'env';
  }
  return 'bundle';
}

function parseCookieEnvVar(envVar, rawVal, { requireNonEmpty }) {
  try {
    const decoded = Buffer.from(rawVal, 'base64').toString('utf-8');
    const cookies = JSON.parse(decoded);
    if (Array.isArray(cookies) && (!requireNonEmpty || cookies.length > 0)) {
      return cookies;
    }
  } catch (e) {
    console.error(`  ⚠ Failed to parse ${envVar} env var: ${e.message}`);
  }
  return null;
}

// ============================================================================
// Cookie cache
// ============================================================================

const _cookieCache = {};

// ============================================================================
// Public API
// ============================================================================

/**
 * Load cookies for a given domain.
 * Fallback order: COOKIES_BUNDLE_* → individual env var → local file.
 * Returns Playwright-compatible cookie array or null.
 */
function loadCookiesForDomain(domain) {
  const normalizedDomain = domain.replace(/^www\./, '');

  if (_cookieCache[normalizedDomain] !== undefined) {
    return _cookieCache[normalizedDomain];
  }

  const cookieConfig = COOKIE_DOMAIN_MAP[normalizedDomain];
  if (!cookieConfig) {
    _cookieCache[normalizedDomain] = null;
    return null;
  }

  // Tier 1: COOKIES_BUNDLE_* env vars — but if a Tier-2 individual secret is
  // ALSO present, check freshness before defaulting to the bundle (task #881:
  // a stale bundle entry used to permanently shadow a fresher pushed secret).
  const bundles = loadBundles();
  const bundleCookies = bundles[cookieConfig.fileKey];
  const envRawVal = process.env[cookieConfig.envVar];

  if (bundleCookies && envRawVal) {
    const tier = selectFresherCookieTier(
      _bundleMetaCache[cookieConfig.fileKey],
      loadEnvMeta(cookieConfig.envVar)
    );
    if (tier === 'env') {
      const envCookies = parseCookieEnvVar(cookieConfig.envVar, envRawVal, { requireNonEmpty: true });
      if (envCookies) {
        console.error(`  🍪 Loaded ${envCookies.length} cookies for ${normalizedDomain} from env ${cookieConfig.envVar} (fresher than bundle)`);
        _cookieCache[normalizedDomain] = envCookies;
        return envCookies;
      }
    }
  }

  if (bundleCookies) {
    console.error(`  🍪 Loaded ${bundleCookies.length} cookies for ${normalizedDomain} from bundle`);
    _cookieCache[normalizedDomain] = bundleCookies;
    return bundleCookies;
  }

  // Tier 2: Individual env var (backward compat)
  if (envRawVal) {
    const envCookies = parseCookieEnvVar(cookieConfig.envVar, envRawVal, { requireNonEmpty: true });
    if (envCookies) {
      console.error(`  🍪 Loaded ${envCookies.length} cookies for ${normalizedDomain} from env ${cookieConfig.envVar}`);
      _cookieCache[normalizedDomain] = envCookies;
      return envCookies;
    }
  }

  // Tier 3: Local file
  const cookieFilePath = path.join(COOKIE_DIR, `${cookieConfig.fileKey}.json`);
  if (fs.existsSync(cookieFilePath)) {
    try {
      const cookies = JSON.parse(fs.readFileSync(cookieFilePath, 'utf-8'));
      if (Array.isArray(cookies) && cookies.length > 0) {
        console.error(`  🍪 Loaded ${cookies.length} cookies for ${normalizedDomain} from ${cookieFilePath}`);
        _cookieCache[normalizedDomain] = cookies;
        return cookies;
      }
    } catch (e) {
      console.error(`  ⚠ Failed to parse cookie file ${cookieFilePath}: ${e.message}`);
    }
  }

  _cookieCache[normalizedDomain] = null;
  return null;
}

/**
 * Load cookies by fileKey (e.g., 'wsj', 'hollywoodreporter').
 * Used by check-cookie-health.js which iterates by fileKey, not domain.
 * Returns { source: 'bundle'|'env'|'file', cookies: [] } or null.
 */
function loadCookiesByFileKey(fileKey) {
  const bundles = loadBundles();
  const bundleCookies = bundles[fileKey];
  const envVar = FILE_KEY_TO_ENV_VAR[fileKey];
  const envRawVal = envVar && process.env[envVar];

  // Tier 1 vs Tier 2 freshness check (task #881) — same logic as
  // loadCookiesForDomain, kept in sync since check-cookie-health.js reports
  // through this path instead. requireNonEmpty:true here (unlike the Tier-2
  // fallback below) because this branch is choosing to DISCARD a known-
  // populated bundle — a fresher-but-empty env secret must not win that trade.
  if (bundleCookies && envRawVal) {
    const tier = selectFresherCookieTier(_bundleMetaCache[fileKey], loadEnvMeta(envVar));
    if (tier === 'env') {
      const envCookies = parseCookieEnvVar(envVar, envRawVal, { requireNonEmpty: true });
      if (envCookies) return { source: 'env', cookies: envCookies };
    }
  }

  // Tier 1: Bundles
  if (bundleCookies) {
    return { source: 'bundle', cookies: bundleCookies };
  }

  // Tier 2: Individual env var
  if (envRawVal) {
    const envCookies = parseCookieEnvVar(envVar, envRawVal, { requireNonEmpty: false });
    if (envCookies) return { source: 'env', cookies: envCookies };
  }

  // Tier 3: Local file
  const filePath = path.join(COOKIE_DIR, `${fileKey}.json`);
  if (fs.existsSync(filePath)) {
    try {
      const cookies = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(cookies)) return { source: 'file', cookies };
    } catch {}
  }

  return null;
}

/**
 * Check if cookies are available for a URL's domain.
 * Returns the domain key if cookies exist, null otherwise.
 */
function hasCookiesForUrl(url) {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./, '');
    for (const domain of Object.keys(COOKIE_DOMAIN_MAP)) {
      if (hostname === domain || hostname.endsWith('.' + domain)) {
        const cookies = loadCookiesForDomain(domain);
        if (cookies) return domain;
      }
    }
  } catch {}
  return null;
}

/**
 * Build an HTTP Cookie header string for a URL's domain.
 * Returns "name1=val1; name2=val2" or null if no cookies available.
 */
function buildCookieHeaderForUrl(url) {
  const domain = hasCookiesForUrl(url);
  if (!domain) return null;

  const cookies = loadCookiesForDomain(domain);
  if (!cookies || cookies.length === 0) return null;

  const hostname = new URL(url).hostname.replace(/^www\./, '');
  return cookies
    .filter(c => c.name && c.value && c.domain)
    .filter(c => {
      const cookieDomain = c.domain.replace(/^\./, '');
      return hostname === cookieDomain || hostname.endsWith('.' + cookieDomain) ||
             cookieDomain === hostname || cookieDomain.endsWith('.' + hostname);
    })
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

/**
 * Get the env var name for a fileKey (e.g., 'hollywoodreporter' → 'THR_COOKIES').
 * Used by check-cookie-health.js for reporting.
 */
function getEnvVarForFileKey(fileKey) {
  return FILE_KEY_TO_ENV_VAR[fileKey] || null;
}

/**
 * Get all fileKeys (for iteration in check-cookie-health.js).
 */
function getAllFileKeys() {
  return Object.keys(FILE_KEY_TO_ENV_VAR);
}

/**
 * Clear all caches (useful for testing).
 */
function clearCache() {
  Object.keys(_cookieCache).forEach(k => delete _cookieCache[k]);
  _bundleCache = null;
  _bundleMetaCache = null;
  _fileMetaCache = null;
}

module.exports = {
  COOKIE_DOMAIN_MAP,
  FILE_KEY_TO_ENV_VAR,
  loadCookiesForDomain,
  loadCookiesByFileKey,
  loadCookieMeta,
  loadEnvMeta,
  selectFresherCookieTier,
  bundleOutletMeta,
  hasCookiesForUrl,
  buildCookieHeaderForUrl,
  getEnvVarForFileKey,
  getAllFileKeys,
  clearCache,
  COOKIE_DIR,
};
