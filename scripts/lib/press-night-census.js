'use strict';
/**
 * The press-night census (BRO-6669): which reviews exist for a show's opening night, from the aggregator archive and,
 * for NYC markets, the live BWW review roundup. Shared by the press-night probe (scripts/press-night-record.js) and the
 * lane watchdog (scripts/lane-watchdog.js), so both judge "the live site is missing reviews" against the same list.
 * Never reads the lane's own ledger.
 *
 * Kept outside scripts/lib/opening-night-lane/ on purpose: everything in that folder is part of the lane code hash
 * (rehearsal.js laneCodeFiles), and the census pulls in the scraper.
 */

/** Reject a promise that takes longer than `ms`. */
function withTimeout(p, ms, what) {
  if (!ms) return p;
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/**
 * BRO-8672: the review links a BWW roundup cites, each with the outlet its URL resolves to. The roundup's JSON-LD (what
 * parseBwwRoundup reads) names outlets and critics but usually carries no review URL (Inter Alia 2026-12-01: 13 rows,
 * 0 URLs), so the lane watchdog takes each missing outlet's URL from here. Read with the lane's own roundup-body link
 * extractor, so these are the links the lane would admit from the same page. Never throws ([] on any failure).
 * @returns {Array<{url:string, outletId:string}>}
 */
function roundupLinksOf(html, pageUrl) {
  try {
    const { storyCitedLinks } = require('./opening-night-lane/discovery');
    const { resolveOutletFromUrl } = require('./review-normalization');
    return storyCitedLinks(html, pageUrl, BWW_ROUNDUP_STORY)
      .map((l) => ({ url: l.url, outletId: (resolveOutletFromUrl(l.url) || {}).outletId || null }))
      .filter((l) => l.outletId);
  } catch (_) { return []; }
}
// The story-body selector of a BWW roundup (opening-night-lane/discovery.js BWW_STORY).
const BWW_ROUNDUP_STORY = '.disnep-area';

/**
 * @param {{showId:string, market?:string, show:object|null, bwwUrl?:string|null, noFetch?:boolean, timeoutMs?:number, archiveDir?:string}} input
 *   bwwUrl: a roundup URL already known (skips discovery). timeoutMs bounds discovery and the page fetch each.
 * @returns {Promise<{census:object, note:string}>}  census.bwwRoundupUrl (and census.roundupLinks, BRO-8672) are set when
 *   the live roundup was merged.
 */
async function buildPressNightCensus({ showId, market = 'broadway', show, bwwUrl = null, noFetch = false, timeoutMs = 0, archiveDir }) {
  const { buildCensusFromArchives, requireArchiveDirectory, sourceExtractors, unionCensus, parseBwwRoundup } = require('./review-census');
  // BRO-9617: a missing checkout is a collection failure, not "no roundup yet".
  // Check only this market's sources. Callers retain an error or the last census;
  // a reference rebuild must fail before replacing historical evidence.
  const sources = sourceExtractors(market);
  requireArchiveDirectory(archiveDir, sources);
  const archive = buildCensusFromArchives(showId, { market, sources, archiveDir, show: show || undefined, dropLegacyArchive: true });
  const nyc = ['broadway', 'off-broadway', 'nyc'].includes(market);
  if (!nyc || noFetch || archive.sourcesPresent.includes('bww-roundup') || !show) return { census: archive, note: 'archive only' };
  let url = bwwUrl || null;
  try {
    if (!url) {
      const { discoverBwwRoundupUrl } = require('./bww-rr-discover');
      const found = await withTimeout(discoverBwwRoundupUrl(show), timeoutMs, 'BWW roundup discovery');
      url = found && found.url;
    }
    if (!url) return { census: archive, note: 'no BWW roundup found' };
    const { fetchPage } = require('./scraper');
    const page = await withTimeout(fetchPage(url), timeoutMs, 'BWW roundup fetch');
    const html = page && page.content;
    if (!html) return { census: archive, note: `BWW roundup fetch empty: ${url}` };
    const { verifyAggregatorUrl } = require('./show-match-verifier');
    const v = verifyAggregatorUrl({ url, html, show, openingDate: show.openingDate });
    if (!v.isValid && v.rejectReason !== 'no-significant-title-tokens') return { census: archive, note: `BWW roundup rejected (${v.rejectReason}): ${url}` };
    const rows = parseBwwRoundup(html, showId);
    if (!rows.length) return { census: archive, note: `BWW roundup parsed 0 reviews: ${url}` };
    const merged = unionCensus([{ source: 'archive', reviews: archive.entries }, { source: 'bww-roundup-live', reviews: rows }], { dropLegacyArchive: true });
    merged.sourcesPresent = [...archive.sourcesPresent, 'bww-roundup-live'];
    merged.bwwRoundupUrl = url;
    merged.roundupLinks = roundupLinksOf(html, url);
    return { census: merged, note: `archive + live BWW roundup (${rows.length} rows): ${url}` };
  } catch (e) {
    return { census: archive, note: `BWW roundup fetch failed: ${String(e.message || e).slice(0, 160)}` };
  }
}

module.exports = { buildPressNightCensus, withTimeout, roundupLinksOf };
