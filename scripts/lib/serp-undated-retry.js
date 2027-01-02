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
const { foldDiacritics } = require('./title-match');

const DATE_FILTER_BLIND_OUTLETS = Object.freeze(['exeunt-magazine', 'stageandcinema', 'off-off-online']);
const THREE_YEARS_MS = 3 * 365 * 24 * 3600 * 1000;

const closedLongAgo = (closingDate, now) => !!closingDate && now - new Date(closingDate).getTime() > THREE_YEARS_MS;

// With no date filter an earlier staging of the title can answer (one we hold no
// show for). Its URL year gives it away: before the year ahead of the opening.
// Long-closed shows keep the matcher's own, wider year rule.
function isEarlierStagingUrl({ urlYear, openingYear, closingDate, now = Date.now() }) {
  if (!urlYear || !openingYear || closedLongAgo(closingDate, now)) return false;
  return urlYear < Number(openingYear) - 1;
}

function shouldRetryUndated({ outletId, category, closingDate, startDate, hasDateRange, callerDateRange = false, hasSameTitleShow = false, hasPriorRuns = false, env = process.env, now = Date.now() }) {
  if (!hasDateRange) return false;
  // Shows closed over 3 years ago: every outlet (date filter unreliable for old articles).
  if (closedLongAgo(closingDate, now)) return true;
  if (env.SERP_UNDATED_RETRY_DISABLED === '1') return false;
  if (callerDateRange || hasSameTitleShow || hasPriorRuns) return false;
  if (!startDate || !(new Date(startDate).getTime() <= now)) return false;
  return category === 'off-broadway' && DATE_FILTER_BLIND_OUTLETS.includes(String(outletId || '').toLowerCase());
}

const words = (v) => ` ${foldDiacritics(String(v || '')).toLowerCase().replace(/&/g, ' and ').replace(/[‘’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;

// BRO-10471: an on-site page that does not name the show (an Exeunt photo page,
// an unrelated Stage and Cinema listing) is not an answer, and must not stop the
// undated retry. Title, link or snippet may carry the name; a leading article may
// be dropped. With no usable title nothing is removed.
function resultsNamingShow(results, titles) {
  // Headlines often keep only the part before a comma or colon ("The Door Slams").
  const heads = (titles || []).map((t) => String(t || '').split(/[:,(–—]| - /)[0]).filter((h) => words(h).trim().split(' ').length > 1);
  const names = [...(titles || []), ...heads].map((t) => words(t).trim().replace(/^(the|a|an) /, '')).filter(Boolean);
  if (!names.length) return results;
  return (results || []).filter((r) => {
    const url = String(r.url || r.link || '');
    if (/\/attachment\/|\/tag\/|\/category\/|\/search\?/i.test(url)) return false;
    const hay = words(`${r.title || ''} ${url} ${r.description || r.snippet || ''}`);
    return names.some((n) => hay.includes(` ${n} `));
  });
}

module.exports = { resultsNamingShow, shouldRetryUndated, isEarlierStagingUrl, DATE_FILTER_BLIND_OUTLETS };
