'use strict';

/**
 * BRO-10189: push-core-data rebases with `-X ours`, so git drops our side of every conflicting text hunk, and the
 * per-file mergers then read that damaged file as "ours" (run 52892534739: 15 new tour reviews gone, 14 rows doubled).
 * Rebuild our side from three clean copies instead: base (this job's checkout), mine (our commit, before any rebase)
 * and remote. A record we did not touch takes remote's version, deletion included, so a stale checkout never undoes
 * another writer. A record only we touched is ours. The result still goes through the file's own merger.
 */

const { mergeJson, isPlainObject } = require('./json-three-way-merge-core');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const own = (o, k) => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/** One value: the three-way merge, or the rebased value when both sides changed it in ways that clash. */
function mergeOr(base, mine, remote, rebased) {
  if (same(mine, base)) return remote;
  if (same(remote, base) || same(mine, remote)) return mine;
  if (mine === undefined || remote === undefined) return rebased;
  const res = mergeJson(base === undefined ? {} : base, mine, remote, { appendArrays: true });
  return res.ok ? res.merged : rebased;
}

/** { shows: { id: {...} } } and the like: decided entry by entry, so one clash costs one entry. */
function recoverObject(base, mine, remote, rebased) {
  const out = {};
  for (const k of new Set([...Object.keys(remote), ...Object.keys(mine)])) {
    const [b, m, r, c] = [base, mine, remote, rebased].map((o) => own(o, k));
    let value;
    if ([b, m, r, c].every(isPlainObject)) {
      value = {};
      for (const id of new Set([...Object.keys(r), ...Object.keys(m)])) {
        const v = mergeOr(own(b, id), own(m, id), own(r, id), own(c, id));
        if (v !== undefined) value[id] = v;
      }
    } else value = mergeOr(b, m, r, c);
    if (value !== undefined) out[k] = value;
  }
  return out;
}

/** reviews.json. Both-changed rows stay ours here; mergeReviewsJson then applies its own rules to them. */
function recoverReviews(base, mine, remote, keyOf) {
  const index = (doc) => {
    const m = new Map();
    for (const r of doc.reviews) { const k = keyOf(r); if (k && !m.has(k)) m.set(k, r); }
    return m;
  };
  const inBase = index(base);
  const inRemote = index(remote);
  const reviews = [];
  for (const row of mine.reviews) {
    const k = keyOf(row);
    if (!k || !same(inBase.get(k), row)) reviews.push(row);
    else if (inRemote.has(k)) reviews.push(inRemote.get(k)); // else: remote removed a row we never touched
  }
  return { ...mine, reviews };
}

/** Our side of `file` with nothing lost to the rebase. Any missing or odd-shaped copy: the rebased one, as before. */
function recoverOurs({ base, mine, remote, rebased, keyOf }) {
  const docs = [base, mine, remote, rebased];
  if (docs.some((d) => d === undefined || d === null)) return rebased;
  if (keyOf) return docs.every((d) => Array.isArray(d.reviews)) ? recoverReviews(base, mine, remote, keyOf) : rebased;
  return docs.every(isPlainObject) ? recoverObject(base, mine, remote, rebased) : mergeOr(base, mine, remote, rebased);
}

module.exports = { recoverOurs };
