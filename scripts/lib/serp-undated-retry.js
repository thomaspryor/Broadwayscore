'use strict';
// When does a SERP review search with no hit get one more try without the
// Google date filter? (BRO-10112, pure so it is testable.)
//
// Google drops pages it cannot date from a date-filtered search, then ignores
// site: and answers off-domain. Measured 2027-01-01 on the eight census URLs in
// data/pending-fixes/bro-10020*.json: the dated search found one (Dikanka), the
// undated one four more (Exeunt 1, Stage and Cinema 1, Off-Off-Online 2).
// Google does not list Front Row Center's page either way; scrape-wp-theater-blogs.js
// reads that site directly. The retry keeps the site:, title and year terms.
// Spend: one extra query per listed outlet per off-Broadway show each time the
// search misses the cache (empties are cached 24h; press-night empties 45 min
// to 2.5h; an off-domain answer is re-asked once).
//
// Without the window the guards against another production are weak, so the
// off-Broadway retry also needs: the run has started (no review of it exists
// before that), no other show shares the title, and the caller did not set its
// own date window (the opening-night poller's 14 days), and the show declares no
// earlier run. SERP_UNDATED_RETRY_DISABLED=1 turns the off-Broadway retry off.
const DATE_FILTER_BLIND_OUTLETS = Object.freeze(['exeunt-magazine', 'stageandcinema', 'off-off-online']);
const THREE_YEARS_MS = 3 * 365 * 24 * 3600 * 1000;

function shouldRetryUndated({ outletId, category, closingDate, startDate, hasDateRange, callerDateRange = false, hasSameTitleShow = false, hasPriorRuns = false, env = process.env, now = Date.now() }) {
  if (!hasDateRange) return false;
  // Shows closed over 3 years ago: every outlet (date filter unreliable for old articles).
  if (closingDate && now - new Date(closingDate).getTime() > THREE_YEARS_MS) return true;
  if (env.SERP_UNDATED_RETRY_DISABLED === '1') return false;
  if (callerDateRange || hasSameTitleShow || hasPriorRuns) return false;
  if (!startDate || !(new Date(startDate).getTime() <= now)) return false;
  return category === 'off-broadway' && DATE_FILTER_BLIND_OUTLETS.includes(String(outletId || '').toLowerCase());
}

module.exports = { shouldRetryUndated, DATE_FILTER_BLIND_OUTLETS };
