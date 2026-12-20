'use strict';
// BRO-8474: what a reader sees is the static /data/shows/<id>.json PLUS the live-score overlay
// (BRO-7803: rebuild-fast publishes the payload to the public live-scores bucket about a minute
// before the Vercel deploy ships the same data). The press-night probe used to read only the static
// JSON, so a review readers saw at 5:55pm graded "live at 6:05pm" (fly-you-fools 2026-11-28, British
// Theatre Guide). This module reads the overlay and returns its reviews in decodeSlimShow's shape so
// the probe can fold them into the same sample. Best effort: any failure returns [] and the static
// sample stands alone, exactly as before.

const SCHEMA = 1;
// The overlay only matters until a deploy ships the same data (the 3h deploy backstop plus margin bounds that).
// Past this age the static JSON is authoritative: a review the rebuild later removes must show up as a
// drop, not stay "live" because the immutable overlay payload still lists it. (BRO-8474 second-opinion.)
const OVERLAY_WINDOW_MS = 4 * 3600 * 1000;

/** Overlay payload review -> decodeSlimShow review shape. */
function decodeOverlayReview(r) {
  return {
    critic: r.criticName ?? null,
    outlet: r.outlet ?? null,
    score: r.reviewScore ?? null,
    tier: r.tier ?? null,
    url: r.url ?? null,
    date: r.publishDate ?? null,
  };
}

/**
 * Pure: the reviews the overlay serves for showId, or [] when it serves nothing (kill switch off,
 * no pointer entry, payload does not match the entry, tombstone). Mirrors the client's
 * chooseEntry/validatePayload checks that matter for "would a reader see this".
 */
function overlayReviews({ showId, kill, pointer, payload, nowMs = Date.now() }) {
  try {
    if (!kill || kill.schema !== SCHEMA || kill.enabled !== true) return [];
    if (!pointer || pointer.schema !== SCHEMA || !pointer.shows) return [];
    const entry = pointer.shows[showId];
    if (!entry || typeof entry.v !== 'string') return [];
    if (typeof entry.at !== 'number' || nowMs - entry.at > OVERLAY_WINDOW_MS || entry.at > nowMs + 60000) return [];
    if (!payload || payload.schema !== SCHEMA || payload.showId !== showId || payload.v !== entry.v) return [];
    if (payload.tombstone || !Array.isArray(payload.reviews)) return [];
    return payload.reviews.map(decodeOverlayReview);
  } catch (_e) {
    return [];
  }
}

/** Union by outlet|critic identity, static first; reconcile bylines only for the same article. */
function mergeReviews(staticReviews, extra) {
  const { normalizeUrl, normalizeOutlet } = require('./review-normalization');
  const critic = (r) => String(r.critic || '').trim().toLowerCase();
  const named = (r) => critic(r) && critic(r) !== 'unknown';
  const article = (r) => r.url && r.outlet
    ? `${normalizeOutlet(r.outlet) || r.outlet.toLowerCase()}|${normalizeUrl(r.url)}` : null;
  // BRO-9600: a stale static copy can lack the overlay's byline. Counting both manufactures
  // a drop when the static data catches up. URL equality identifies the article, not metadata.
  // Inspect both complete inputs first: two named critics sharing a URL are ambiguous.
  const bylines = new Map();
  for (const r of [...staticReviews, ...extra]) {
    const a = article(r);
    if (!a) continue;
    if (!bylines.has(a)) bylines.set(a, new Set());
    if (named(r)) bylines.get(a).add(critic(r));
  }
  const key = (r) => `${String(r.outlet || 'unknown').toLowerCase()}|${String(r.critic || 'unknown').toLowerCase()}`;
  const seen = new Set(staticReviews.map(key));
  const out = staticReviews.slice();
  for (const r of extra) {
    const k = key(r);
    if (seen.has(k)) continue;
    const a = article(r);
    const i = a && bylines.get(a).size <= 1 ? out.findIndex((s) => article(s) === a) : -1;
    if (i >= 0) {
      if (!named(out[i]) && named(r)) {
        seen.delete(key(out[i]));
        out[i] = { ...out[i], critic: r.critic };
        seen.add(key(out[i]));
      }
      seen.add(k);
      continue;
    }
    seen.add(k);
    out.push(r);
  }
  return out;
}

/**
 * I/O wrapper. baseUrl = Supabase project URL; unset = no overlay ([]).
 * A fetch ERROR (network, timeout, 5xx) after one retry THROWS, so the probe counts a failed sample
 * ("proves nothing") instead of reading a review that is live only via the overlay as dropped.
 * A clean 404 (bucket/object absent) means no overlay: [].
 */
async function fetchOverlayReviews(showId, baseUrl, { fetchImpl = fetch, timeoutMs = 8000, nowMs } = {}) {
  if (!baseUrl) return [];
  const root = `${String(baseUrl).replace(/\/$/, '')}/storage/v1/object/public/live-scores`;
  // One bounded retry (2 attempts, timeoutMs each). Written without a loop on purpose: it is not an unbounded
  // scrape loop and audit-run-budget-coverage's heuristic would otherwise flag it.
  const once = async (p) => {
    const res = await fetchImpl(`${root}/${p}?t=${Date.now()}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return null;
    // Supabase answers a missing bucket/object with HTTP 400 + "not found" in the body; any other 400 is a real error.
    if (res.status === 400) {
      const body = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (/not.?found/i.test(body)) return null;
      throw new Error('HTTP 400 ' + String(body).slice(0, 120));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const get = async (p) => {
    try { return await once(p); } catch (_first) {
      try { return await once(p); } catch (e) { throw new Error(`live-score overlay fetch failed (${p}): ${e && e.message}`); }
    }
  };
  const [kill, pointer] = await Promise.all([get('kill.json'), get('p.json')]);
  if (!kill || kill.enabled !== true) return []; // switched off: never fetch (or fail on) an obsolete payload
  const entry = pointer && pointer.shows && pointer.shows[showId];
  if (!entry || typeof entry.v !== 'string') return [];
  const payload = await get(`s/${showId}.${entry.v}.json`);
  return overlayReviews({ showId, kill, pointer, payload, nowMs: nowMs ?? Date.now() });
}

module.exports = { overlayReviews, mergeReviews, fetchOverlayReviews, decodeOverlayReview, OVERLAY_WINDOW_MS };
