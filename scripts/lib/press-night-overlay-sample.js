'use strict';
// BRO-8474: what a reader sees is the static /data/shows/<id>.json PLUS the live-score overlay
// (BRO-7803: rebuild-fast publishes the payload to the public live-scores bucket about a minute
// before the Vercel deploy ships the same data). The press-night probe used to read only the static
// JSON, so a review readers saw at 5:55pm graded "live at 6:05pm" (fly-you-fools 2026-11-28, British
// Theatre Guide). This module reads the overlay and returns its reviews in decodeSlimShow's shape so
// the probe can fold them into the same sample. Best effort: any failure returns [] and the static
// sample stands alone, exactly as before.

const SCHEMA = 1;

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
function overlayReviews({ showId, kill, pointer, payload }) {
  try {
    if (!kill || kill.schema !== SCHEMA || kill.enabled !== true) return [];
    if (!pointer || pointer.schema !== SCHEMA || !pointer.shows) return [];
    const entry = pointer.shows[showId];
    if (!entry || typeof entry.v !== 'string') return [];
    if (!payload || payload.schema !== SCHEMA || payload.showId !== showId || payload.v !== entry.v) return [];
    if (payload.tombstone || !Array.isArray(payload.reviews)) return [];
    return payload.reviews.map(decodeOverlayReview);
  } catch (_e) {
    return [];
  }
}

/** Union by outlet|critic identity, static first (the overlay only ever adds). */
function mergeReviews(staticReviews, extra) {
  const key = (r) => `${String(r.outlet || 'unknown').toLowerCase()}|${String(r.critic || 'unknown').toLowerCase()}`;
  const seen = new Set(staticReviews.map(key));
  const out = staticReviews.slice();
  for (const r of extra) {
    const k = key(r);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

/** I/O wrapper. baseUrl = Supabase project URL; unset or any error -> []. */
async function fetchOverlayReviews(showId, baseUrl, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!baseUrl) return [];
  const root = `${String(baseUrl).replace(/\/$/, '')}/storage/v1/object/public/live-scores`;
  const get = async (p) => {
    const res = await fetchImpl(`${root}/${p}?t=${Date.now()}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  try {
    const [kill, pointer] = await Promise.all([get('kill.json'), get('p.json')]);
    const entry = pointer && pointer.shows && pointer.shows[showId];
    if (!entry || typeof entry.v !== 'string') return [];
    const payload = await get(`s/${showId}.${entry.v}.json`);
    return overlayReviews({ showId, kill, pointer, payload });
  } catch (_e) {
    return [];
  }
}

module.exports = { overlayReviews, mergeReviews, fetchOverlayReviews, decodeOverlayReview };
