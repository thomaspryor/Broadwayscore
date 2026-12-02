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
  // A page addressed by its query (result.asp?src=...) must keep it; an added tracking query is fine.
  return host(a) === host(b) && path(a) === path(b) && (!a.search || a.search === b.search);
}

// A redirect to a consent, captcha or login page is a wall in front of this machine, not a moved section.
// Matched per path segment or query, so a real move to /georgia/theater/ is not mistaken for a geo wall.
const WALL_PATH = /(^|\/)(consent|captcha|challenge|robots?|login|signin|sign-in|subscribe|paywall|geo|geoblock|gdpr|privacy|cookies?)(\.[a-z]+)?(\/|\?|$)/i;

/**
 * One source's answer: {url, ok, status, movedTo?, error?}. `moved` means the page lives somewhere else now.
 * `strict` sources are the ones the lane fetches directOnly (section pages, extra feeds): fetchPage refuses a
 * redirect to another path there, so a move is fatal. Other feeds go through the fallback chain, which follows
 * redirects, so a 3xx there is only noted.
 */
function classifyProbe(url, { status, location, error, strict = true } = {}) {
  if (error) return { url, ok: false, kind: 'error', error: String(error) };
  if (status >= 300 && status < 400) {
    if (!location) return { url, ok: false, kind: 'redirect-unknown', status, movedTo: null };
    const to = new URL(location, url).toString();
    if (sameAddress(url, to)) return { url, ok: true, status, movedTo: to };
    if (!strict) return { url, ok: true, status, movedTo: to, followed: true };
    if (WALL_PATH.test(new URL(to).pathname + new URL(to).search) || new URL(to).hostname.replace(/^www\./, '') !== new URL(url).hostname.replace(/^www\./, '')) {
      return { url, ok: false, kind: 'redirect-unknown', status, movedTo: to };
    }
    return { url, ok: false, kind: 'moved', status, movedTo: to };
  }
  if (status === 404 || status === 410) return { url, ok: false, kind: 'gone', status };
  // 403/429/5xx: often a bot wall or a blip from this machine; the night's own source-health log judges those.
  if (status >= 400) return { url, ok: true, status, blocked: true };
  return { url, ok: true, status };
}

const PROBE_UA = 'BroadwayScorecard/1.0'; // the lane's direct-fetch UA (scraper.js DIRECT_USER_AGENT)
const PLAIN_UA = 'curl/8.5.0';

async function probeOnce(fetchImpl, url, ua, timeoutMs, strict) {
  const res = await fetchImpl(url, { redirect: 'manual', headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(timeoutMs) });
  try { if (res.body && res.body.cancel) await res.body.cancel(); } catch { /* the status is all we need */ }
  return { status: res.status, location: res.headers && res.headers.get ? res.headers.get('location') : null, strict };
}

/** The show's section pages and feeds, each probed once. fetchImpl(url, {redirect:'manual'}) -> Response-like. */
async function probeLaneSources(show, { fetchImpl = fetch, timeoutMs = 15000, concurrency = 8 } = {}) {
  const strictByUrl = new Map();
  for (const o of laneSources.laneSectionIndexes(show)) strictByUrl.set(o.indexUrl, true);
  for (const f of laneSources.laneFeeds(show)) strictByUrl.set(f.url, strictByUrl.get(f.url) || !!f.directOnly);
  const urls = [...strictByUrl.keys()];
  const out = [];
  let i = 0;
  const worker = async () => {
    while (i < urls.length) {
      const url = urls[i++];
      try {
        let r = classifyProbe(url, await probeOnce(fetchImpl, url, PROBE_UA, timeoutMs, strictByUrl.get(url)));
        // A bot wall (403/429) to our UA hides whether the page moved: ask again as a plain client so a move
        // behind the wall still shows. The wall itself stays a note (the night falls back to the chain).
        if (r.blocked) {
          const again = classifyProbe(url, await probeOnce(fetchImpl, url, PLAIN_UA, timeoutMs, strictByUrl.get(url)));
          r = again.ok ? { ...r, recheck: again.status } : { ...again, blockedFirst: r.status };
        }
        out.push(r);
      } catch (e) { out.push(classifyProbe(url, { error: e && e.message })); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out.sort((a, b) => a.url.localeCompare(b.url));
}

module.exports = { sameAddress, classifyProbe, probeLaneSources };
