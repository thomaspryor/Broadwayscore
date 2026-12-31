// Merges for the multi-writer audit state that still disqualified push-with-retry's
// Git Data API fallback after BRO-9712 (BRO-9916). Registered apiFallbackMerge in
// core-data-merge-registry.js; run by push-via-git-api-merge.js against the live tip.
// "base" is the script-entry copy: it tells a deletion (prune) apart from a row
// the other side added.
'use strict';

const { newestBy } = require('./merge-newest-stamp');
const { feedHealthLists } = require('./outlet-feed-health-lists');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const own = (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

// Three-way per key. A side that did not touch a key since base takes the other
// side's value (including its deletion); when both changed it, a delete loses to
// an update (the next run prunes again) and two updates go through `pick`.
function threeWayMap(ours, remote, base, pick) {
  const out = {};
  for (const k of new Set([...Object.keys(remote), ...Object.keys(ours)])) {
    const o = own(ours, k);
    const r = own(remote, k);
    const b = own(base, k);
    let v;
    if (o === undefined) v = base && same(r, b) ? undefined : r;
    else if (r === undefined) v = base && same(o, b) ? undefined : o;
    else if (base && same(o, b)) v = r;
    else if (base && same(r, b)) v = o;
    else v = pick(o, r);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const later = (a, b) => (String(b || '') > String(a || '') ? b : a); // ISO strings
const earlier = (a, b) => (b && (!a || String(b) < String(a)) ? b : a);

/** Keyed map under `field` (null = the whole document). */
function keyedMerge(field, pick) {
  return (local, remote, base) => {
    if (!local || !remote) return { merged: local || remote, stats: { oneSided: true } };
    const at = (d) => (field ? d && d[field] : d) || undefined;
    const map = threeWayMap(at(local) || {}, at(remote) || {}, at(base), pick);
    if (!field) return { merged: map, stats: { keys: Object.keys(map).length } };
    const merged = { ...remote, ...local, [field]: map };
    if (local.updatedAt || remote.updatedAt) merged.updatedAt = later(local.updatedAt, remote.updatedAt);
    return { merged, stats: { keys: Object.keys(map).length } };
  };
}

// data/audit/recover-ratings-state.json: { updatedAt, attempts: { key: ISO } }.
const mergeRecoverRatingsState = keyedMerge('attempts', later);

// data/audit/verify-all-scored-state.json: per-show snapshot. The later sighting
// wins; lastAlertAt never rolls back, or the alert cooldown re-emails.
const mergeVerifyAllScoredState = keyedMerge('shows', (o, r) => {
  const win = String(r.lastSeenAt || '') > String(o.lastSeenAt || '') ? r : o;
  return { ...win, lastAlertAt: later(o.lastAlertAt, r.lastAlertAt) || null };
});

// data/audit/score-public-since.json and mobile-detail-prune-candidates.json
// record when something was FIRST seen, so the earlier stamp wins.
const mergeScorePublicSince = keyedMerge(null, earlier);
const mergePruneCandidates = keyedMerge('candidates', earlier);

// data/audit/orphan-unscored-<show>.json: one detection snapshot per show. If
// the other run cleared a marker we rewrote, ours is written back on purpose:
// the broadcast gate stays blocked until the next verify run clears it again.
const mergeOrphanMarker = newestBy('detectedAt');
// Whole-file regenerations: the newer one wins.
const mergeGeneratedAt = newestBy('generatedAt');
const mergeTimestamped = newestBy('timestamp');
// data/audit/recover-ratings-report.json: counters of one run, no stamp, no reader
// of history: the run being pushed keeps its own.
const mergeRunReport = (local, remote) => ({ merged: local || remote, stats: {} });

// data/audit/last-promotion-ids.json: what the LAST promotion run added, read by
// later steps of the same job. The run being pushed is the last one. Not newest-by
// generatedAt: tic-daily.js adds rows without touching the stamp.
const mergeLastPromotion = mergeRunReport;

// data/audit/outlet-feed-health.json: the daily and the opening-window poller each
// re-check some feeds. Per feed the later check wins; the two summary lists are
// recomputed from the merged rows, as of the merged snapshot's own time.
// A window run holds failStreak at the value it read, so when both checks failed the
// higher count stays, or a daily run's failure would be uncounted.
const mergeFeedRows = keyedMerge('outlets', (o, r) => {
  const win = String(r.checkedAt || '') > String(o.checkedAt || '') ? r : o;
  return o.error && r.error ? { ...win, failStreak: Math.max(o.failStreak || 0, r.failStreak || 0) } : win;
});
function mergeOutletFeedHealth(local, remote, base) {
  if (!local || !remote) return { merged: local || remote, stats: { oneSided: true } };
  const { merged, stats } = mergeFeedRows(local, remote, base);
  const generatedAt = later(local.generatedAt, remote.generatedAt);
  return { merged: { ...merged, generatedAt, ...feedHealthLists(merged.outlets, Date.parse(generatedAt) || Date.now()) }, stats };
}

// data/audit/outlet-page-confirm-unconfirmed.json: `logic` fingerprints the rules
// the entries were judged by, and the reader drops a cache with another one. Same
// rules: union. Different: keep the side that changed them since base.
const mergeConfirmEntries = keyedMerge('entries', later);
function mergePageConfirmCache(local, remote, base) {
  if (!local || !remote || local.logic === remote.logic) return mergeConfirmEntries(local, remote, base);
  const tookRemote = !!base && local.logic === base.logic;
  return { merged: tookRemote ? remote : local, stats: { tookRemote } };
}

// data/audit/outlet-poller-rejected-urls.json: [{url, showId, rejectedAt}], written by the
// daily and the opening-window poller. Union by url + show; a row either side dropped
// since base (expired or over the cap) stays dropped. Oldest first, capped like the writer (BRO-10310).
const REJECTED_URL_CACHE_MAX = 1000;
function mergeRejectedUrlCache(local, remote, base) {
  if (!Array.isArray(local) || !Array.isArray(remote)) return { merged: local || remote, stats: { oneSided: true } };
  const keyOf = (e) => `${e.url}|||${e.showId}`;
  const inBase = new Set((Array.isArray(base) ? base : []).map(keyOf));
  const theirs = new Set(remote.map(keyOf));
  const rows = new Map(local.filter((e) => theirs.has(keyOf(e)) || !inBase.has(keyOf(e))).map((e) => [keyOf(e), e]));
  let added = 0;
  for (const e of remote) if (!rows.has(keyOf(e)) && !inBase.has(keyOf(e))) { rows.set(keyOf(e), e); added++; }
  const merged = [...rows.values()].sort((a, b) => String(a.rejectedAt).localeCompare(String(b.rejectedAt))).slice(-REJECTED_URL_CACHE_MAX);
  return { merged, stats: { added } };
}

// data/tour-page-classes.json: hand-written calls plus the vote's own rows, by slug.
// Same slug on both sides: theirs, which may be a person's correction of the vote.
const mergeTourPageClasses = keyedMerge(null, (o, r) => r);

// ── text format (raw bytes, never re-serialized) ─────────────────────────────

const text = (v) => (typeof v === 'string' ? v : '');
const lines = (v) => text(v).split('\n').filter((l) => l.trim());
const joined = (arr) => (arr.length ? `${arr.join('\n')}\n` : '');

// data/audit/pipeline-health/*.last-success: one `date -u` line.
function mergeStampText(local, remote) {
  const t = (v) => Date.parse(text(v).trim()) || -Infinity;
  const tookRemote = !!text(remote) && (!text(local) || t(remote) > t(local));
  return { merged: tookRemote ? remote : local, stats: { tookRemote } };
}

// Remote's lines in order, then the lines WE appended since base. With no base,
// every line of ours that remote lacks.
function appendedSince(local, remoteLines, base) {
  const skip = new Set([...remoteLines, ...lines(base)]);
  return lines(local).filter((l) => !skip.has(l));
}

// data/audit/landings.jsonl: append-only proof rows. No remote line is ever removed.
function mergeAppendOnlyLog(local, remote, base) {
  if (!text(remote).trim()) return { merged: text(local), stats: { added: 0 } };
  const theirs = lines(remote);
  const added = appendedSince(local, theirs, base);
  return { merged: joined(theirs.concat(added)), stats: { added: added.length } };
}

// data/audit/stage-latency.jsonl: appended AND rotated/compacted, so lines we
// removed since base stay removed. An empty copy of ours removes nothing.
function mergeRotatingLog(local, remote, base) {
  if (!text(remote).trim() || !text(local).trim()) {
    return { merged: text(local).trim() ? local : text(remote), stats: { added: 0, removed: 0 } };
  }
  // Counted per occurrence: rotating away one copy of a line must not also
  // remove an identical one the other side appended later.
  const gone = new Map();
  for (const l of lines(base)) gone.set(l, (gone.get(l) || 0) + 1);
  for (const l of lines(local)) if (gone.get(l)) gone.set(l, gone.get(l) - 1);
  const theirs = lines(remote);
  const kept = theirs.filter((l) => {
    if (!gone.get(l)) return true;
    gone.set(l, gone.get(l) - 1);
    return false;
  });
  const added = appendedSince(local, theirs, base);
  return { merged: joined(kept.concat(added)), stats: { added: added.length, removed: theirs.length - kept.length } };
}

module.exports = {
  mergeRecoverRatingsState, mergeVerifyAllScoredState, mergeScorePublicSince, mergePruneCandidates,
  mergeOrphanMarker, mergeGeneratedAt, mergeTimestamped, mergeRunReport,
  mergeLastPromotion, mergeOutletFeedHealth, mergePageConfirmCache, mergeTourPageClasses, mergeRejectedUrlCache, REJECTED_URL_CACHE_MAX,
  mergeStampText, mergeAppendOnlyLog, mergeRotatingLog,
};
