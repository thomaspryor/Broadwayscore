#!/usr/bin/env node
'use strict';

/**
 * Key-wise 3-way merge of two JSON documents against their common base
 * (BRO-4688). Used by push-with-retry.sh's autostash restore when `git
 * merge-file` reports a text conflict on a .json file: a pretty-printed JSON
 * object conflicts as text whenever both sides touch nearby lines (two runs
 * each auto-registering an outlet in data/outlet-registry.json, a later
 * `lastUpdated`), even though no single value changed on both sides.
 *
 * Rules, applied recursively to plain objects (arrays and scalars are atomic):
 *   - both sides equal                -> that value
 *   - only one side changed from base -> the changed side (adds and deletes)
 *   - both changed, both objects      -> recurse key by key
 *   - both changed, both ISO-8601 timestamps -> the later one (freshness
 *     stamps like `lastUpdated`; the earlier stamp is the one dropped value)
 *   - (opt-in: --append-arrays / opts.appendArrays) both changed, all three arrays, and each side only appended to base
 *     (base is a prefix of both) -> theirs, then the entries only ours added
 *     (append-only run logs such as data/llm-scoring-runs.json). A side may also have dropped
 *     a leading run of base (writer cap) as long as some base rows remain.
 *   - anything else                   -> conflict; the whole merge fails
 * Apart from that stamp, no side's change is dropped: a true clash fails and
 * the caller keeps reporting the conflict. Unlike the core-data-merge-registry mergers (built
 * for the post-rebase reconcile, where "ours" is already blended and wins
 * shared keys), the base decides who changed what, so a stale snapshot never
 * reverts an upstream edit.
 *
 * Key order follows `theirs`, with keys only `ours` has appended in its order.
 *
 * CLI: node json-three-way-merge.js <base> <ours> <theirs> <out> [--append-arrays]
 *   Writes the merge to <out> in theirs' layout (indent, trailing newline) and
 *   exits 0; exits 1 on a conflict or any read/parse error (writes nothing).
 *   Also exits 1 when ours or theirs would not re-serialize byte-identically
 *   (other formatting, CRLF, integers past 2^53): rewriting would churn or
 *   corrupt the file, so the caller reports a conflict instead.
 *   A missing/empty <base> counts as "no base" ({} for objects).
 */

const fs = require('fs');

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

function layoutOf(text) {
  const m = text.match(/^[{[]\r?\n([ \t]+)/);
  return { indent: m ? m[1] : 0, newline: text.endsWith('\n') };
}

function serialize(value, text) {
  const { indent, newline } = layoutOf(text);
  return JSON.stringify(value, null, indent) + (newline ? '\n' : '');
}

function roundTrips(text, value) {
  return serialize(value, text) === text;
}

function main(argv) {
  const [baseP, oursP, theirsP, outP] = argv;
  const opts = { appendArrays: argv.includes('--append-arrays') };
  if (!outP) return 1;
  try {
    const baseText = fs.existsSync(baseP) ? fs.readFileSync(baseP, 'utf8') : '';
    const oursText = fs.readFileSync(oursP, 'utf8');
    const ours = JSON.parse(oursText);
    const theirsText = fs.readFileSync(theirsP, 'utf8');
    const theirs = JSON.parse(theirsText);
    if (!roundTrips(oursText, ours) || !roundTrips(theirsText, theirs)) return 1;
    const base = baseText.trim() ? JSON.parse(baseText) : (isPlainObject(theirs) ? {} : null);
    const res = mergeJson(base, ours, theirs, opts);
    if (!res.ok) return 1;
    fs.writeFileSync(outP, serialize(res.merged, theirsText));
    return 0;
  } catch {
    return 1;
  }
}

module.exports = { mergeJson, layoutOf };

if (require.main === module) require('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
