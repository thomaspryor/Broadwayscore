'use strict';

// Compare the known ID with the URL without deriving metadata from the URL.
function listingUrl(url, id) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !['todaytix.com', 'www.todaytix.com'].includes(parsed.hostname)) return false;
    if (id != null) return new RegExp(`^/(?:nyc|london)/shows/${String(id)}(?:-|/|$)`).test(parsed.pathname);
    return /^\/(?:nyc|london)\/shows\/\d+(?:-|\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function findDeadTodayTixId(show, checkUrl) {
  if (!Number.isSafeInteger(show.todaytixId) || !listingUrl(show.todaytixUrl, show.todaytixId)) return null;
  const candidates = (show.ticketLinks || []).filter(link => link.platform === 'TodayTix' && listingUrl(link.url) && !listingUrl(link.url, show.todaytixId));
  if (!candidates.length) return null;
  const stored = await checkUrl(show.todaytixUrl);
  if (stored.status !== 404) return null;
  for (const link of candidates) {
    const candidate = await checkUrl(link.url);
    if (candidate.ok) return { showId: show.id, title: show.title, storedId: show.todaytixId, storedUrl: show.todaytixUrl, ticketUrl: link.url };
  }
  return null;
}
module.exports = { findDeadTodayTixId };
