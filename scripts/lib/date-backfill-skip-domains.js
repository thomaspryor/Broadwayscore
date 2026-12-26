/**
 * Domains the date backfill never fetches (shared with audit-early-unmarked-publish-dates.js so the
 * audit counts only what the sweep can actually reach).
 */
const SKIP_DOMAINS = new Set([
  'cititour.com',        // 216 undated, 0% date rate, custom CMS with no metadata
  'nytheatre.com',       // 11 undated, 0% date rate, defunct
  'stagedoor.com',       // aggregator excerpts, not original articles
  // lightingandsoundamerica.com left this list 2026-12-26 (BRO-9312): its http pages fetch free and print
  // "(8 June 2026)", which html-publish-date.js reads. 89 of its reviews sat undated behind the skip.
]);

module.exports = { SKIP_DOMAINS };
