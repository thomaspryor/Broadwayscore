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

module.exports = { feedHealthLists, OUTLET_ALIVE_DAYS, FEED_FAIL_STREAK };
