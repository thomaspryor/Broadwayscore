'use strict';

const { parseBreadcrumb, matchHiddenRow, settleShowArms } = require('./census-hidden-match');

// A successful provider response may still omit most of its links.
function hiddenQueryStatus(status, rows) {
  return { ...status, hidden: rows.length };
}

// Search only configured outlets, once per outlet per show. Never turn a
// breadcrumb into a URL: a result must be returned by the outlet itself and
// match both the hidden row and the ordinary census acceptance gate.
async function discoverHiddenReviews(rows, knownUrls, { show, resolveOutlet, endpoints, search, accept, maxSearches = 3 }) {
  const known = [...knownUrls].filter(Boolean);
  const year = Number(String(show.openingDate || '').slice(0, 4)) || null;
  const unknown = settleShowArms({ disk: known.map(url => ({ url })), arms: [{ urls: [], hidden: rows }], showTitle: show.title, showYear: year }).arms[0].hiddenUnknown;
  const groups = new Map();
  for (const row of unknown) {
    const crumb = parseBreadcrumb(row.displayed_link);
    if (!crumb) continue;
    const outlet = resolveOutlet(`https://${crumb.host}/`);
    const id = outlet && outlet.outletId;
    const ep = endpoints[id];
    // Telegraph's curated review index is a single SSR page. Other custom
    // adapters may fan out into paid calls and are not used in this lane.
    if (!ep || ep.requiresJs || (ep.fetchAndParse && id !== 'telegraph')) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  const urls = new Set();
  let searched = 0;
  for (const [id, candidates] of groups) {
    if (searched >= maxSearches) break;
    searched++;
    let results;
    try { results = await search(id, show.title, { show, openingDate: show.openingDate, market: /west-end/.test(show.category || '') ? 'west-end' : 'broadway', skipJs: true }); } catch { continue; }
    for (const row of candidates) {
      const hit = matchHiddenRow(row, (results || []).map(r => r.url).filter(Boolean), { showTitle: show.title, showYear: year });
      if (!hit) continue;
      const url = accept({ link: hit, title: row.title, snippet: row.snippet || '' });
      if (url) urls.add(url);
    }
  }
  return { urls: [...urls], searched };
}
module.exports = { discoverHiddenReviews, hiddenQueryStatus };
