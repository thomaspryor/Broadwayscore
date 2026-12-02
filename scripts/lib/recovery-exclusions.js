'use strict';

const { parseDate } = require('./date-utils');
const { outletIsUkMarketRegion, evaluateReverseLondonCrossMarketGuard } = require('./cross-market-guard');
const { laneBypasses } = require('./opening-night-lane/trust-model');

// Rebuild accepts relative BWW article links, but drops other relative paths
// (including author profiles). Keep normalization and exclusion together.
function resolveRelativeReviewUrl(url) {
  if (!url || url.startsWith('http://') || url.startsWith('https://')) return { url, exclude: false };
  if (/^\/([-a-z]+)\/article\//.test(url)) {
    return { url: `https://www.broadwayworld.com${url}`, exclude: false };
  }
  return { url, exclude: true };
}

// Extracted from rebuild-all-reviews.js. A production manual clear does not
// bypass this independent market gate; allowCrossMarket does.
function reverseCrossMarketExclusion({ data, show, canonicalOutlet, rawOutlet, outletRegionMap, dualMarketOutlets }) {
  if (!show || !['broadway', 'off-broadway'].includes(show.category || 'broadway')
      || data.allowEarlyDate || data.allowCrossMarket
      || laneBypasses(data, 'tourCrossMarket', { openingDate: show.openingDate })
      || dualMarketOutlets.has(canonicalOutlet) || dualMarketOutlets.has(rawOutlet)) {
    return { exclude: false };
  }
  const region = outletRegionMap[canonicalOutlet] || outletRegionMap[rawOutlet];
  let ukHost = false;
  try {
    const hostname = new URL(data.url).hostname;
    ukHost = hostname.endsWith('.co.uk') || hostname.endsWith('.org.uk');
  } catch { /* malformed URLs have no host evidence */ }
  const urlIsUK = !region && ukHost;
  if (!outletIsUkMarketRegion(outletRegionMap, canonicalOutlet, rawOutlet) && !urlIsUK) {
    return { exclude: false };
  }
  const priorRun = evaluateReverseLondonCrossMarketGuard({
    outletIsLondon: true,
    reviewDate: data.publishDate ? parseDate(data.publishDate) : null,
    priorRuns: show.priorRuns,
  });
  const cv = data.contentVerification;
  const cvSaysCorrect = cv && cv.isValid === true && cv.wrongProduction === false
    && cv.confidence === 'high' && !ukHost;
  return { exclude: !cvSaysCorrect && priorRun.shouldFlag, urlIsUK };
}

// BRO-8673: the rebuild's pre-window date gate (rebuild-all-reviews.js "Skip pre-opening reviews", skippedPreOpening).
// It runs on publishDate alone, independent of wrongProduction, so a stale humanReviewedWrongProduction:false that
// hides the flag from explainExclusion cannot hide the exclusion from the rebuild. The predicate must apply it too,
// or the verifier calls a file includable that the site (correctly) drops. `allShows` is optional: with it, priorRuns
// housed by a sibling entry are dropped exactly like the rebuild's preWindowPriorRuns.
function preWindowExclusion(data, show, allShows) {
  // Rebuild's SECOND pre-window gate ("DATE GUARD", skippedDateMismatch) exempts only allowEarlyDate, so routed and
  // long-running shows are not exempt in effect (the first gate's exemptions are moot).
  if (!data || !show || !data.publishDate || data.allowEarlyDate) return false;
  const { earliestShowDate, evaluatePreWindowInclusion, guardPublishDate } = require('./date-guard');
  const { isLondonMarket } = require('./venue-classification');
  const earliest = earliestShowDate(show);
  if (!earliest) return false;
  const cat = show.category || 'broadway';
  const { preWindowExemptPriorRuns } = require('./prior-run-sibling');
  const verdict = evaluatePreWindowInclusion({
    pubDate: parseDate(guardPublishDate(data, show).publishDate),
    showEarliest: new Date(earliest),
    isFlexCategory: cat === 'off-broadway' || isLondonMarket(cat),
    priorRuns: Array.isArray(allShows) ? preWindowExemptPriorRuns(show, allShows) : show.priorRuns,
    tourLegs: show.tourLegs,
  });
  if (!verdict.exclude) return false;
  const { hold, corrob } = require('./date-guard-hold').rebuildPreWindowHold({ review: data, show });
  // rebuild: a hold excludes too, except cv-affirms-production which includes.
  if (hold && corrob.signals.includes('cv-affirms-production')) return false;
  return true;
}

// The verifier's includable list drives BOTH the scoring and rebuild checks.
// Use the real rebuild gates in addition to the canonical per-file predicate.
function explainRecoveryExclusion(data, show, filePath, marketContext) {
  const { explainExclusion } = require('./review-guards');
  const reason = explainExclusion(data, show, filePath);
  if (reason) return reason;
  if (resolveRelativeReviewUrl(data.url).exclude) return 'invalidUrl';
  // BRO-7945: rebuild also drops evergreen ticket/listing pages (isEvergreenListingUrl) that explainExclusion's
  // host-scoped listing patterns miss (theatrereviews.com ticket page, nymag /listings/). Same gate, same exemptions.
  if (data.url && !data.humanReviewScore && !data.manualContentTier
      && require('./cross-production-guards').isEvergreenListingUrl(data.url)) return 'listingPageUrl';
  const { normalizeOutlet } = require('./review-normalization');
  if (preWindowExclusion(data, show, marketContext && marketContext.allShows)) return 'preWindowDate';
  const rawOutlet = (data.outletId || data.outlet || '').toLowerCase();
  if (reverseCrossMarketExclusion({
    data, show, rawOutlet, canonicalOutlet: normalizeOutlet(rawOutlet), ...marketContext,
  }).exclude) return 'crossMarket';
  return null;
}

module.exports = { preWindowExclusion, resolveRelativeReviewUrl, reverseCrossMarketExclusion, explainRecoveryExclusion };
