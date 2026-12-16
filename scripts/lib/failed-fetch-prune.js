'use strict';
/**
 * failed-fetch-prune (BRO-9159): drop failed-fetches.json rows that a later successful fetch already superseded.
 *
 * Writers that heal a review file outside the collector (ingest-review-from-url, gap recovery, subscriber sessions)
 * never remove its ledger row, so the ledger keeps rows for files whose text was fetched AFTER the last failure
 * (2361 of 8189 on 2026-12-13, 1866 of them on complete reviews).
 *
 * Scope is deliberately the complete tier only: a complete file is never re-fetched on its failure count
 * (collect-review-texts.js skips it), so dropping its row does not change retry, abandonment or paid-fetch decisions.
 * Accepted edge: a complete file forced back through the gate (garbage text, corrected URL, dateless retry) restarts its
 * failure count, which is intended because the old failures predate the text now on file.
 * Rows on truncated/invalid/stub files are kept: their failureCount still feeds the retry and abandon gates.
 * Rows whose url differs from the file's current url are kept too (the failure is about another route).
 * Rows whose review file is gone, unreadable or lacks timestamps are kept (positive evidence only).
 */
const { failureSupersededByFetch } = require('./incomplete-reason');
const { normalizeUrl } = require('./url-utils');

const urlKey = (u) => (/^https?:\/\//i.test(String(u || '')) ? normalizeUrl(String(u)) : '');

/** reviewId is `<showId>/<file>.json`; `readReview(reviewId)` returns the parsed review or null. */
function splitSupersededFailures(entries, readReview) {
  const kept = [];
  const removed = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    let drop = false;
    const id = e && (e.reviewId || (e.showId && e.file ? `${e.showId}/${e.file}` : null));
    if (id) {
      const review = readReview(id);
      // A later fetch only supersedes a failure of the SAME url: text from another source says nothing about this route.
      const sameUrl = !!urlKey(e.url) && urlKey(e.url) === urlKey(review && review.url);
      drop = !!review && review.contentTier === 'complete' && sameUrl && failureSupersededByFetch(review, e);
    }
    (drop ? removed : kept).push(e);
  }
  return { kept, removed };
}

/**
 * Write the ledger atomically (temp file in the same dir, then rename) so an interrupted or failed write
 * leaves the original file intact. `fsImpl` is injectable for the failure test.
 */
function writeLedgerAtomic(file, rows, fsImpl = require('fs'), { trailingNewline = false } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fsImpl.writeFileSync(tmp, JSON.stringify(rows, null, 2) + (trailingNewline ? '\n' : ''));
    fsImpl.renameSync(tmp, file);
  } catch (err) {
    try { fsImpl.unlinkSync(tmp); } catch { /* temp may not exist */ }
    throw err;
  }
}

module.exports = { splitSupersededFailures, writeLedgerAtomic };
