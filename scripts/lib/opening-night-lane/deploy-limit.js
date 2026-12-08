'use strict';
/**
 * BRO-8909 W2c: how long the deploy port waits for a lane dispatch to show up live before it dispatches again.
 *
 * The limit comes from measured dispatch-to-live durations (workflow dispatch to the "Deploy to Production" step
 * finishing: queue + build + upload, never the build alone) in a committed file, data/audit/lane-deploy-durations.json,
 * built offline by scripts/replay-lane-deploy-durations.js. This module is pure: callers hand it the parsed file. It
 * never reads the network, and the deploy port never reads the file (real-ports.js passes the result in as ceilingMs).
 *
 * The failure modes are not symmetric. A limit that is too short expires a build that is still going and sends a
 * duplicate dispatch (bounded by MAX_DISPATCHES_PER_URL, still a wasted ~10 minute build). A limit that is too long only
 * delays a retry. So the result is never below the fallback (the old fixed 13 minutes): measurement can only lengthen it.
 * Anything doubtful (no file, bad shape, too few samples, a stale file) returns the fallback.
 */
const MIN = 60 * 1000;
const FALLBACK_MS = 13 * MIN; // same value as deploy-port.js CEILING_MS
const FLOOR_MS = FALLBACK_MS;
// 20 min, not 25: the lane's whole publish budget is 30 min (publish.js DEFAULT_TIMEOUT_MS) and starts BEFORE the merge, push and
// regeneration, so a longer first limit would leave no room to retry and verify (Codex review, BRO-8909).
const CEILING_MS = 20 * MIN;
const MARGIN_MS = 2 * MIN;
const PERCENTILE = 0.95;
const MIN_SAMPLES = 8;
const MAX_FILE_AGE_MS = 45 * 24 * 60 * MIN;
const MAX_SAMPLES = 60; // newest N, so one bad week ages out

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  const i = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

/** Durations (ms) of well-formed samples, newest MAX_SAMPLES. A sample is {dispatchedAt, liveAt} (ISO or ms), live after dispatch. */
function durationsOf(file, now = Date.now()) {
  if (!file || typeof file !== 'object' || !Array.isArray(file.samples)) return null;
  const rows = [];
  for (const s of file.samples) {
    const a = Date.parse(s && s.dispatchedAt);
    const b = Date.parse(s && s.liveAt);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > 3 * 60 * MIN || b > now + 5 * MIN) continue; // a future liveAt is clock skew or a bad write
    rows.push({ a, d: b - a });
  }
  rows.sort((x, y) => y.a - x.a);
  return rows.slice(0, MAX_SAMPLES).map((r) => r.d);
}

/**
 * @param {object|null} file parsed data/audit/lane-deploy-durations.json
 * @param {{now?:number, fallbackMs?:number}} [o]
 * @returns {{ms:number, source:'measured'|'fallback', reason:string, n:number}}
 */
function computeDeployLimit(file, { now = Date.now(), fallbackMs = FALLBACK_MS } = {}) {
  const fb = (reason, n = 0) => ({ ms: fallbackMs, source: 'fallback', reason, n });
  const ds = durationsOf(file, now);
  if (!ds) return fb('missing or malformed');
  const stamp = Date.parse(file.updatedAt);
  if (!Number.isFinite(stamp)) return fb('no updatedAt');
  if (now - stamp > MAX_FILE_AGE_MS) return fb('file older than 45 days');
  if (ds.length < MIN_SAMPLES) return fb(`only ${ds.length} usable samples`, ds.length);
  const p = percentile([...ds].sort((x, y) => x - y), PERCENTILE);
  const ms = Math.min(CEILING_MS, Math.max(FLOOR_MS, Math.round(p + MARGIN_MS)));
  return { ms, source: 'measured', reason: `p${PERCENTILE * 100} ${Math.round(p / 1000)}s + margin`, n: ds.length };
}

/** Read and parse the file; any problem is null (the caller falls back). */
function readDurationsFile(path, fs = require('fs')) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); } catch { return null; }
}

module.exports = { computeDeployLimit, readDurationsFile, percentile, durationsOf, FALLBACK_MS, FLOOR_MS, CEILING_MS, MARGIN_MS, MIN_SAMPLES, MAX_FILE_AGE_MS, MAX_SAMPLES, PERCENTILE };
