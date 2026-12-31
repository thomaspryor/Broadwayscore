'use strict';

/**
 * BRO-10189: push-core-data rebases with `-X ours`, so git drops our side of every conflicting text hunk, and the
 * per-file mergers then read that damaged file as "ours" (run 52892534739: 15 new tour reviews gone, 14 rows doubled).
 * Rebuild our side from three clean copies instead: base (this job's checkout), mine (our commit, before any rebase)
 * and remote. A record we did not touch takes remote's version, deletion included, so a stale checkout never undoes
 * another writer. A record only we touched is ours. The result still goes through the file's own merger.
 */

const { mergeJson, isPlainObject } = require('./json-three-way-merge-core');
const { keyOf } = require('./merge-reviews-json');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

// How deep a clash is taken apart before our whole value goes to the file's own merger, which has the rule for it:
// a grosses week is split into shows; an opening-night, award or critic entry is one record. audience-buzz has no
// merger for clashes, so it is split down to the single value (its combinedScore is recomputed after this), and a
// source or show the other writer removed stays removed: that is how a wrong production's score is taken down.
const SPLIT_DEPTH = { 'grosses-history.json': 3, 'audience-buzz.json': Infinity };

/** @param {number} depth levels of objects still to take apart */
function mergeValue(base, mine, remote, rebased, depth) {
  // Only remote has it: leave it to the merger (audience-buzz refuses ids of removed shows).
  if (base === undefined && mine === undefined) return rebased;
  if (same(mine, base)) return remote;
  if (same(remote, base) || same(mine, remote)) return mine;
  if (mine === undefined || remote === undefined) return remote === undefined && depth === Infinity ? undefined : mine === undefined ? remote : mine;
  if (!isPlainObject(mine) || !isPlainObject(remote)) return mine;
  if (depth <= 0) {
    const clean = mergeJson(isPlainObject(base) ? base : {}, mine, remote);
    return clean.ok ? clean.merged : mine;
  }
  const out = {};
  const sides = [base, mine, remote, rebased].map((o) => (isPlainObject(o) ? o : {}));
  for (const k of new Set([...Object.keys(remote), ...Object.keys(mine)])) {
    const v = mergeValue(...sides.map((o) => own(o, k)), depth - 1);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Row lists. A row both sides changed stays ours here; the file's merger then applies its own rules to it. */
function mergeRows(base, mine, remote, keyOf) {
  const index = (rows) => {
    const m = new Map();
    for (const r of rows) { const k = keyOf(r); if (k && !m.has(k)) m.set(k, r); }
    return m;
  };
  const inBase = index(base);
  const inRemote = index(remote);
  const rows = [];
  for (const row of mine) {
    const k = keyOf(row);
    if (!k || !same(inBase.get(k), row)) rows.push(row);
    else if (inRemote.has(k)) rows.push(inRemote.get(k)); // else: remote removed a row we never touched
  }
  return rows;
}

/** Our side of `file` with nothing lost to the rebase. Any missing or odd-shaped copy: the rebased one, as before. */
function recoverOurs(file, { base, mine, remote, rebased }) {
  const docs = [base, mine, remote, rebased];
  if (docs.every((d) => d && Array.isArray(d.reviews))) return { ...mine, reviews: mergeRows(base.reviews, mine.reviews, remote.reviews, keyOf) };
  if (docs.every(Array.isArray)) return mergeRows(base, mine, remote, (r) => r && r.id);
  if (docs.every(isPlainObject)) return mergeValue(base, mine, remote, rebased, SPLIT_DEPTH[file] || 2);
  return rebased;
}

module.exports = { recoverOurs };
