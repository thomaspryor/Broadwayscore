#!/usr/bin/env node
/**
 * BRO-9430: a first-pass feed/listing/sitemap urlFilter can silently drop an outlet's real reviews. WhatsOnStage's
 * /-review_\d+/ dropped every "<show>-review-<standfirst>_NNN" slug (One Day, The Lives of Others, Lear ...) for
 * months, and each miss was patched by a later path without anyone seeing the filter was the cause.
 *
 * This audit runs every configured urlFilter over that outlet's own stored review URLs (reviews.json, recent
 * publish dates) and reports the ones the filter would have thrown away. A miss is not proof of a bug (the URL may
 * never appear in that source at all, e.g. a listing page that only links evergreen pages), but a low recall on an
 * outlet is the place to look first.
 *
 * Usage: node scripts/audit-feed-urlfilter-recall.js [--since YYYY-MM-DD] [--outlet ID] [--json] [--strict]
 *   --strict  exit 1 when a named --outlet (or any outlet, without --outlet) misses a stored review.
 */
const path = require('path');

/**
 * PURE. The url filters an outlet's sources apply, or null when some source reads unfiltered (nothing to audit).
 * Top-level urlFilter, each extraUrls entry (its own urlFilter override, else the outlet's), sitemapUrlFilter and the
 * per-show search's own filter. BRO-8348: an unfiltered main page keeps only what it links, so a config can say what
 * that is (mainPageCovers) and be audited; Time Out London had no urlFilter, was skipped here without a word, and lost
 * its /london/dance/ and /london/news/review-... reviews.
 * "Kept" means no filter would drop the url, not that a source still lists it (a search only covers recent openings).
 */
function sourceUrlFilters(cfg) {
  // titleOrUrlFilter alone (amNY, BRO-9429): the slug half is checkable, the headline half is not (headlineGatedUrls).
  const main = cfg && (cfg.urlFilter || cfg.mainPageCovers || cfg.titleOrUrlFilter);
  if (!(main instanceof RegExp)) return null;
  const filters = [main];
  if (!cfg.urlFilter && !cfg.titleOrUrlFilter && (cfg.extraUrls || []).some((e) => typeof e === 'string' || !('urlFilter' in e))) return null; // reads unfiltered
  if (cfg.perShowSerpRules && cfg.perShowSerpRules.urlFilter instanceof RegExp) filters.push(cfg.perShowSerpRules.urlFilter);
  for (const e of cfg.extraUrls || []) {
    if (e && typeof e === 'object' && 'urlFilter' in e) {
      if (!(e.urlFilter instanceof RegExp)) return null; // an unfiltered extra source keeps everything
      filters.push(e.urlFilter);
    }
  }
  if (cfg.sitemapUrlFilter instanceof RegExp) filters.push(cfg.sitemapUrlFilter);
  return filters;
}

/** PURE. Listing-page outlets with stored reviews this audit cannot judge (some page reads unfiltered), so a skip is never
 *  silent. A whole-site rss/wp feed is left out: unfiltered there means every post is read. */
function unauditedOutlets(configs, reviews, { since = '' } = {}) {
  const stored = new Set((reviews || []).filter((r) => r && r.url && String(r.publishDate || '') >= since).map((r) => r.outletId));
  return Object.keys(configs || {}).filter((id) => stored.has(id) && configs[id].strategy === 'listing-html' && !sourceUrlFilters(configs[id])).sort();
}

/** PURE. Url patterns a source keeps only when the tile headline matches too (orHeadline): not checkable from a stored URL. */
function headlineGatedUrls(cfg) {
  const byLabel = !cfg.urlFilter && !cfg.mainPageCovers && cfg.titleOrUrlFilter ? [/^/] : []; // any url, if its headline carries the label
  return [cfg, ...(cfg.extraUrls || []), cfg.perShowSerpRules].map((e) => e && e.orHeadline && e.orHeadline.url).filter(Boolean).concat(byLabel);
}

