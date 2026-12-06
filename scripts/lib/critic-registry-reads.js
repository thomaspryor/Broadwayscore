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

/**
 * Run fn() with the row cache's file tracking suspended (BRO-7766). For a data file
 * other than the registry that is rewritten on most CI runs (failed-fetches.json,
 * nyt-critics-picks.json): its in-loop readers go through a defineLookup() kind, so
 * each show records the answers it used and the file stays out of the manifest.
 * Only wrap a read whose every per-show consumer is such a lookup.
 */
function readUntracked(fn) {
  untrackedDepth++;
  try { return fn(); } finally { untrackedDepth--; }
}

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
  _affView = null;
  _allSig = null;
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
  // Last definition wins: a test that re-requires a module defines its kinds again.
  kinds.set(kind, resolve);
  return (key) => lookup(kind, key);
}

function lookup(kind, key) {
  const resolve = kinds.get(kind);
  if (!resolve) throw new Error(`critic-registry-reads: unknown kind ${kind}`);
  const v = resolve(key);
  // Once a show depends on the whole map ('all'), per-entry reads add nothing (Object.entries over a view).
  if (rec && !(rec.seen.has('all\0') && (kind === 'critic' || kind === 'critic-affiliation'))) {
    const id = `${kind}\0${key}`;
    if (!rec.seen.has(id)) { rec.seen.add(id); rec.lookups.push([kind, String(key), kind === 'all' ? signatureOf('all') : sigOf(v)]); }
  }
  return v;
}

/** Start recording one show's lookups. */
function begin() {
  // A show built while the registry was missing or unreadable records that fact: the readers short-circuit
  // on a null registry before any per-critic lookup, so without it the entry would replay after the file returns.
  rec = { seen: new Set(), lookups: [['present', '', sigOf(kinds.get('present')(''))]] };
  rec.seen.add('present\0');
}
/** Stop recording; returns the show's lookups [[kind, key, sig], ...]. */
function end() { const r = rec ? rec.lookups : []; rec = null; return r; }
/** True when every recorded lookup still gives the same answer. An unknown kind never matches. */
function matches(lookups) {
  return (lookups || []).every((l) => Array.isArray(l) && l.length === 3 && kinds.has(l[0]) && signatureOf(l[0], l[1]) === l[2]);
}
// The 'all' answer is the whole map: hash it once per loaded file, not once per show.
let _allSig = null;
function signatureOf(kind, key) {
  if (kind === 'all') return _allSig || (_allSig = sigOf(rawCritics()));
  return sigOf(kinds.get(kind)(key));
}

// ---------------------------------------------------------------------------
// Built-in kinds: one critic entry by slug, and the whole map (iteration).
// ---------------------------------------------------------------------------

const criticEntry = defineLookup('critic', (slug) => {
  const c = rawCritics();
  return Object.prototype.hasOwnProperty.call(c, slug) ? c[slug] : undefined;
});
defineLookup('all', () => rawCritics());
defineLookup('present', () => rawRegistry() !== null);

const AFFILIATION_FIELDS = ['displayName', 'primaryOutlet', 'knownOutlets', 'isFreelancer'];
/**
 * One critic's affiliation only (no review counts), or undefined. Counts change on
 * every audit for any critic who gained a review; a reader that needs only who the
 * critic writes for should use this so that churn does not rebuild its shows.
 */
function affiliationOf(entry) {
  if (!entry) return undefined;
  const out = {};
  for (const f of AFFILIATION_FIELDS) if (entry[f] !== undefined) out[f] = entry[f];
  return out;
}
const criticAffiliation = defineLookup('critic-affiliation', (slug) => {
  const c = rawCritics();
  return Object.prototype.hasOwnProperty.call(c, slug) ? affiliationOf(c[slug]) : undefined;
});
const hasAnyCritic = defineLookup('nonempty', () => Object.keys(rawCritics()).length > 0);

function makeView(read, rawEntry) {
  return new Proxy({}, {
    get(_t, prop) { return typeof prop === 'string' ? read(prop) : undefined; },
    has(_t, prop) { return typeof prop === 'string' && read(prop) !== undefined; },
    ownKeys() { return Object.keys(lookup('all', '')); },
    // Enumeration is already covered by the 'all' lookup ownKeys recorded: answer untracked
    // here, or Object.keys/entries would record every critic separately.
    getOwnPropertyDescriptor(_t, prop) {
      const c = rawCritics();
      if (typeof prop !== 'string' || !Object.prototype.hasOwnProperty.call(c, prop)) return undefined;
      return { value: rawEntry(c[prop]), enumerable: true, configurable: true, writable: false };
    },
    set() { throw new Error('critic-registry-reads: the critics view is read-only'); },
    defineProperty() { throw new Error('critic-registry-reads: the critics view is read-only'); },
    deleteProperty() { throw new Error('critic-registry-reads: the critics view is read-only'); },
  });
}

let _affView = null;
/** Like criticsView(), but view[slug] is criticAffiliation(slug). */
function affiliationView() { return _affView || (_affView = makeView(criticAffiliation, affiliationOf)); }

/** Empty check that works on a plain critics object and on either view (views record a 'nonempty' lookup, not 'all'). */
function isEmpty(critics) {
  if (critics === _view || critics === _affView) return !hasAnyCritic('');
  return !critics || typeof critics !== 'object' || Object.keys(critics).length === 0;
}

let _view = null;
/**
 * The critics map as a read-only view: `view[slug]` is a tracked 'critic'
 * lookup (the whole entry, counts included); iterating it records one 'all'
 * dependency. Entries are the raw objects: callers must not mutate them.
 * _meta is not offered through it; nothing in a show's rows may depend on it.
 */
function criticsView() { return _view || (_view = makeView(criticEntry, (e) => e)); }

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
  readUntracked,
  rawRegistry,
  rawCritics,
  criticsView,
  trackedRegistry,
  criticEntry,
  criticAffiliation,
  affiliationView,
  isEmpty,
  defineLookup,
  clearRegistryCache,
  onReset,
  begin,
  end,
  matches,
  // Test seam: stand in a parsed registry (as if the file had been rewritten) without touching data/.
  _internal: { sigOf, kinds, setRaw(obj) { clearRegistryCache(); _raw = obj; } },
};
