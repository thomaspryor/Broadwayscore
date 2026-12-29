#!/usr/bin/env node
'use strict';
/**
 * Correct review publishDates that were stored one day LATE because a UTC timestamp was
 * truncated instead of converted to the publisher's local calendar date (BRO-5499; fixed at
 * source in lib/local-date.js).
 *
 * Evidence required, per file: the article URL carries a /YYYY/MM/DD/ permalink (a CMS writes
 * the post's local date there) AND the stored publishDate is exactly that date + 1 day AND the file
 * came from a collector that stamps UTC-truncated timestamps (UTC_STAMPING_SOURCES). Skips
 * files with a human-verified dateSource, _locked records, and anything else. Writes
 * publishDate, dateSource 'permalink-corrected-utc-shift' and publishDateWas.
 *
 *   node scripts/fix-utc-shifted-publish-dates.js [--show=ID] [--since=YYYY-MM-DD] [--apply] [--strict] [--alert]
 *
 * --alert files/refreshes one worker card via owner-alert-router and clears it when clean
 * (BRO-7182; whole-corpus dry runs only, never with --show/--since/--apply).
 *
 * --since limits to files whose stored publishDate is on/after that date (default: all).
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RT = path.join(ROOT, 'data', 'review-texts');
const SKIP_SOURCES = new Set(['human-page-verified', 'human', 'manual']);
// Only collectors that stamp a UTC-truncated page/feed/roundup timestamp. Aggregator-supplied dates (Show
// Score, DTLI, NYC Theatre, BWW /reviews/, WestEndTheatre) and legacy rows may be print dates entered by
// hand; they are left alone.
const UTC_STAMPING_SOURCES = new Set([
  'rss-discovery', 'outlet-listing-poller', 'opening-night-discovery', 'google-news-rss', 'submit-review-form',
  'serp-discovery', 'outlet-serp-discovery', 'broad-web-serp', 'web-search', 'bww-roundup', 'playbill-verdict',
]);
const DAY = 86400000;
// From this day the page readers convert a timestamp to the publisher's own calendar day (lib/local-date.js, BRO-5499),
// so a page date on a file created since then is the page's printed day, not a truncated UTC stamp. The file's creation,
// because a later refetch moves textFetchedAt but keeps an old page date.
// BRO-9922: every page-read source counts, not a hand-kept list of two; backfill-review-dates.js writes html-direct, -paid, -cookies.
const { isPageDateSource } = require('./lib/publish-date-provenance');
const isPageRead = (src) => isPageDateSource(src) || /^html-archive/.test(String(src || ''));
const LOCAL_DAY_READER_SINCE = '2026-10-17';
// 'html-direct' was first written on 2026-11-10 (BRO-7272), after the reader was fixed, so it needs no other proof of when it was read.
const READ_SINCE_FIX_SOURCES = new Set(['html-direct']);
/** The day came from the timezone-aware page reader. ingest-review-from-url.js (fetchMethod url-ingest) uses it but stores no dateSource. */
const dayReadOffPage = (rec) => isPageRead(rec.dateSource) || (!rec.dateSource && rec.fetchMethod === 'url-ingest');
/** The page was read by the fixed reader: dateReadAt (every page-date writer stamps it) says when, else the file's own creation bounds it. */
const readSinceFix = (rec) => READ_SINCE_FIX_SOURCES.has(rec.dateSource) || String(rec.dateReadAt || rec.firstSeenAt || '') >= LOCAL_DAY_READER_SINCE;

/** Pure: the corrected date for one review record, or null when the evidence is not there. */
function utcShiftCorrection(rec) {
  if (!rec || rec._locked) return null;
  const pub = String(rec.publishDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const url = String(rec.url || '').match(/\/(20\d{2})\/(\d{2})\/(\d{2})\//);
  if (!pub || !url) return null;
  if (SKIP_SOURCES.has(rec.dateSource) || rec.humanReviewedDate === true) return null;
  // BRO-7565: Stage and Cinema pages carry a UTC stamp whichever tool ingested them (88 ingest-urls files, West Coast and other US regional posts).
  const sc = rec.source === 'ingest-urls' && /^https?:\/\/(?:[^/]+\.)?stageandcinema\.com\//i.test(String(rec.url || ''));
  if (!UTC_STAMPING_SOURCES.has(rec.source) && !sc) return null;
  // BRO-9922: the Globe, the Post and NY1 file some posts under the day before the date they print.
  if (dayReadOffPage(rec) && readSinceFix(rec)) return null;
  // A record a plan already edited (approvedFixes) carries a human decision.
  if (Array.isArray(rec.approvedFixes) && rec.approvedFixes.length) return null;
  // BRO-7565: NPR permalinks carry the broadcast/air date, not the post date; the page's own datePublished (explicit -04:00 offset) is the publish day.
  if (/^https?:\/\/(?:[^/]+\.)?npr\.org\//i.test(String(rec.url || ''))) return null;
  const p = Date.UTC(+pub[1], +pub[2] - 1, +pub[3]);
  const u = Date.UTC(+url[1], +url[2] - 1, +url[3]);
  if (Number.isNaN(u) || +url[2] < 1 || +url[2] > 12 || +url[3] < 1 || +url[3] > 31) return null;
  if (p - u !== DAY) return null;
  return `${url[1]}-${url[2]}-${url[3]}`;
}

async function main() {
  require('./lib/cli-help').exitOnHelp(module);
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const only = (args.find((a) => a.startsWith('--show=')) || '').slice(7) || null;
  const since = (args.find((a) => a.startsWith('--since=')) || '').slice(8) || null;
  let changed = 0;
  let scanned = 0;
  const found = [];
  const bySource = {};
  for (const sd of fs.readdirSync(RT)) {
    if (only && sd !== only) continue;
    const dir = path.join(RT, sd);
    let st; try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(dir, f);
      let rec; try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      scanned++;
      if (since && String(rec.publishDate || '') < since) continue;
      const fixed = utcShiftCorrection(rec);
      if (!fixed) continue;
      changed++;
      found.push({ file: `${sd}/${f}`, publishDate: rec.publishDate, corrected: fixed, source: rec.source || '?' });
      bySource[rec.source || '?'] = (bySource[rec.source || '?'] || 0) + 1;
      if (!apply) continue;
      rec.publishDateWas = rec.publishDate;
      rec.publishDate = fixed;
      rec.dateSource = 'permalink-corrected-utc-shift';
      fs.writeFileSync(file, JSON.stringify(rec, null, 2) + '\n');
    }
  }
  console.log(`[fix-utc-shifted-publish-dates] ${changed} files ${apply ? 'CORRECTED' : '(dry run, use --apply)'}`);
  console.log(JSON.stringify(bySource));
  // --strict (CI audit): exit 1 while any file still carries a UTC-shifted date.
  const failing = args.includes('--strict') && !apply && changed > 0;
  if (args.includes('--alert') && !apply && !only && !since) {
    const { decideUtcShiftAlert } = require('./lib/strict-audit-alerts');
    const { routeAuditDecisions } = require('./lib/audit-alert');
    const decisions = decideUtcShiftAlert({ scanned, found });
    if (!decisions.length) console.log('[fix-utc-shifted-publish-dates] --alert skipped: no review files scanned');
    await routeAuditDecisions(decisions, 'fix-utc-shifted-publish-dates');
  }
  if (failing) process.exitCode = 1;
}

module.exports = { utcShiftCorrection };
if (require.main === module) {
  main().catch((err) => { console.error(err); process.exitCode = 3; });
}
