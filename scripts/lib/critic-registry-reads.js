'use strict';
/**
 * Tracked reads of data/critic-registry.json (BRO-8543).
 *
 * audit-critic-outlets.js regenerates the registry on every rebuild: a fresh
 * _meta.lastUpdated stamp and new counts for whichever critics gained a review.
 * The rebuild row cache used to hash the whole file, so that rewrite threw away
 * every cached show. Now every read of the registry goes through this module:
 *
 *   - the file itself is read untracked (rebuild-row-cache skips the read while
 *     readingUntracked() is true), so it is not in the cache's file manifest;
 *   - each lookup is recorded with a signature of what it returned, for the show
 *     being rebuilt (like the cross-show fingerprint lookups), and the row cache
 *     re-runs those lookups before it replays the show.
 *
 * A show is rebuilt only when a registry answer it actually used changed.
 *
 * Rule for readers: never iterate the critics object and memoize the result
 * across shows. Build derived indexes from rawCritics() and expose each lookup
 * into them as a kind (defineLookup), so every show that uses the index records
 * its own lookups. Iterating criticsView() records an 'all' dependency (correct,
 * but any registry change then rebuilds that show).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REGISTRY_PATH = path.join(__dirname, '..', '..', 'data', 'critic-registry.json');

let untrackedDepth = 0;
/** True while this module reads the registry file; rebuild-row-cache leaves such reads out of its manifest. */
function readingUntracked() { return untrackedDepth > 0; }

let _raw; // undefined = not loaded; null = missing or unreadable
/** The parsed registry ({ _meta, critics }) or null. Read once per process, untracked. */
function rawRegistry() {
  if (_raw !== undefined) return _raw;
  untrackedDepth++;
  try {
    _raw = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    if (!_raw || typeof _raw !== 'object') _raw = null;
  } catch {
    _raw = null;
  } finally {
    untrackedDepth--;
  }
  return _raw;
}

/** The raw critics map (slug -> entry), {} when the file is missing. For building derived indexes only. */
function rawCritics() {
  const r = rawRegistry();
  return (r && r.critics && typeof r.critics === 'object') ? r.critics : {};
}

/** Forget the parsed file (tests, or after the registry was regenerated in-process). */
function clearRegistryCache() {
  _raw = undefined;
  _view = null;
  for (const fn of resetHooks) fn();
}

const resetHooks = [];
/** Derived-index owners register a reset so clearRegistryCache() drops their memo too. */
function onReset(fn) { resetHooks.push(fn); }

// ---------------------------------------------------------------------------
// Lookup kinds and the per-show recorder.
// ---------------------------------------------------------------------------

function stable(v) {
  if (v instanceof Set) return [...v].map(stable).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (v instanceof Map) return [...v.entries()].map(([k, x]) => [k, stable(x)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = stable(v[k]);
    return o;
  }
  return v === undefined ? null : v;
}
function sigOf(v) {
  return crypto.createHash('sha1').update(JSON.stringify(stable(v))).digest('hex');
}

const kinds = new Map();
let rec = null;

/**
 * Register a lookup kind. `resolve(key)` must compute its answer from the
 * current registry only (and its own memo, rebuilt on reset). Returns the
 * tracked lookup function.
 */
function defineLookup(kind, resolve) {
  if (kinds.has(kind) && kinds.get(kind) !== resolve) throw new Error(`critic-registry-reads: kind ${kind} defined twice`);
  kinds.set(kind, resolve);
  return (key) => lookup(kind, key);
}

function lookup(kind, key) {
  const resolve = kinds.get(kind);
  if (!resolve) throw new Error(`critic-registry-reads: unknown kind ${kind}`);
  const v = resolve(key);
  if (rec) {
    const id = `${kind}\0${key}`;
    if (!rec.seen.has(id)) { rec.seen.add(id); rec.lookups.push([kind, String(key), sigOf(v)]); }
  }
  return v;
}

/** Start recording one show's lookups. */
function begin() { rec = { seen: new Set(), lookups: [] }; }
/** Stop recording; returns the show's lookups [[kind, key, sig], ...]. */
function end() { const r = rec ? rec.lookups : []; rec = null; return r; }
/** True when every recorded lookup still gives the same answer. An unknown kind never matches. */
function matches(lookups) {
  return (lookups || []).every((l) => Array.isArray(l) && l.length === 3 && kinds.has(l[0]) && sigOf(kinds.get(l[0])(l[1])) === l[2]);
}

// ---------------------------------------------------------------------------
// Built-in kinds: one critic entry by slug, and the whole map (iteration).
// ---------------------------------------------------------------------------

const criticEntry = defineLookup('critic', (slug) => {
  const c = rawCritics();
  return Object.prototype.hasOwnProperty.call(c, slug) ? c[slug] : undefined;
});
defineLookup('all', () => rawCritics());

let _view = null;
/**
 * The critics map as a read-only view: `view[slug]` is a tracked 'critic'
 * lookup; iterating it (Object.keys/values/entries, for-in, `in`) records an
 * 'all' dependency. Entries are frozen copies would cost a deep clone per read,
 * so they are the raw objects: callers must not mutate them.
 */
function criticsView() {
  if (_view) return _view;
  const target = {};
  _view = new Proxy(target, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      return criticEntry(prop);
    },
    has(_t, prop) { return typeof prop === 'string' && criticEntry(prop) !== undefined; },
    ownKeys() { return Object.keys(lookup('all', '')); },
    getOwnPropertyDescriptor(_t, prop) {
      const v = typeof prop === 'string' ? criticEntry(prop) : undefined;
      return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: false };
    },
    set() { throw new Error('critic-registry-reads: the critics view is read-only'); },
    defineProperty() { throw new Error('critic-registry-reads: the critics view is read-only'); },
    deleteProperty() { throw new Error('critic-registry-reads: the critics view is read-only'); },
  });
  return _view;
}

/**
 * The registry as { _meta, critics } where critics is criticsView(), or null
 * when the file is missing or unreadable (the shape loadCriticRegistry() always had).
 */
function trackedRegistry() {
  const r = rawRegistry();
  if (!r) return null;
  return { _meta: r._meta, critics: criticsView() };
}

module.exports = {
  REGISTRY_PATH,
  readingUntracked,
  rawRegistry,
  rawCritics,
  criticsView,
  trackedRegistry,
  criticEntry,
  defineLookup,
  clearRegistryCache,
  onReset,
  begin,
  end,
  matches,
  _internal: { sigOf, kinds },
};
