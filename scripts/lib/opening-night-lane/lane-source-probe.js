'use strict';
// BRO-8680: a lane source that moved is found before the night, not during it. On 2026-12-01 (Inter Alia) the Chicago
// Tribune section page /entertainment/theater/ redirected to /things-to-do/theater/; the lane fetches section pages
// directOnly, so fetchPage refused all 97 reads as "Direct fetch returned wrong page" and the source was dark all night.
// check-opening-night-readiness.js runs probeLaneSources() for the show: one GET per page/feed, redirects not followed.
const laneSources = require('./lane-sources');

/** A redirect the lane's direct fetch accepts: same path give or take a trailing slash, host give or take "www.". */
function sameAddress(requested, location) {
  let a; let b;
  try { a = new URL(requested); b = new URL(location, requested); } catch { return false; }
  const host = (u) => u.hostname.replace(/^www\./, '');
  const path = (u) => u.pathname.replace(/\/+$/, '') || '/';
  return host(a) === host(b) && path(a) === path(b);
}

/** One source's answer: {url, ok, status, movedTo?, error?}. `moved` means the page lives somewhere else now. */
function classifyProbe(url, { status, location, error } = {}) {
  if (error) return { url, ok: false, kind: 'error', error: String(error) };
  if (status >= 300 && status < 400) {
    if (!location) return { url, ok: false, kind: 'moved', status, movedTo: null };
    const to = new URL(location, url).toString();
    return sameAddress(url, to) ? { url, ok: true, status, movedTo: to } : { url, ok: false, kind: 'moved', status, movedTo: to };
  }
  if (status === 404 || status === 410) return { url, ok: false, kind: 'gone', status };
  // 403/429/5xx: often a bot wall or a blip from this machine; the night's own source-health log judges those.
  if (status >= 400) return { url, ok: true, status, blocked: true };
  return { url, ok: true, status };
}

/** The show's section pages and feeds, each probed once. fetchImpl(url, {redirect:'manual'}) -> Response-like. */
async function probeLaneSources(show, { fetchImpl = fetch, timeoutMs = 15000, concurrency = 8 } = {}) {
  const urls = [...new Set([
    ...laneSources.laneSectionIndexes(show).map((o) => o.indexUrl),
    ...laneSources.laneFeeds(show).map((f) => f.url),
  ])];
  const out = [];
  let i = 0;
  const worker = async () => {
    while (i < urls.length) {
      const url = urls[i++];
      try {
        const res = await fetchImpl(url, { redirect: 'manual', headers: { 'User-Agent': 'BroadwayScorecard/1.0' }, signal: AbortSignal.timeout(timeoutMs) });
        out.push(classifyProbe(url, { status: res.status, location: res.headers && res.headers.get ? res.headers.get('location') : null }));
      } catch (e) { out.push(classifyProbe(url, { error: e && e.message })); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out.sort((a, b) => a.url.localeCompare(b.url));
}

module.exports = { sameAddress, classifyProbe, probeLaneSources };
