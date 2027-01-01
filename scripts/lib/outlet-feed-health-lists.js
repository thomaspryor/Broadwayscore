// The two summary lists of data/audit/outlet-feed-health.json, derived from its
// per-feed rows. Shared by the poller that writes the file and by the merge that
// joins two pollers' copies (merge-state-files.js, BRO-9632).
'use strict';

const OUTLET_ALIVE_DAYS = 30;
const FEED_FAIL_STREAK = 3;

function feedHealthLists(outlets, now) {
  const ids = Object.keys(outlets || {}).sort();
  // Feeds that errored (SERP fallback took over) while the outlet is alive: the
  // same silent gap, so listed beside stale[] (alive = review within aliveDays).
  // FEED_FAIL_STREAK consecutive runs, so one flaky fetch does not warn.
  const aliveCutoff = new Date(now - OUTLET_ALIVE_DAYS * 86400000).toISOString().slice(0, 10);
  return {
    stale: ids.filter((id) => outlets[id].stale),
    failing: ids.filter((id) => outlets[id].error && outlets[id].failStreak >= FEED_FAIL_STREAK && outlets[id].latestReviewDate && outlets[id].latestReviewDate >= aliveCutoff),
  };
}

/**
 * The host a feed's own links now sit on when the outlet is not registered there, else null.
 * A blog that moves keeps its old feed address working by redirect, so the feed looks healthy
 * while every new review is refused as a domain mismatch (The Verdict, Dec 2026, BRO-10427).
 * @param {Array<{url: string}>} items
 * @param {(url: string) => boolean} isRegistered
 */
function movedFeedHost(items, isRegistered) {
  const urls = (items || []).map((i) => i && i.url).filter((u) => /^https?:/.test(u || ''));
  if (urls.length === 0 || urls.some(isRegistered)) return null;
  try { return new URL(urls[0]).hostname.replace(/^www\./, ''); } catch { return null; }
}

/** `[{outletId, host}]` for every feed row carrying a moved host. */
function movedFeeds(outlets) {
  return Object.entries(outlets || {}).filter(([, h]) => h && h.movedHost).map(([outletId, h]) => ({ outletId, host: h.movedHost }));
}

/** movedFeeds() over the poller's saved snapshot in `auditDir`. */
function readMovedFeeds(auditDir) {
  return movedFeeds(JSON.parse(require('fs').readFileSync(require('path').join(auditDir, 'outlet-feed-health.json'), 'utf8')).outlets);
}

module.exports = { readMovedFeeds, movedFeedHost, movedFeeds, feedHealthLists, OUTLET_ALIVE_DAYS, FEED_FAIL_STREAK };
