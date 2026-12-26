// Merges for small state files with several writers whose content is a whole
// snapshot, so the newer one wins (BRO-9712). Used by push-via-git-api.sh's
// apiFallbackMerge path; registered in core-data-merge-registry.js.
'use strict';

const stamp = (v) => {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : -Infinity;
};

/** Whole-document newest-wins on `field`; a tie or two unstamped sides keep ours. */
function newestBy(field) {
  return (local, remote) => {
    const tookRemote = !!remote && (!local || stamp(remote[field]) > stamp(local[field]));
    return { merged: tookRemote ? remote : local, stats: { tookRemote } };
  };
}

// data/audit/nyt-spotlight-check.json: { lastCheckedAt }.
const mergeNytSpotlightCheck = newestBy('lastCheckedAt');

// data/audit/cross-show-fingerprint-collisions.json: regenerated whole by each rebuild.
const mergeFingerprintCollisions = newestBy('timestamp');

// data/audit/poller-backoff/<show>.json: the later poll wins; tbDirect carries
// its own stamp, so the later Talkin' Broadway attempt is kept from either side.
function mergePollerBackoff(local, remote) {
  const { merged, stats } = newestBy('lastRunAt')(local, remote);
  const other = merged === remote ? local : remote;
  const theirTb = other && other.tbDirect;
  if (merged && theirTb && stamp(theirTb.lastAttemptAt) > stamp(merged.tbDirect && merged.tbDirect.lastAttemptAt)) {
    return { merged: { ...merged, tbDirect: theirTb }, stats: { ...stats, tookOtherTbDirect: true } };
  }
  return { merged, stats };
}

// data/audit/serp-{burst,session}-ledger.json: per-UTC-day counters. The later
// date wins; on the same date keep the higher of every count (the ledgers are
// advisory and already lose increments under concurrency), true over false, and
// the later per-show lastBurstAt.
function higher(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (typeof a === 'number' && typeof b === 'number') return Math.max(a, b);
  if (typeof a === 'boolean') return a || b === true;
  if (typeof a === 'string') return stamp(b) > stamp(a) ? b : a;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, higher(a[k], b[k])]));
  }
  return a;
}

function mergeSerpLedger(local, remote) {
  if (!remote || !local) return { merged: local || remote, stats: { sameDay: false } };
  if (local.date === remote.date) return { merged: higher(local, remote), stats: { sameDay: true } };
  const [late, early] = stamp(remote.date) > stamp(local.date) ? [remote, local] : [local, remote];
  const merged = late.lastBurstAt || early.lastBurstAt
    ? { ...late, lastBurstAt: higher(late.lastBurstAt || {}, early.lastBurstAt || {}) }
    : { ...late };
  // loadSerpBurstLedger carries the press-window counts past midnight until
  // 06:00 UTC, so a run that checked out before the last push must not lose them.
  const nextDay = stamp(late.date) - stamp(early.date) === 86400000;
  const last = Math.max(...Object.values(late.lastBurstAt || {}).map(stamp));
  if (nextDay && early.pw && last >= stamp(late.date) && new Date(last).getUTCHours() < 6) {
    merged.pw = higher(late.pw || {}, early.pw);
  }
  return { merged, stats: { sameDay: false } };
}

module.exports = { newestBy, mergeNytSpotlightCheck, mergeFingerprintCollisions, mergePollerBackoff, mergeSerpLedger };

// data/nyt-critics-picks.json (not data/audit/, so the disqualifier never looks
// at it): it is committed beside nyt-spotlight-check.json, and once that stamp
// stopped blocking the fallback a plain overlay would drop another writer's
// picks. Three-way union: ours, plus what the remote added since base.
function mergeNytCriticsPicks(local, remote, base) {
  if (!remote || !local) return { merged: local || remote, stats: { added: 0 } };
  const had = new Set((base && base.urls) || []);
  const mine = new Set(local.urls || []);
  const theirs = new Set(remote.urls || []);
  const added = [...theirs].filter((u) => !mine.has(u) && !had.has(u));
  const urls = [...[...mine].filter((u) => !had.has(u) || theirs.has(u)), ...added].sort();
  const newer = stamp(remote._meta && remote._meta.lastUpdated) > stamp(local._meta && local._meta.lastUpdated) ? remote : local;
  // Ours wins a shared page check unless we never touched it since base.
  const checks = (d) => (d && d._meta && d._meta.pageChecks) || {};
  const pageChecks = { ...checks(remote), ...checks(local) };
  for (const [u, v] of Object.entries(checks(remote))) {
    if (JSON.stringify(checks(local)[u]) === JSON.stringify(checks(base)[u])) pageChecks[u] = v;
  }
  const _meta = { ...newer._meta, count: urls.length };
  if (Object.keys(pageChecks).length) _meta.pageChecks = pageChecks;
  return { merged: { ...local, _meta, urls }, stats: { added: added.length } };
}

module.exports.mergeNytCriticsPicks = mergeNytCriticsPicks;
