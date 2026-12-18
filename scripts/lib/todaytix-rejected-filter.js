'use strict';

// BRO-8666: the image fetcher matched a row to a TodayTix listing by title and never read the
// row's todaytixRejectedIds, so the Palladium Cinderella panto kept getting the Lyric Hammersmith
// panto's listing (46954) after a plan had rejected it. Every catalogue match goes through this.
function dropRejectedTodayTixMatch(apiData, show) {
  if (!apiData || !show || !Array.isArray(show.todaytixRejectedIds)) return apiData || null;
  const rejected = new Set(show.todaytixRejectedIds.map(String));
  return rejected.has(String(apiData.id)) ? null : apiData;
}

module.exports = { dropRejectedTodayTixMatch };
