'use strict';

// Stages 2 to 4 of the review-count check, split from review-count-probe.js (which re-exports them)
// so src/app/api/health/drift can load them alone. The probe also loads review-guards.js and about
// 300 modules behind it; some name data/reviews.json and data/shows.json, so the build shipped both
// originals (65 MB) with that page and every deploy failed on 2026-12-27 (BRO-10023).
// Keep this file free of local requires: tests/unit/trace-route-excludes.test.mjs checks.
const fs = require('fs');
const path = require('path');

/**
 * Counts reviews for a show in a parsed reviews.json document.
 * Handles both array and {reviews: [...]} shapes.
 *
 * @param {string} showId
 * @param {Array|{reviews: Array}} reviewsDoc
 * @returns {number}
 */
function countAggregate(showId, reviewsDoc) {
  const list = Array.isArray(reviewsDoc)
    ? reviewsDoc
    : (reviewsDoc && reviewsDoc.reviews) || [];
  return list.filter(r => r.showId === showId || r.show === showId).length;
}

/**
 * Fetches the live review count from the production JSON endpoint.
 * The per-show JSON uses the `rc` field (verified 2026-04-16).
 *
 * @param {string} showId
 * @returns {Promise<{ rc: number|null, err: string|null, errKind: 'http'|'timeout'|'network'|'missing-field'|null }>}
 */
async function fetchLiveRc(showId) {
  const url = `https://broadwayscorecard.com/data/shows/${showId}.json`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const res = await fetch(url, {
      headers: { 'cache-control': 'no-cache' },
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { rc: null, err: `HTTP ${res.status}`, errKind: 'http' };
    }
    const json = await res.json();
    return classifyLiveRcPayload(json);
  } catch (err) {
    clearTimeout(timer);
    return err.name === 'AbortError'
      ? { rc: null, err: 'timeout (8s)', errKind: 'timeout' }
      : { rc: null, err: String(err), errKind: 'network' };
  }
}

/**
 * Classify a successfully-fetched live show JSON. A 200 response whose body
 * lacks a numeric `rc` is NOT "can't compare" — the deployed artifact itself
 * is malformed/stale (the site is serving a show without its review count),
 * which is precisely the drift symptom the detector exists to catch. Callers
 * distinguish it from transport errors via errKind === 'missing-field'.
 */
function classifyLiveRcPayload(json) {
  const rc = json && typeof json.rc === 'number' ? json.rc : null;
  return rc == null
    ? { rc: null, err: 'field rc not found in response', errKind: 'missing-field' }
    : { rc, err: null, errKind: null };
}

/** True when the live page was served (HTTP 200) but carries no review count. */
function isLiveRcMissingField(live) {
  return !!live && live.errKind === 'missing-field';
}

/**
 * Reads the local per-show JSON (stage 3) and returns both the cached `rc`
 * count and the actual length of the `rv` reviews array. Returns null if the
 * file is missing or unreadable.
 *
 * Pairs with fetchLiveRc: fetchLiveRc reads the same file served from CDN
 * (stage 4), countLocalPerShowJson reads it from the local filesystem (stage 3).
 * Drift between the two isolates deploy-lag from generation bugs.
 *
 * @param {string} showId
 * @param {string} publicDataRoot  default: 'public/data/shows'
 * @returns {{ rc: number|null, reviewsArrayLength: number }|null}
 */
function countLocalPerShowJson(showId, publicDataRoot = 'public/data/shows') {
  const filePath = path.join(publicDataRoot, `${showId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const rc = typeof data.rc === 'number' ? data.rc : null;
    const reviewsArrayLength = Array.isArray(data.rv) ? data.rv.length : 0;
    return { rc, reviewsArrayLength };
  } catch {
    return null;
  }
}

/**
 * Computes drift from the available count sources. Any field that is null/
 * undefined is omitted. With all four provided: max - min over
 * [local, aggregate, localJson, live].
 *
 * @param {{ local: number, aggregate: number, localJson?: number|null, live?: number|null }} counts
 * @returns {{ min: number, max: number, drift: number }}
 */
function computeDrift({ local, aggregate, localJson, live }) {
  const values = [local, aggregate];
  if (localJson != null) values.push(localJson);
  if (live != null) values.push(live);
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { min, max, drift: max - min };
}

module.exports = { countAggregate, fetchLiveRc, countLocalPerShowJson, computeDrift, classifyLiveRcPayload, isLiveRcMissingField };
