'use strict';
/**
 * BRO-6072: census outlets whose review file the rebuild will never include
 * (wrongProduction / wrongShow / nonReview / roundup page / syndicated copy)
 * can never become "live", so audit-opening-night-coverage must not count them
 * as missing gaps or re-dispatch gathers for them. Same class as BRO-6070
 * (press-night record).
 *
 * An outlet is excluded only when it has at least one review file for the show
 * and EVERY file is dropped by explainExclusion for a PERMANENT editorial reason.
 * Transient reasons (no text yet, preview placeholder, no score) never exclude:
 * a better gather could still recover those.
 */
const fs = require('fs');
const path = require('path');
const { explainExclusion } = require('./review-guards');
const { resolveReviewTextsDir } = require('./review-texts-dir');
const { outletVariants } = require('./review-census');
const { strictTitleKey } = require('./deduplication');
const { toDateMs } = require('./date-utils');
const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
const { findPriorRunSiblings } = require('./prior-run-sibling');

const PERMANENT_REASONS = new Set([
  'wrongProduction', 'wrongShow', 'nonReview', 'isRoundupArticle', 'roundupPageAsReview',
  'listingPageUrl', 'namedNonReviewUrl', 'knownSyndicationSecondary', 'isSyndicatedDuplicate',
  'crossOutletDuplicate', 'personalRepost', 'previewFirstLookPiece', 'combinedReviewOfOtherMemberOnly',
  'tourContaminationInText', 'filmTvContaminationInText',
]);

