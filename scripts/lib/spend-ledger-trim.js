'use strict';
/**
 * spend-ledger-trim.js — the size limits of data/audit/scraper-spend-ledger.jsonl
 * and the one trim that enforces them (BRO-10088).
 *
 * Three writers can change the committed file's size, and all of them must end
 * under the same limits: provider-telemetry.js (every append),
 * merge-scraper-spend-ledger.js (the push path's union merge, which puts back
 * the rows the append just trimmed) and scraper-spend-local-flush.js (the Mac
 * publish). Until BRO-10088 only the first one trimmed, so the file grew to
 * 88MB on 2026-12-27 against GitHub's 100MiB push rejection.
 *
 * No fs, git or network access here: core-data-merge-registry.js loads this,
 * and scripts on the safe-form allowlist load that registry
 * (safe-form-allowlist.test.mjs fails if a write creeps in).
 */

// ~2-3 days at 2026-09 volume (15-20K rows/day).
const MAX_LEDGER_LINES = 45000;
// BRO-4936: a line cap alone is not a time guarantee. 2026-10-09 logged ~48K
// rows, so before the next day's check-provider-spend.js reconciliation ran
// the 45K cap had already eaten that day's first ~15h and Bright Data read 58%
// attributed (79/75/58% on 10-07..10-09) though every call had been logged.
// The check counts yesterday's UTC day, and SB/SD credits since the previous
// reconciliation's capturedAt, which after one skipped run is two days back.
// So rows since 00:00Z the day before yesterday are kept past MAX_LEDGER_LINES,
// up to this ceiling and the byte cap below. Do not cut it below 3 x peak-day
// rows to chase GitHub's 50MB warning: that drops rows check-provider-spend.js
// still counts.
const HARD_MAX_LEDGER_LINES = 150000;
// BRO-10088: the limit that matters to GitHub is bytes, and rows grow (385
// bytes in 2026-11, 513 in 2026-12), so a line ceiling silently became ~77MB.
// 75MB leaves 29MB below the 100MiB rejection for the paths that union without
// a trim (git's own merge=union in a rebase); the next append or push-path
// merge brings the file back. At the 2026-12-26 peak (89K rows) it holds ~2
// days of rows as provider-telemetry.js now writes them.
const MAX_LEDGER_BYTES = 75 * 1000 * 1000;

const tsKey = (l) => (l.startsWith('{"ts":"') ? l.slice(7, 31) : '');
const lineBytes = (l) => Buffer.byteLength(l) + 1; // + newline

/** 00:00Z `days` days before `now`, ISO. */
function utcMidnightDaysAgo(days, now) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days)).toISOString();
}

/** Pure: file size of these ledger lines once written. */
function ledgerBytes(lines) {
  let n = 0;
  for (const l of lines) n += lineBytes(l);
  return n;
}

let _warned = false;
/** Rows of yesterday (UTC) are what the next daily spend check counts; losing them must be loud. */
function warnWindowCut(oldestKept, now) {
  if (_warned) return;
  _warned = true;
  // stderr: push-via-git-api-merge.js's stdout is the merged file itself.
  console.error(`::warning::scraper-spend ledger is at its size limit and now starts at ${oldestKept || 'an undated row'}, after ${utcMidnightDaysAgo(1, now)}: the daily spend check may undercount (scripts/lib/spend-ledger-trim.js)`);
}

/**
 * Pure (bar one stderr warning): keep the newest `max` ledger lines BY
 * TIMESTAMP. The file is merge=union in .gitattributes, so after concurrent CI
 * pushes it is not in time order (2026-09-29: line 0 was from that day, 09-19
 * rows sat ~24K lines down). Slicing off the first lines therefore deleted
 * recent rows and cut provider attribution. Every row is written as
 * JSON.stringify({ ts, ... }), so the leading `{"ts":"<ISO>"` prefix sorts
 * chronologically without a parse; a line without that prefix sorts first and
 * is dropped before any real row. Returns `lines` itself when nothing is over
 * a limit.
 */
function trimLedgerLines(lines, max = MAX_LEDGER_LINES, now = new Date(), hardMax = HARD_MAX_LEDGER_LINES, maxBytes = MAX_LEDGER_BYTES) {
  if (lines.length <= max && ledgerBytes(lines) <= maxBytes) return lines;
  // Exact-line dedupe (full record is the identity, as in
  // merge-scraper-spend-ledger.js): the re-sort moves blocks, and a concurrent
  // merge=union can then keep both copies of a moved block.
  const sorted = [...new Set(lines)]
    .map((l, i) => [tsKey(l), i, l])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  // Keep every row since 00:00Z the day before yesterday (what
  // check-provider-spend.js may still have to count), at least `max` rows, at
  // most `hardMax` rows and `maxBytes` bytes.
  const keepFrom = utcMidnightDaysAgo(2, now);
  let firstRecent = sorted.length;
  while (firstRecent > 0 && sorted[firstRecent - 1][0] >= keepFrom) firstRecent--;
  const keep = Math.min(Math.max(max, sorted.length - firstRecent), hardMax);
  const floor = Math.max(0, sorted.length - keep);
  let start = sorted.length;
  let bytes = 0;
  while (start > floor) {
    bytes += lineBytes(sorted[start - 1][2]);
    if (bytes > maxBytes) break;
    start--;
  }
  if (start > 0 && sorted[start - 1][0] > utcMidnightDaysAgo(1, now)) warnWindowCut(sorted[start] && sorted[start][0], now);
  return sorted.slice(start).map((e) => e[2]);
}

module.exports = { MAX_LEDGER_LINES, HARD_MAX_LEDGER_LINES, MAX_LEDGER_BYTES, ledgerBytes, trimLedgerLines };
