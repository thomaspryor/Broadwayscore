'use strict';

// Pure JSON merge decisions shared by the CLI and registered keyed-map mergers.
// Keep filesystem I/O in json-three-way-merge.js so read-only audits can use
// the merge registry without importing a writer (BRO-10202).

const CONFLICT = Symbol('conflict');
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeValue(base, ours, theirs, opts) {
  if (same(ours, theirs)) return ours;
  if (same(ours, base)) return theirs;
  if (same(theirs, base)) return ours;
  if (isPlainObject(ours) && isPlainObject(theirs)) {
    return mergeObject(isPlainObject(base) ? base : {}, ours, theirs, opts);
  }
  if (opts.appendArrays && Array.isArray(base) && Array.isArray(ours) && Array.isArray(theirs)) {
    const merged = mergeAppendOnly(base, ours, theirs, opts);
    if (merged) return merged;
  }
  if (typeof ours === 'string' && typeof theirs === 'string' && ISO_RE.test(ours) && ISO_RE.test(theirs)) {
    const a = Date.parse(ours);
    const b = Date.parse(theirs);
    if (Number.isFinite(a) && Number.isFinite(b)) return a > b ? ours : theirs;
  }
  return CONFLICT;
}

// Both sides only appended to base, possibly after the writer's cap dropped a
// leading run of base rows (data/llm-scoring-runs.json is capped at 100): a side
// is base.slice(k) + its own new rows. Keep theirs, add ours' new rows once.
// With appendArrays on, this applies to every nested array in the document.
function newRows(base, side) {
  for (let k = 0; k < Math.max(base.length, 1); k++) {
    const keep = base.length - k;
    if (side.length >= keep && base.slice(k).every((v, i) => same(v, side[i]))) return side.slice(keep);
  }
  return null; // no overlap with base: not an append
}

function mergeAppendOnly(base, ours, theirs, opts = {}) {
  const o = newRows(base, ours);
  const t = newRows(base, theirs);
  // Row-set fallback only when the whole document is the log array (not a nested array inside a keyed object).
  if (!o || !t) return opts.rowSet ? mergeByRowSet(base, ours, theirs) : null;
  const seen = new Set(t.map((v) => JSON.stringify(v)));
  return [...theirs, ...o.filter((v) => !seen.has(JSON.stringify(v)))];
}

// BRO-9564: a capped log whose writers trim and rewrite rows (url-mismatch-suspects,
// market-misroutes, llm-scoring-runs) is not always "base's tail + new rows" on
// both sides (a rebase-resolved commit can drop a row from the middle; one run
// can rewrite the newest row), so the prefix test above refused it and the whole
// file conflicted. Row-set fallback: keep theirs, add every row ours has that
// neither base nor theirs holds. A row ours deleted from base stays out of
// ours' additions, so it is simply not re-added; theirs keeps what it has.
function mergeByRowSet(base, ours, theirs) {
  const key = (v) => JSON.stringify(v);
  const inBase = new Set(base.map(key));
  const inTheirs = new Set(theirs.map(key));
  // A wholesale rewrite is not a log edit: ours must keep nearly all of base
  // (at most one row, or 10%, rewritten/dropped) or the file still conflicts.
  const limit = Math.max(1, Math.floor(base.length * 0.1));
  for (const side of [ours, theirs]) {
    const kept = new Set(side.map(key));
    if (base.filter((v) => !kept.has(key(v))).length > limit) return null;
  }
  return [...theirs, ...ours.filter((v) => !inBase.has(key(v)) && !inTheirs.has(key(v)))];
}

function mergeObject(base, ours, theirs, opts) {
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // Insertion-ordered Set: theirs' keys, then ours-only, then base-only (a key
  // both sides deleted; merges to undefined and is dropped).
  const keys = new Set([...Object.keys(theirs), ...Object.keys(ours), ...Object.keys(base)]);
  const out = {};
  for (const k of keys) {
    const b = has(base, k) ? base[k] : undefined;
    const o = has(ours, k) ? ours[k] : undefined;
    const t = has(theirs, k) ? theirs[k] : undefined;
    const m = mergeValue(b, o, t, opts);
    if (m === CONFLICT) return CONFLICT;
    // defineProperty: a literal "__proto__" key must stay a key.
    if (m !== undefined) Object.defineProperty(out, k, { value: m, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * @returns {{ok: true, merged: any} | {ok: false}}
 */
function mergeJson(base, ours, theirs, opts = {}) {
  const m = mergeValue(base, ours, theirs, { ...opts, rowSet: Array.isArray(theirs) });
  return m === CONFLICT ? { ok: false } : { ok: true, merged: m };
}

module.exports = { mergeJson, isPlainObject };
