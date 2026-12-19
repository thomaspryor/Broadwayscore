'use strict';
// BRO-8524: an explicit outlet override (ingest-urls "URL outlet-id" line or --outlet) is used
// verbatim as the review's outletId. An unregistered id used to only warn, so a typo or wrong
// outlet (purple-rain's thestagesofmn review filed under "The Stage") still wrote a file.
// Refuse instead: the caller skips the URL and counts it failed.

function loadRegistry() {
  return require('../../data/outlet-registry.json');
}

function isRegisteredOutletId(id, registry = loadRegistry()) {
  return Object.prototype.hasOwnProperty.call((registry && registry.outlets) || {}, id);
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

// An override is a claim about who published the URL. When the URL's host resolves to a DIFFERENT
// registered outlet and the override's own domain is not that host, the override is a wrong claim
// (the purple-rain thestagesofmn.com review filed under The Stage). Pairs the Guardian Content API
// proves (Observer pieces live on theguardian.com) stay allowed.
const GUARDIAN_FAMILY = /(^|\.)(theguardian\.com|guardian\.co\.uk|observer\.co\.uk)$/i;
const TRUSTED_PAIRS = { observer: GUARDIAN_FAMILY, guardian: GUARDIAN_FAMILY };

// Wire services run on partner hosts by design (AP copy on nytimes.com), so their id never
// contradicts a host.
const WIRE_OUTLETS = new Set(['ap', 'reuters', 'afp', 'pa-media']);

function resolveHostOutlet(url) {
  try { return require('./review-normalization').resolveOutletFromUrl(url); } catch (e) {
    console.warn(`[outlet-override-guard] host check skipped, resolver failed: ${e.message}`);
    return null;
  }
}

function domainMismatch(outletOverride, url, registry, resolveFn = resolveHostOutlet) {
  const host = hostOf(url);
  if (!host) return null;
  if (TRUSTED_PAIRS[outletOverride] && TRUSTED_PAIRS[outletOverride].test(host)) return null;
  if (WIRE_OUTLETS.has(outletOverride)) return null;
  const own = registry.outlets[outletOverride];
  const norm = (d) => String(d).replace(/^www\./, '').toLowerCase();
  const ownDomains = own ? [own.domain, ...(own.domainAliases || []), ...(own.alternateDomains || []), ...(own.domains || [])].filter(Boolean).map(norm) : [];
  if (ownDomains.some((d) => host === d || host.endsWith('.' + d))) return null;
  const ownDomain = ownDomains[0];
  // Only an override that names its own domain can contradict the host. Domain-less overrides
  // (ap, wire services, syndication partners) legitimately appear on any partner host.
  if (!ownDomain) return null;
  const resolved = resolveFn(url);
  if (!resolved || !resolved.outletId || resolved.outletId === outletOverride) return null;
  // Weak resolver hits (bare first-label fallback, partner subdomains) are not evidence: only a
  // resolved outlet that itself owns this host contradicts the override.
  const other = registry.outlets[resolved.outletId];
  const otherDomains = other ? [other.domain, ...(other.domainAliases || []), ...(other.alternateDomains || []), ...(other.domains || [])].filter(Boolean).map(norm) : [];
  if (!otherDomains.some((d) => host === d || host.endsWith('.' + d))) return null;
  return resolved.outletId;
}

// Returns { ok: true } or { ok: false, reason }. No override means nothing to check.
function checkOutletOverride(outletOverride, url, registry = loadRegistry(), resolveFn) {
  if (!outletOverride) return { ok: true };
  if (isRegisteredOutletId(outletOverride, registry)) {
    const other = domainMismatch(outletOverride, url, registry, resolveFn);
    if (!other) return { ok: true };
    return {
      ok: false,
      reason: `Outlet override "${outletOverride}" contradicts the URL host, which belongs to "${other}" (drop the override or fix the id): ${url}`,
    };
  }
  return {
    ok: false,
    reason: `Outlet override "${outletOverride}" is not in data/outlet-registry.json (check the id, or onboard the outlet first): ${url}`,
  };
}

module.exports = { isRegisteredOutletId, checkOutletOverride, domainMismatch };