/**
 * PURE. Per outlet with a urlFilter: how many of its stored review URLs (publishDate >= since) the filter keeps.
 * @param {Record<string, {urlFilter?: RegExp}>} configs  outletId -> strategy config
 * @param {Array<{outletId?: string, url?: string, publishDate?: string}>} reviews
 * @returns {Array<{outletId: string, total: number, kept: number, missed: string[], headlineOnly: string[]}>} outlets with >=1 stored URL
 *   (headlineOnly: kept only if the tile headline matches, which a URL cannot show; counted neither kept nor missed)
 */
function urlFilterRecall(configs, reviews, { since = '' } = {}) {
  const byOutlet = new Map();
  for (const r of reviews || []) {
    if (!r || !r.outletId || !r.url || String(r.publishDate || '') < since) continue;
    if (!byOutlet.has(r.outletId)) byOutlet.set(r.outletId, new Set());
    byOutlet.get(r.outletId).add(r.url);
  }
  const out = [];
  for (const [outletId, cfg] of Object.entries(configs || {})) {
    const filters = sourceUrlFilters(cfg);
    if (!filters) continue;
    const urls = [...(byOutlet.get(outletId) || [])];
    if (!urls.length) continue;
    // A URL is kept when ANY of the outlet's sources would keep it (an extraUrls override, a sitemap filter).
    const dropped = urls.filter((u) => !filters.some((f) => { f.lastIndex = 0; return f.test(u); }));
    const gated = headlineGatedUrls(cfg);
    const headlineOnly = dropped.filter((u) => gated.some((g) => { g.lastIndex = 0; return g.test(u); }));
    const missed = dropped.filter((u) => !headlineOnly.includes(u));
    out.push({ outletId, total: urls.length, kept: urls.length - dropped.length, missed, headlineOnly });
  }
  return out.sort((a, b) => (a.kept / a.total) - (b.kept / b.total) || b.missed.length - a.missed.length);
}

function main(argv = process.argv.slice(2)) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
  const since = arg('--since') || new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) { console.error(`--since must be YYYY-MM-DD, got "${since}"`); process.exitCode = 2; return; }
  const only = arg('--outlet');
  const poller = require('./outlet-listing-poller.js');
  const reviewsFile = require(path.join(__dirname, '..', 'data', 'reviews.json'));
  const reviews = Array.isArray(reviewsFile) ? reviewsFile : reviewsFile.reviews || [];
  const configs = { ...poller.OUTLET_STRATEGY_CONFIG, ...poller.WP_API_CONFIG };
  let rows = urlFilterRecall(configs, reviews, { since });
  const unaudited = unauditedOutlets(configs, reviews, { since }).filter((id) => !only || id === only);
  if (only) rows = rows.filter((r) => r.outletId === only);
  const failing = rows.filter((r) => r.missed.length);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ since, outlets: rows, unaudited }, null, 2));
  } else {
    console.log(`urlFilter recall on stored reviews since ${since}: ${rows.length} outlet(s), ${failing.length} with misses`);
    for (const r of failing) {
      console.log(`  ${r.outletId}: ${r.kept}/${r.total} kept`);
      for (const u of r.missed.slice(0, 5)) console.log(`    ✗ ${u}`);
    }
    for (const r of rows.filter((x) => x.headlineOnly.length)) {
      console.log(`  ${r.outletId}: ${r.headlineOnly.length} kept only if the tile headline says so (not checkable from the URL)`);
      for (const u of r.headlineOnly.slice(0, 5)) console.log(`    ? ${u}`);
    }
    if (unaudited.length) console.log(`Not audited, some source reads unfiltered (mainPageCovers makes it auditable): ${unaudited.join(', ')}`);
  }
  // --strict on a selection with nothing to check is not a pass (a typo'd --outlet, no dated reviews).
  if (argv.includes('--strict') && (failing.length || rows.length === 0)) {
    if (!rows.length) console.error(`no stored reviews to check${only ? ` for outlet "${only}"` : ''} since ${since}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { urlFilterRecall, sourceUrlFilters, unauditedOutlets };
