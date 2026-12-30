'use strict';

const { mergeJson } = require('./json-three-way-merge-core');
const { isDeepStrictEqual } = require('node:util');
const same = (a, b) => isDeepStrictEqual(a, b);
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// A missing map in a readable document is empty, not an unreadable base.
// Keep malformed maps loud so an invalid snapshot cannot erase good data.
function mapOf(doc, key) {
  if (key === null) return doc;
  if (!Object.hasOwn(doc, key)) return {};
  if (!isRecord(doc[key])) throw new Error(`Expected an object map at ${key}`);
  return doc[key];
}

/**
 * Public bot caches with several independent keyed maps (BRO-10202).
 * Local reconciliation receives git's already blended document. The original
 * base proves which keys only the remote touched: its additions come back, and
 * where our value still equals the base, its delete or edit is taken too
 * (BRO-10166: a purged wrong-production link came back when the hunk kept our
 * stale copy). A key we changed or deleted ourselves stays as rebased.
 * The API fallback receives unmerged snapshots: use a real three-way merge,
 * including deletions from either side. A genuine same-key conflict aborts
 * the API attempt instead of silently overwriting another writer's value.
 * Unrelated metadata stays local. Express keeps its existing merger.
 */
function keyedMapMergers(keys) {
  function combine(local, remote, base, rebased) {
    const baseAvailable = isRecord(base);
    const stats = { mode: rebased ? 'rebased' : 'three-way', restored: 0, removed: 0, updated: 0, baseAvailable };
    // The API wrapper uses null for an absent file. An unavailable local
    // snapshot is not a deletion: deleted files bypass its JSON merger.
    if (local == null) return { merged: remote ?? {}, stats };
    if (remote == null) return { merged: local, stats };
    if (!isRecord(local) || !isRecord(remote)) throw new Error('Expected readable keyed-map documents');
    if (rebased && !baseAvailable) return { merged: local, stats };
    let merged = { ...local };
    for (const key of keys) {
      const ours = mapOf(local, key);
      const theirs = mapOf(remote, key);
      const before = baseAvailable ? mapOf(base, key) : {};
      let out;
      if (rebased) {
        out = { ...ours };
        for (const [id, value] of Object.entries(theirs)) {
          if (Object.hasOwn(out, id) || Object.hasOwn(before, id)) continue;
          Object.defineProperty(out, id, { value, enumerable: true, writable: true, configurable: true });
          stats.restored++;
        }
        for (const [id, value] of Object.entries(ours)) {
          if (!Object.hasOwn(before, id) || !same(value, before[id])) continue;
          if (!Object.hasOwn(theirs, id)) { delete out[id]; stats.removed++; }
          else if (!same(theirs[id], value)) { out[id] = theirs[id]; stats.updated++; }
        }
      } else if (!baseAvailable) {
        // Without a base we cannot prove a delete. Union, local wins ties.
        out = { ...theirs, ...ours };
      } else {
        const result = mergeJson(before, ours, theirs);
        if (!result.ok) throw new Error(`Concurrent edits conflict in ${key}`);
        out = result.merged;
      }
      // Do not create absent empty maps on a no-op push or a whole-map delete.
      if (key === null) merged = out;
      else if (Object.hasOwn(local, key) || Object.keys(out).length) merged[key] = out;
    }
    return { merged, stats };
  }

  function merge(local, remote, base) { return combine(local, remote, base, false); }
  function reconcile(local, remote, base) { return combine(local, remote, base, true); }
  merge.requiresTrueBase = true;
  reconcile.requiresTrueBase = true;
  return { merge, reconcile };
}

module.exports = { keyedMapMergers };