// An excluded file only closes the census entry that names ITS url: a different census url for
// the same outlet may be the real, not-yet-gathered review (ship-check BRO-6072).
function normUrl(u) {
  const m = String(u || '').trim().match(/^https?:\/\/(?:www\.)?([^/?#]+)([^?#]*)(\?[^#]*)?/i);
  if (!m) return String(u || '').trim();
  const q = (m[3] || '').slice(1).split('&').filter((kv) => kv && !/^utm_/i.test(kv)).sort().join('&');
  return m[1].toLowerCase() + m[2].replace(/\/+$/, '') + (q ? `?${q}` : '');
}

/**
 * @param {string} showId
 * @param {object} show  shows.json entry
 * @param {{dir?: string}} [opts] dir overrides the show's review-text directory (tests)
 * @returns {Map<string,{urls:Set<string>}>} outletId -> the dropped files' normalized
 *   urls (and whether any was dropped as a copy) for outlets whose every file is permanently dropped
 */
function rebuildExcludedOutlets(showId, show, opts = {}) {
  const excluded = new Map();
  let dir = opts.dir;
  if (!dir) { try { dir = path.join(resolveReviewTextsDir(), showId); } catch { return excluded; } }
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')); } catch { return excluded; }
  const live = new Set();
  const dropped = new Map();
  for (const f of files) {
    const p = path.join(dir, f);
    let data;
    const fileOutlet = f.split('--')[0];
    // Unreadable file = unknown eligibility: it keeps its outlet in the census.
    try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { for (const v of outletVariants(fileOutlet)) live.add(v); continue; }
    const outletId = String((data && data.outletId) || fileOutlet);
    if (!outletId) continue;
    let reason;
    try { reason = explainExclusion(data, show, p); } catch { reason = 'error'; }
    if (reason !== null && PERMANENT_REASONS.has(reason)) {
      const d = dropped.get(outletId) || { urls: new Set() };
      d.urls.add(normUrl(data.url));
      dropped.set(outletId, d);
    } else for (const v of outletVariants(outletId)) live.add(v);
  }
  for (const [id, d] of dropped) if (!outletVariants(id).some((v) => live.has(v))) excluded.set(id, d);
  return excluded;
}

/**
 * Census minus entries the rebuild will never satisfy. An entry goes when its outlet (or its
 * -london variant) is excluded AND (it names no url or its url is a dropped file's).
 * If everything is dropped the original count is kept so the verdict reads complete, not no-census-yet.
 */
function filterCensus(census, excluded) {
  if (!census || !excluded || excluded.size === 0 || !Array.isArray(census.entries)) return census;
  const gone = (e) => {
    for (const v of outletVariants(String(e.outletId || ''))) {
      const d = excluded.get(v);
      if (d && (!e.url || d.urls.has(normUrl(e.url)))) return true;
    }
    return false;
  };
  const entries = census.entries.filter((e) => !gone(e));
  if (entries.length === census.entries.length) return census;
  return { ...census, entries, count: entries.length || census.count };
}

// A review can run a little before its own production's first preview; one older than this cannot be its review.
const EARLIER_RUN_MARGIN_MS = 30 * 864e5;

/**
 * BRO-10048: aggregator pages list the notices of a show's earlier run (Totoro's 2022 Barbican reviews on
 * the 2025 Gillian Lynne run), and the audit counted each as a missing review of this one, alerting and
 * re-gathering for reviews already on the earlier run's own page. An entry goes only when EVERY url it
 * names (unionCensus keeps one entry per outlet and all its links in `urls`) is a file the rebuild includes
 * on a same-title production, dated 30+ days before this run's first date, and this show does not inherit
 * that run's reviews. An entry naming both runs stays, pointed at the link that is not the old review.
 * A census of nothing but the old run is no census for this one (count 0 reads no-census-yet).
 */
const entryUrls = (e) => [...new Set([e.url, ...(Array.isArray(e.urls) ? e.urls : [])].filter(Boolean))];
function dropEarlierRunEntries(census, show, shows, opts = {}) {
  if (!census || !Array.isArray(census.entries) || !census.entries.some((e) => entryUrls(e).length) || !Array.isArray(shows)) return census;
  const start = toDateMs(show.previewsStartDate || show.openingDate);
  if (!Number.isFinite(start)) return census;
  let root = opts.root;
  if (!root) { try { root = resolveReviewTextsDir(); } catch { return census; } }
  const wanted = new Set(census.entries.flatMap((e) => entryUrls(e).map(normUrl)));
  const title = strictTitleKey(show.title);
  // The rebuild's own carry rule, id-only links included: a carried run's notices belong to this page.
  const carried = new Set(findPriorRunSiblings(show, shows).filter((x) => x.carryReviews).map((x) => x.sibling.id));
  const earlier = new Set();
  for (const sib of shows) {
    if (sib.id === show.id || carried.has(sib.id) || strictTitleKey(sib.title) !== title) continue;
    let files;
    try { files = fs.readdirSync(path.join(root, sib.id)).filter((f) => f.endsWith('.json') && !f.startsWith('_')); } catch { continue; }
    for (const f of files) {
      const p = path.join(root, sib.id, f);
      let data;
      try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
      if (!data || !data.url || !wanted.has(normUrl(data.url))) continue;
      if (!(toDateMs(data.publishDate) < start - EARLIER_RUN_MARGIN_MS)) continue;
      const when = new Date(toDateMs(data.publishDate));
      if (isWithinPriorRun(when, show.priorRuns) || isWithinTourLeg(when, show.tourLegs)) continue;
      let reason;
      try { reason = explainExclusion(data, sib, p); } catch { reason = 'error'; }
      if (reason === null) earlier.add(normUrl(data.url));
    }
  }
  if (!earlier.size) return census;
  const entries = [];
  for (const e of census.entries) {
    const own = entryUrls(e).filter((u) => !earlier.has(normUrl(u)));
    if (own.length === 0 && entryUrls(e).length > 0) continue;
    entries.push(e.url && earlier.has(normUrl(e.url)) ? { ...e, url: own[own.length - 1] } : e);
  }
  return { ...census, entries, count: entries.length };
}

module.exports = { rebuildExcludedOutlets, filterCensus, dropEarlierRunEntries, PERMANENT_REASONS };
