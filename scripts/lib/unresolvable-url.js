'use strict';

/**
 * Google's opaque redirect/AMP cache URLs can't be resolved to an article.
 * SERP results sometimes return /goto?url=CAE... (relative) or
 * webcache.googleusercontent.com wrappers instead of the destination. They
 * break dedup (each redirect is unique), owner filtering (no hostname) and
 * fetching (no tier can load a relative path). Shared by brand-mention-serp
 * and review-file-writer (BRO-4458).
 */
function isUnresolvableRedirectUrl(url) {
  if (!url) return true;
  const s = String(url);
  if (s.startsWith('/')) return true;
  if (/^https?:\/\/(?:webcache\.googleusercontent\.com|(?:www\.)?google\.com\/amp)/i.test(s)) return true;
  if (isOpaqueGoogleRedirect(s)) return true;
  try {
    const parsed = new URL(s);
    if (!['http:', 'https:'].includes(parsed.protocol)) return true;
  } catch {
    return true;
  }
  return false;
}

/**
 * BRO-7171 Stage 2b: Google now serves scraped SERPs click-tracking tokens instead
 * of result URLs: absolute google.<tld>/url?q=CAES... (Scrapingdog `link`) and
 * relative /goto?url=CAES... or /url?q=CAES... (Bright Data `link`). The token is
 * not the target (probe 2026-11-09: fetching one returns a 200 JavaScript
 * interstitial, no Location header, no target href). A google /url wrapper whose
 * q/url param IS an http(s) URL is not opaque: it unwraps.
 */
function isOpaqueGoogleRedirect(url) {
  if (!url) return false;
  return isGoogleRedirectShape(url) && !unwrapGoogleRedirect(url);
}

/** A google-host or relative /url or /goto link (the only shapes we unwrap). */
function isGoogleRedirectShape(url) {
  const s = String(url || '');
  let parsed;
  try {
    parsed = new URL(s, 'https://www.google.com');
  } catch {
    return false;
  }
  return (s.startsWith('/') || /(^|\.)google\.[a-z.]+$/i.test(parsed.hostname)) && /^\/(url|goto)$/.test(parsed.pathname);
}

