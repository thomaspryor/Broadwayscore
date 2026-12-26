/**
 * Shared URL utility functions
 *
 * Centralizes URL helpers that were previously duplicated across 4+ ticket scripts.
 * Import from here instead of reimplementing.
 */

/**
 * Extract domain from URL, stripping www. prefix
 * @param {string} url
 * @returns {string|null} domain or null if URL is invalid
 */
const { foldDiacritics } = require('./title-match');

function getDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

// Zero-width spaces, LTR/RTL marks, BOM -- some sites (e.g. theatre.reviews) inject
// these into canonical URLs invisibly, breaking byte-for-byte comparison (see #702).
const INVISIBLE_UNICODE_RE = /[​-‏‪-‮⁠-⁤﻿]/g;

function stripInvisibleUnicode(url) {
  return url.normalize('NFC').replace(INVISIBLE_UNICODE_RE, '');
}

/**
 * Normalize a URL for comparison: strip invisible Unicode, query params, lowercase, remove trailing slash
 * @param {string} url
 * @returns {string}
 */
function normalizeUrl(url) {
  try {
    return stripInvisibleUnicode(url).split('?')[0].toLowerCase().replace(/\/$/, '');
  } catch {
    return url;
  }
}

/**
 * Normalize a show name for fuzzy comparison
 * @param {string} name
 * @returns {string}
 */
function normalizeShowName(name) {
  return foldDiacritics(name).toLowerCase()
    .replace(/['\u2018\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build a TodayTix URL from an ID and slug
 * @param {number|string} id
 * @param {string} slug
 * @param {string} [city='nyc'] - 'nyc' or 'london'
 * @returns {string}
 */
function buildTodayTixUrl(id, slug, city = 'nyc') {
  return `https://www.todaytix.com/${city}/shows/${id}-${slug}`;
}

/**
 * Known title→slug exceptions for Telecharge where standard construction doesn't match
 */
const TELECHARGE_EXCEPTIONS = {
  'Chicago': 'Chicago-The-Musical',
};

/**
 * Build a deterministic Telecharge URL from show title.
 * Used as fallback when SERP discovery fails (Telecharge blocks HTTP via Akamai).
 * @param {string} showTitle
 * @returns {string}
 */
function buildTelechargeUrl(showTitle) {
  if (TELECHARGE_EXCEPTIONS[showTitle]) {
    return 'https://www.telecharge.com/Broadway/' + TELECHARGE_EXCEPTIONS[showTitle];
  }
  const slug = showTitle
    .replace(/&/g, 'And')
    .replace(/['\u2018\u2019!,.:;?"()]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return 'https://www.telecharge.com/Broadway/' + slug;
}

/**
 * BRO-8952: an Evening Standard article is its trailing -b<id>.html; editors rewrite the slug
 * (".../global-majority-review-b1307654.html" vs ".../global-majority-review-bush-theatre-b1307654.html"),
 * so URL equality files a duplicate stub next to an ingested review. Other hosts: plain normalizeUrl equality.
 */
function sameArticleUrl(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  try { if (normalizeUrl(a) === normalizeUrl(b)) return true; } catch { /* fall through */ }
  // BRO-9178: listing-html pollers build URLs on the bare host (extractListingUrls strips "www."), while stored reviews
  // keep the www form the SERP or an ingest wrote. Same article, so www / scheme differences are not a different URL.
  try { const bare = (u) => normalizeUrl(u).replace(/^https?:\/\/(?:www\.)?/, ''); if (bare(a) === bare(b)) return true; } catch { /* fall through */ }
  const id = (u) => { const m = String(u).match(/^https?:\/\/(?:www\.)?standard\.co\.uk\/.*-b(\d+)\.html(?:[?#].*)?$/i); return m ? m[1] : null; };
  const ia = id(a);
  return ia !== null && ia === id(b);
}

module.exports = {
  sameArticleUrl,
  getDomain,
  normalizeUrl,
  normalizeShowName,
  buildTodayTixUrl,
  buildTelechargeUrl,
  TELECHARGE_EXCEPTIONS,
  stripInvisibleUnicode,
};