/** The http(s) target inside a google /url?q=https://... wrapper, else null. */
function unwrapGoogleRedirect(url) {
  let parsed;
  try {
    parsed = new URL(String(url), 'https://www.google.com');
  } catch {
    return null;
  }
  for (const k of ['q', 'url']) {
    const v = parsed.searchParams.get(k);
    if (v && /^https?:\/\//i.test(v)) return v;
  }
  return null;
}

// BRO-7756: Google's breadcrumb leaves the date out of a dated address ("theguardian.com › stage › nov
// › bill-bailey-vaudevillean-review" for /stage/2026/nov/25/...), so the rebuilt link is a 404. The gap
// audit then listed the review as missing for ever and re-fetched the dead page on every run, and the
// lane that finds a hidden review by title (census-hidden-discovery.js) never saw the row.
// Checked live 2026-12-31: these sites answer 404 for their own review addresses with the date removed.
// Sites that redirect to the dated address (most WordPress blogs) are left out on purpose.
const DATED_ADDRESS_HOSTS = new Set([
  'theguardian.com', 'variety.com', 'deadline.com', 'chicago.suntimes.com', 'offoffonline.com',
  'conversationswithedtracy.com', 'interestedbystander.com', 'bostonglobe.com', 'news.wttw.com',
  'stageleft.nyc', 'jonathanbaz.com', 'lavocedinewyork.com', 'londonlivinglarge.com', 'reviewingthedrama.com',
  'beyondthecurtain.co.uk', 'metro.co.uk', 'wbur.org', 'onstageblog.com', 'theatreeddys.com',
  'theaterinthenow.com', 'stagetopage.co.uk', 'thecrimson.com', 'mdtheatreguide.com', 'fringereview.co.uk',
]);
const MONTH_SEGMENT = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i;

/** True when a rebuilt address lost the date its site puts in every article address. Pure. */
function lostItsDate(host, segments) {
  const parts = segments.flatMap((p) => p.split('/')).filter(Boolean);
  if (parts.some((p) => /^(?:19|20)\d\d$/.test(p))) return false;
  if (parts.slice(0, -1).some((p) => MONTH_SEGMENT.test(p))) return true;
  const h = String(host).toLowerCase().replace(/^www\./, '');
  return DATED_ADDRESS_HOSTS.has(h) || h.endsWith('.blogspot.com');
}

/**
 * Rebuild a result URL from Google's breadcrumb display ("https://site.com › a › b").
 * Only an untruncated breadcrumb with a scheme and at least one path segment is
 * trusted; Google elides long ones with "..." / "…", and a host alone is not a page.
 * The rebuilt URL may lack a file extension or trailing slash, so callers fetch
 * and validate it like any other candidate.
 */
function urlFromDisplayedLink(displayed) {
  if (!displayed || typeof displayed !== 'string') return null;
  const s = displayed.trim();
  if (/\.\.\.|…/.test(s)) return null;
  const parts = s.split(/\s*›\s*/).filter(Boolean);
  if (parts.length < 2) return null;
  const origin = parts[0].replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(origin)) return null;
  if (parts.slice(1).some((p) => /\s/.test(p))) return null;
  // Google often shows the site's own breadcrumb LABELS ("timeout.com › London ›
  // Theatre"), not the path. Trust only a slug-like last segment: lowercase, and
  // a hyphenated slug or an id with digits.
  const last = parts[parts.length - 1];
  if (/[A-Z]/.test(last) || !/[-\d]/.test(last)) return null;
  try {
    const rebuilt = new URL(`${origin}/${parts.slice(1).join('/')}`);
    return lostItsDate(rebuilt.hostname, parts.slice(1)) ? null : rebuilt.toString();
  } catch {
    return null;
  }
}

/**
 * The page URL of one SERP result, or null when only an opaque token is known.
 * Order: a real `link`, the target inside a google /url?q=https wrapper, a real
 * `redirect_link`, then the untruncated breadcrumb (reconstructed: true).
 * @param {{link?:string, url?:string, redirect_link?:string, displayed_link?:string}} r
 * @returns {{url:string, reconstructed:boolean}|null}
 */
function resolveSerpLink(r) {
  for (const raw of [r && (r.link || r.url), r && r.redirect_link]) {
    if (!raw) continue;
    const unwrapped = isGoogleRedirectShape(raw) ? unwrapGoogleRedirect(raw) : null;
    if (unwrapped) return { url: unwrapped, reconstructed: false };
    if (!isUnresolvableRedirectUrl(raw)) return { url: raw, reconstructed: false };
  }
  const rebuilt = urlFromDisplayedLink(r && r.displayed_link);
  return rebuilt ? { url: rebuilt, reconstructed: true } : null;
}

/**
 * Drop results whose url is an unresolvable token (any provider, cached or live).
 * @returns {{results: Array, dropped: number}}
 */
function dropUnresolvableSerpResults(results) {
  if (!Array.isArray(results)) return { results, dropped: 0 };
  const kept = [];
  for (const r of results) {
    if (!r) continue;
    const target = isGoogleRedirectShape(r.url) ? unwrapGoogleRedirect(r.url) : null;
    if (target) kept.push({ ...r, url: target });
    else if (!isUnresolvableRedirectUrl(r.url)) kept.push(r);
  }
  return { results: kept, dropped: results.length - kept.length };
}

module.exports = {
  isUnresolvableRedirectUrl,
  isOpaqueGoogleRedirect,
  unwrapGoogleRedirect,
  urlFromDisplayedLink,
  lostItsDate,
  resolveSerpLink,
  dropUnresolvableSerpResults,
};
