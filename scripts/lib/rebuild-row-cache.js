'use strict';

/**
 * Per-show row cache for rebuild-all-reviews.js (BRO-8503, press night under 15 min).
 *
 * The rebuild's expensive part is its per-show loop over ~54k review-text files.
 * A press-night rebuild-fast run changes one or two shows, yet re-ran that loop
 * for every show (~8 min). This cache records, for each show, everything its loop
 * iteration ADDED to the run's shared state (rows pushed to allReviews, stats
 * counters and exclusions, global audit arrays, outlet market sets, cross-show
 * fingerprint claims) together with a signature of that show's inputs. On the
 * next run a show whose signature still matches is replayed instead of
 * re-processed. Every pass after the loop (prior-run inheritance, lease and lane
 * carry-over, manual-entry merge, the final dedups, the URL-wipe hold) still runs
 * over the full row set exactly as a full rebuild does, so they need no special
 * handling.
 *
 * Validity, in three layers. Any failure means "process this show for real":
 *   1. Whole-cache manifest: every repo file the previous run read with
 *      fs.readFileSync or require() (code, configs, data files; review-text show
 *      folders, reviews.json and node_modules excluded) is re-hashed, plus the
 *      values of every env var those sources name, plus the Node major. One
 *      mismatch discards the cache. Entries older than maxAgeMs are discarded
 *      too, which bounds date-dependent guards (opening windows) on shows whose
 *      inputs never changed.
 *   2. Show signature: the show's own files (post pre-pass), its shows.json entry,
 *      the files and entries of every linked show (same title, earlier/later run,
 *      shared review URL) and its own rows in the previous reviews.json (the
 *      BRO-7296 grandfather gate reads them).
 *   3. Fingerprint lookups: the cross-show fullText fingerprint map is built
 *      during the loop in show order, so each lookup the show made is recorded
 *      with what it found, and replay requires the map to answer the same now.
 *
 * Off by default. REBUILD_ROW_CACHE=on reads and writes the cache; =write only
 * writes it (a full run that seeds the next one); anything else is off.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const registryReads = require('./critic-registry-reads');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PATH = path.join(REPO_ROOT, '.cache', 'rebuild-row-cache.json');
const FORMAT = 6; // 6: failed-fetches.json and nyt-critics-picks.json answers recorded per show as regLookups, the files left out of the manifest (BRO-7766); 5: per-show critic-registry lookups (regLookups) replace the registry's whole-file hash (BRO-8543); 4: 4: global key stored per part (globalParts) so a miss names the part; 3: env values hashed (2 stored them raw); 2: per-show Set additions, recorded side effects, tracked dir listings
const DEFAULT_MAX_AGE_MS = 6 * 3600 * 1000;

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

// ---------------------------------------------------------------------------
// Delta capture: what one show's iteration added to a shared value.
// Numbers record (after - before); arrays record appended items; Sets record every
// value the show add()ed, present already or not (a later replay must not depend on
// an earlier show having added it first);
// plain objects recurse, and a key that did not exist records its whole value.
// Anything else that changed (a Map, a class instance) makes the show uncacheable.
// ---------------------------------------------------------------------------

class Uncacheable extends Error {}

function isPlain(v) {
  return v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

function snapshot(v) {
  if (typeof v === 'number') return { n: v };
  if (v === null || typeof v !== 'object') return { v };
  if (Array.isArray(v)) return { a: v.length };
  if (v instanceof Set) {
    const added = [];
    const origAdd = Set.prototype.add;
    Object.defineProperty(v, 'add', { configurable: true, writable: true, value: function recordingAdd(x) { added.push(x); return origAdd.call(this, x); } });
    wrappedSets.push(v);
    return { s: v.size, added, ref: v };
  }
  if (isPlain(v)) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = snapshot(v[k]);
    return { o };
  }
  return { x: v, d: opaqueDigest(v) };
}

// Sets whose add() snapshot() wrapped; unwrapSets() restores Set.prototype.add on them.
const wrappedSets = [];
function unwrapSets() { for (const s of wrappedSets.splice(0)) delete s.add; }

// A Map or class instance cannot be replayed; a digest lets diff() notice that it was changed in place.
function opaqueDigest(v) {
  try { return v instanceof Map ? JSON.stringify([...v.entries()]) : JSON.stringify(v); } catch { return 'unserializable'; }
}

// JSON form of a value that may hold Sets (outlet market evidence) or undefined.
function encode(v) {
  if (v instanceof Set) return { $Set: [...v].map(encode) };
  if (Array.isArray(v)) return v.map(encode);
  if (isPlain(v)) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = encode(v[k]);
    return o;
  }
  if (v !== null && typeof v === 'object') throw new Uncacheable(`non-plain value ${Object.prototype.toString.call(v)}`);
  return v;
}

function decode(v) {
  if (Array.isArray(v)) return v.map(decode);
  if (isPlain(v)) {
    if (Array.isArray(v.$Set) && Object.keys(v).length === 1) return new Set(v.$Set.map(decode));
    const o = {};
    for (const k of Object.keys(v)) o[k] = decode(v[k]);
    return o;
  }
  return v;
}

/** Delta from `snap` (taken before) to `after`, or null when nothing changed. */
function diff(snap, after) {
  if ('n' in snap) {
    if (typeof after !== 'number') throw new Uncacheable('number changed type');
    return after === snap.n ? null : { dn: after - snap.n };
  }
  if ('v' in snap) {
    if (after === snap.v) return null;
    if (after !== null && typeof after === 'object' && !isPlain(after) && !Array.isArray(after) && !(after instanceof Set)) throw new Uncacheable('scalar became object');
    return { set: encode(after) };
  }
  if ('a' in snap) {
    if (!Array.isArray(after) || after.length < snap.a) throw new Uncacheable('array shrank or changed type');
    return after.length === snap.a ? null : { push: encode(after.slice(snap.a)) };
  }
  if ('s' in snap) {
    if (after !== snap.ref || after.size < snap.s) throw new Uncacheable('set replaced or shrank');
    const uniq = [...new Set(snap.added)];
    return uniq.length ? { add: encode(uniq) } : null;
  }
  if ('o' in snap) {
    if (!isPlain(after)) throw new Uncacheable('object changed type');
    const out = {};
    let any = false;
    for (const k of Object.keys(snap.o)) {
      if (!(k in after)) throw new Uncacheable(`key ${k} deleted`);
      const d = diff(snap.o[k], after[k]);
      if (d) { out[k] = d; any = true; }
    }
    for (const k of Object.keys(after)) {
      if (!(k in snap.o)) { out[k] = { neu: encode(after[k]) }; any = true; }
    }
    return any ? { o: out } : null;
  }
  if (snap.x !== after) throw new Uncacheable('opaque value replaced');
  if (opaqueDigest(after) !== snap.d) throw new Uncacheable('opaque value changed in place');
  return null;
}

/**
 * A key the recorded show created. If an earlier show in this run already made the
 * same key, merge (add numbers, append arrays, union Sets, recurse into objects)
 * instead of overwriting what that show put there. A full run would have reached
 * the same value by doing the show's increments on top of the earlier ones.
 */
function mergeNew(target, value) {
  if (target === undefined) return value;
  if (typeof target === 'number' && typeof value === 'number') return target + value;
  if (Array.isArray(target) && Array.isArray(value)) { for (const x of value) target.push(x); return target; }
  if (target instanceof Set && value instanceof Set) { for (const x of value) target.add(x); return target; }
  if (isPlain(target) && isPlain(value)) {
    for (const k of Object.keys(value)) target[k] = mergeNew(target[k], value[k]);
    return target;
  }
  return value;
}

/** Apply a delta from diff() to `target` in place; returns the (possibly new) value. */
function apply(target, delta) {
  if (!delta) return target;
  if ('dn' in delta) return (typeof target === 'number' ? target : 0) + delta.dn;
  if ('set' in delta) return decode(delta.set);
  if ('neu' in delta) return mergeNew(target, decode(delta.neu));
  if ('push' in delta) { const arr = Array.isArray(target) ? target : []; for (const x of decode(delta.push)) arr.push(x); return arr; }
  if ('add' in delta) { const s = target instanceof Set ? target : new Set(); for (const x of decode(delta.add)) s.add(x); return s; }
  if ('o' in delta) {
    const obj = isPlain(target) ? target : {};
    for (const k of Object.keys(delta.o)) obj[k] = apply(obj[k], delta.o[k]);
    return obj;
  }
  return target;
}

// ---------------------------------------------------------------------------
// Input manifest: every repo file the run read, re-hashed on the next run.
// ---------------------------------------------------------------------------

const SIDE_EFFECT_ONLY_INPUTS = () => [path.join(REPO_ROOT, 'data', 'audit', 'stage-latency.jsonl'), process.env.STAGE_LATENCY_LOG]
  .filter(Boolean).map(p => path.resolve(p));

// Read before the show loop only to compute an answer every show signature already carries, and rewritten
// far more often than that answer changes. The opening-night lease file: the lane renews leases all press
// night, while the loop only uses leasedShowIds, which each signature holds ('leased' / linked 'absent')
// (BRO-7766: its whole-file hash discarded the cache on press nights). A file listed here must never be
// read inside the show loop; tests/unit/rebuild-row-cache-hot-inputs.test.mjs pins the lease reads.
const SIGNATURE_CARRIED_INPUTS = () => [path.join(REPO_ROOT, 'data', 'opening-night', 'leases.json'), process.env.OPENING_NIGHT_LEASES_FILE]
  .filter(Boolean).map(p => path.resolve(p));

function isTrackedPath(abs, reviewTextsDir) {
  if (!abs.startsWith(REPO_ROOT + path.sep)) return false;
  const rel = path.relative(REPO_ROOT, abs);
  if (rel.split(path.sep).includes('node_modules')) return false;
  if (rel.startsWith('.cache' + path.sep) || rel.startsWith('.git' + path.sep)) return false;
  if (abs === path.join(REPO_ROOT, 'data', 'reviews.json')) return false; // covered per show (signature layer 2)
  // shows.json changes every CI half hour. Each show's own entry and its linked shows' entries are in its
  // signature, and every show's id/title/category is in the global key, so a whole-file hash would only
  // throw the cache away on unrelated edits (a status flip of the press-night show itself, for one).
  if (abs === path.join(REPO_ROOT, 'data', 'shows.json')) return false;
  // Read only by side-effect code (held/excluded stage events), which runs live on replay
  // through rowCache.effect(), so it never shapes a cached row. The rebuild also appends to
  // it after the save, so hashing it would discard the cache on every run (BRO-8503).
  if (SIDE_EFFECT_ONLY_INPUTS().includes(abs)) return false;
  if (SIGNATURE_CARRIED_INPUTS().includes(abs)) return false;
  const rt = reviewTextsDir && path.resolve(reviewTextsDir);
  // A show folder is covered by its signature; root files of review-texts (failed-fetches.json) are not.
  if (rt && abs.startsWith(rt + path.sep) && path.relative(rt, abs).includes(path.sep)) return false;
  return true;
}

/** A repo-relative manifest path under data/ (BRO-7766: such a file discarding the cache is worth an annotation). */
function isDataInput(rel) { return String(rel).split(/[\\/]/)[0] === 'data'; }

function hashFile(p) {
  try { return sha1(fs.readFileSync(p)); } catch { return null; }
}

function hashDir(p) {
  try { return sha1(fs.readdirSync(p).map(String).sort().join('\n')); } catch { return null; }
}

// Env values are stored hashed: tracked files read API keys and tokens, and the cache
// file is uploaded as a GitHub Actions cache entry (BRO-8503 stage 2 review).
function envValueHash(v) {
  return v === undefined ? null : sha1(`env:${v}`);
}

const ENV_SKIP = /^(REBUILD_ROW_CACHE|GITHUB_|RUNNER_|ACTIONS_)/;
function envNamesIn(files) {
  const names = new Set();
  for (const f of files) {
    if (!/\.(c?js|mjs)$/.test(f)) continue;
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of src.matchAll(/process\.env(?:\.([A-Za-z0-9_]+)|\[\s*['"]([A-Za-z0-9_]+)['"]\s*\])/g)) {
      const n = m[1] || m[2];
      if (!ENV_SKIP.test(n)) names.add(n);
    }
  }
  return [...names].sort();
}

// ---------------------------------------------------------------------------
// The cache object used by rebuild-all-reviews.js.
// ---------------------------------------------------------------------------

/**
 * Start recording which repo files this process reads (fs.readFileSync) and which
 * review-text show folders it writes (pre-pass normalization). Call it before the
 * rebuild loads its other modules so their load-time reads are seen. A no-op
 * unless the cache is enabled.
 */
function startReadTracking({ reviewTextsDir, env = process.env } = {}) {
  const readPaths = new Set();
  const dirPaths = new Set();
  const writtenShows = new Set();
  if (modeFromEnv(env) === 'off') return { readPaths, dirPaths, writtenShows, stop() {} };
  const rt = reviewTextsDir ? path.resolve(reviewTextsDir) : null;
  const toAbs = (p) => (typeof p === 'string' ? path.resolve(p) : (p instanceof URL ? path.resolve(p.pathname) : null));
  const noteWrite = (p) => {
    const abs = toAbs(p);
    if (!abs || !rt || !abs.startsWith(rt + path.sep)) return;
    const rel = path.relative(rt, abs).split(path.sep);
    if (rel.length > 1) writtenShows.add(rel[0]);
  };
  const orig = { readFileSync: fs.readFileSync, existsSync: fs.existsSync, readdirSync: fs.readdirSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync, unlinkSync: fs.unlinkSync };
  fs.readFileSync = function trackedReadFileSync(p, ...rest) {
    const abs = toAbs(p);
    // critic-registry-reads loads the registry untracked: its lookups are recorded per show instead (BRO-8543).
    if (abs && !registryReads.readingUntracked() && isTrackedPath(abs, reviewTextsDir)) readPaths.add(abs);
    return orig.readFileSync.call(this, p, ...rest);
  };
  // A file checked with existsSync is hashed like a read one (a missing file hashes to null,
  // so it appearing later invalidates). A listed directory records its sorted names. The
  // review-texts root is skipped: its listing is the run's show order, already in the global key.
  fs.existsSync = function trackedExistsSync(p) {
    const abs = toAbs(p);
    if (abs && !registryReads.readingUntracked() && isTrackedPath(abs, reviewTextsDir)) readPaths.add(abs);
    return orig.existsSync.call(this, p);
  };
  fs.readdirSync = function trackedReaddirSync(p, ...rest) {
    const abs = toAbs(p);
    // Nothing at or under the review-texts root: the root listing is the show order (in the
    // global key) and a show folder's listing is in that show's signature. Tracking a show
    // folder here would throw the whole cache away when one show gets a review (BRO-8503).
    const underTexts = rt && (abs === rt || (abs && abs.startsWith(rt + path.sep)));
    if (abs && !underTexts && isTrackedPath(abs, reviewTextsDir)) dirPaths.add(abs);
    return orig.readdirSync.call(this, p, ...rest);
  };
  fs.writeFileSync = function trackedWriteFileSync(p, ...rest) { noteWrite(p); return orig.writeFileSync.call(this, p, ...rest); };
  fs.renameSync = function trackedRenameSync(a, b) { noteWrite(a); noteWrite(b); return orig.renameSync.call(this, a, b); };
  fs.unlinkSync = function trackedUnlinkSync(p) { noteWrite(p); return orig.unlinkSync.call(this, p); };
  return { readPaths, dirPaths, writtenShows, stop() { Object.assign(fs, orig); } };
}

function modeFromEnv(env = process.env) {
  const v = String(env.REBUILD_ROW_CACHE || '').toLowerCase();
  if (v === 'on' || v === 'write') return v;
  return 'off';
}

// Reserve a fresh private file. A collision always selects a new name,
// never an attempt to take over or clean up an existing writer's path.
function reserveCacheFile(cachePath) {
  for (let attempt = 0; ; attempt++) {
    const file = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      return { file, fd: fs.openSync(file, 'wx', 0o600) };
    } catch (e) {
      if (e.code !== 'EEXIST' || attempt >= 2) throw e;
    }
  }
}

function stillOwnsFile(file, identity) {
  if (!identity) return false;
  const current = fs.lstatSync(file, { bigint: true });
  return current.isFile() && current.dev === identity.dev && current.ino === identity.ino;
}

function createRowCache(opts = {}) {
  const mode = opts.mode || modeFromEnv(opts.env);
  const cachePath = opts.cachePath || process.env.REBUILD_ROW_CACHE_PATH || DEFAULT_PATH;
  const envIn = opts.env || process.env;
  const maxAgeMs = opts.maxAgeMs != null ? opts.maxAgeMs : Number(envIn.REBUILD_ROW_CACHE_MAX_AGE_H || 6) * 3600 * 1000;
  const effectHandlers = opts.effects || {};
  const now = opts.now || (() => Date.now());
  const reviewTextsDir = opts.reviewTextsDir || null;
  const log = opts.log || ((m) => console.log(m));
  let entries = {};          // showId -> entry (loaded, valid)
  const fresh = {};          // showId -> entry to save
  let loadReason = 'off';
  let changedInputs = [];    // manifest files/dirs whose hash no longer matched (why the whole cache was discarded)
  let loadedFiles = [];      // repo-relative files of the loaded manifest (kept so lazily-read inputs stay tracked)
  let loadedDirs = [];       // same, for listed directories
  let curEffects = null;     // side effects recorded for the show being processed
  let loadedBornAt = null;   // when the oldest replayed entry was recorded
  const counts = { replayed: 0, rebuilt: 0, uncacheable: 0, missReasons: {} };

  const readPaths = (opts.tracker && opts.tracker.readPaths) || new Set();
  const writtenShows = (opts.tracker && opts.tracker.writtenShows) || new Set();
  const dirPaths = (opts.tracker && opts.tracker.dirPaths) || new Set();

  function currentManifestFiles() {
    const files = new Set(readPaths);
    for (const k of Object.keys(require.cache)) if (isTrackedPath(k, reviewTextsDir)) files.add(k);
    return [...files].sort();
  }

  function buildManifest(files, dirs) {
    const hashes = {};
    for (const f of files) hashes[path.relative(REPO_ROOT, f)] = hashFile(f);
    const dirHashes = {};
    for (const d of dirs) dirHashes[path.relative(REPO_ROOT, d)] = hashDir(d);
    const env = {};
    for (const n of envNamesIn(files)) env[n] = envValueHash(process.env[n]);
    return { node: process.versions.node.split('.')[0], files: hashes, dirs: dirHashes, env };
  }

  /**
   * The global key may be a string or an object of named parts ({ day, skip }). With parts,
   * each part's hash is saved too, so a mismatch names the part that changed.
   */
  function keyOf(globalKey) {
    if (globalKey === null || typeof globalKey !== 'object') return { key: String(globalKey), parts: null };
    const parts = {};
    for (const k of Object.keys(globalKey).sort()) parts[k] = sha1(JSON.stringify(globalKey[k]));
    return { key: sha1(JSON.stringify(parts)), parts };
  }

  function load(globalKeyIn) {
    const { key: globalKey, parts: globalParts } = keyOf(globalKeyIn);
    if (mode !== 'on') { loadReason = mode === 'write' ? 'write-only mode' : 'off'; return; }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch (e) {
      // summary() reaches public CI logs. A parser error can quote private input.
      const reason = e instanceof SyntaxError ? 'invalid JSON'
        : e.code === 'ENOENT' ? 'ENOENT' : 'read failed';
      loadReason = `no cache (${reason})`;
      return;
    }
    if (!raw || raw.format !== FORMAT) { loadReason = 'format changed'; return; }
    if (raw.globalKey !== globalKey) {
      const was = raw.globalParts || {};
      const diff = globalParts ? Object.keys({ ...was, ...globalParts }).filter(k => was[k] !== globalParts[k]).sort() : [];
      loadReason = `global key changed${diff.length ? `: ${diff.join(', ')}` : ''}`;
      return;
    }
    if (!(now() - (raw.bornAt || raw.savedAt) <= maxAgeMs)) { loadReason = `cache older than ${Math.round(maxAgeMs / 3600000)}h`; return; }
    const m = raw.manifest || {};
    if (m.node !== process.versions.node.split('.')[0]) { loadReason = 'node major changed'; return; }
    const changed = Object.entries(m.files || {}).filter(([rel, h]) => hashFile(path.join(REPO_ROOT, rel)) !== h).map(([rel]) => rel);
    for (const [rel, h] of Object.entries(m.dirs || {})) if (hashDir(path.join(REPO_ROOT, rel)) !== h) changed.push(`${rel}/`);
    if (changed.length) { changedInputs = changed; loadReason = `input changed: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` (+${changed.length - 5} more)` : ''}`; return; }
    for (const [n, v] of Object.entries(m.env || {})) {
      if (envValueHash(process.env[n]) !== v) { loadReason = `env changed: ${n}`; return; }
    }
    entries = raw.entries || {};
    loadedFiles = Object.keys(m.files || {});
    loadedDirs = Object.keys(m.dirs || {});
    loadedBornAt = raw.bornAt || raw.savedAt;
    loadReason = `loaded ${Object.keys(entries).length} show(s)`;
  }

  /**
   * Wrap one show's loop iteration. `run()` is the real iteration. `shared` names
   * the values to capture: { name: () => currentValue }. `setShared(name, v)`
   * writes a replayed value back (for a name whose value is replaced, not mutated).
   * `rows()` returns allReviews; `fp` is the recording fingerprint-map facade.
   */
  /** A cache entry that parses but is not the shape processShow writes must never be half-applied. */
  function validEntry(e) {
    return isPlain(e) && typeof e.sig === 'string' && isPlain(e.deltas)
      && Array.isArray(e.rows) && e.rows.every(r => Array.isArray(r) && r.length === 2)
      && Array.isArray(e.fpLookups) && Array.isArray(e.fpOps) && Array.isArray(e.regLookups)
      && Array.isArray(e.effects) && e.effects.every(x => Array.isArray(x) && x.length === 2 && typeof effectHandlers[x[0]] === 'function' && Array.isArray(x[1]));
  }

  /**
   * A side effect outside the run's in-memory state (the exclusion JSONL, opening-night
   * stage events). Runs the handler now and, while a show is being recorded, keeps the
   * call so a replay of that show performs it again.
   */
  function effect(name, args) {
    const h = effectHandlers[name];
    if (typeof h !== 'function') throw new Error(`row cache: no effect handler ${name}`);
    if (curEffects) {
      try { curEffects.push([name, encode(args)]); } catch (e) { if (!(e instanceof Uncacheable)) throw e; curEffects.bad = e.message; }
    }
    return h(...args);
  }

  function processShow(showId, sig, { run, shared, setShared, allReviews, onRow, fp }) {
    if (mode === 'off') { counts.rebuilt++; run(); return; }
    const hit = entries[showId];
    let why = null;
    if (!hit) why = 'new show';
    else if (!validEntry(hit)) why = 'malformed entry';
    else if (hit.sig !== sig) why = 'inputs changed';
    else if (!fp.matches(hit.fpLookups)) why = 'cross-show fingerprint owner changed';
    else if (!registryReads.matches(hit.regLookups)) why = 'critic registry answer changed';
    if (!why) {
      for (const [name, delta] of Object.entries(hit.deltas)) {
        const cur = shared[name]();
        const next = apply(cur, delta);
        if (next !== cur) setShared(name, next);
      }
      for (const [file, row] of hit.rows) { const r = decode(row); allReviews.push(r); onRow(r, file); }
      fp.replay(hit.fpOps);
      for (const [name, args] of hit.effects) effectHandlers[name](...decode(args));
      fresh[showId] = hit;
      counts.replayed++;
      return;
    }
    counts.missReasons[why] = (counts.missReasons[why] || 0) + 1;
    const snaps = {};
    let cacheable = true;
    try { for (const [name, get] of Object.entries(shared)) snaps[name] = snapshot(get()); } catch { cacheable = false; unwrapSets(); }
    const rowStart = allReviews.length;
    fp.begin();
    registryReads.begin();
    const effects = [];
    curEffects = effects;
    try {
      run();
    } finally {
      curEffects = null;
      const rec = fp.end();
      const regLookups = registryReads.end();
      counts.rebuilt++;
      try {
        if (cacheable) {
          try {
            if (effects.bad) throw new Uncacheable(`side effect not recordable (${effects.bad})`);
            const deltas = {};
            for (const [name, get] of Object.entries(shared)) {
              const d = diff(snaps[name], get());
              if (d) deltas[name] = d;
            }
            const rows = allReviews.slice(rowStart).map(r => [opts.fileOf ? opts.fileOf(r) : null, encode(r)]);
            fresh[showId] = { sig, deltas, rows, fpLookups: rec.lookups, fpOps: rec.ops, regLookups, effects: effects.slice() };
          } catch (e) {
            if (!(e instanceof Uncacheable)) throw e;
            counts.uncacheable++;
            log(`  [row-cache] ${showId}: not cached (${e.message})`);
          }
        } else {
          counts.uncacheable++;
        }
      } finally {
        unwrapSets();
      }
    }
  }

  /** Never save these shows' entries this run (their files were rewritten mid-run, so a later run reads different bytes before the loop). */
  function drop(showIds) {
    let n = 0;
    for (const id of showIds) if (fresh[id]) { delete fresh[id]; n++; }
    return n;
  }

  function save(globalKeyIn) {
    if (mode === 'off') return false;
    const { key: globalKey, parts: globalParts } = keyOf(globalKeyIn);
    // Union with the loaded manifest: a replayed show's inputs may be read lazily, only
    // when that show is really processed, so this run alone would not list them.
    const files = [...new Set([...currentManifestFiles(), ...(counts.replayed ? loadedFiles.map(rel => path.join(REPO_ROOT, rel)) : [])])].sort();
    const dirs = [...new Set([...dirPaths, ...(counts.replayed ? loadedDirs.map(rel => path.join(REPO_ROOT, rel)) : [])])].sort();
    // Replayed entries keep their original age, so maxAge forces a full rebuild.
    const bornAt = counts.replayed && loadedBornAt ? loadedBornAt : now();
    const out = { format: FORMAT, savedAt: now(), bornAt, globalKey, globalParts, manifest: buildManifest(files, dirs), entries: fresh };
    let tmp, identity;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      tmp = reserveCacheFile(cachePath);
      try {
        identity = fs.fstatSync(tmp.fd, { bigint: true });
        fs.writeFileSync(tmp.fd, JSON.stringify(out));
      } finally { fs.closeSync(tmp.fd); }
      if (!stillOwnsFile(tmp.file, identity)) throw new Error('Temporary file changed');
      fs.renameSync(tmp.file, cachePath);
      return true;
    } catch (e) {
      if (tmp) {
        try {
          if (stillOwnsFile(tmp.file, identity)) fs.unlinkSync(tmp.file);
        } catch { /* Keep the original failure. */ }
      }
      // A failed save must still fail the run. Filesystem errors include private paths.
      const code = ['EACCES', 'ENOENT', 'EEXIST', 'ENOSPC', 'EROFS', 'EIO', 'EPERM'].includes(e.code) ? ` (${e.code})` : '';
      throw new Error(`Row cache write failed${code}`);
    }
  }

  function summary() {
    const miss = Object.entries(counts.missReasons).map(([k, v]) => `${v} ${k}`).join(', ');
    return `mode=${mode}; cache: ${loadReason}; replayed ${counts.replayed}, rebuilt ${counts.rebuilt}${miss ? ` (${miss})` : ''}${counts.uncacheable ? `, ${counts.uncacheable} not cacheable` : ''}`;
  }

  /**
   * BRO-7766: a data file in the manifest that changed discarded every cached show. Code edits are an
   * expected miss; a data file that changes on most runs (failed-fetches.json, nyt-critics-picks.json
   * did on ~50 of 60 runs) means its readers belong behind per-show lookups. Returns those data paths.
   */
  function discardedByData() { return changedInputs.filter(isDataInput); }

  return { mode, load, processShow, effect, drop, save, summary, discardedByData, counts, writtenShows, get enabled() { return mode !== 'off'; } };
}

/**
 * Recording facade over the cross-show fingerprint Map. Inside a show the loop
 * calls get/set/pushCopy through it; lookups are recorded with what they found,
 * and set/pushCopy as ops to replay.
 */
function createFingerprintRecorder(map) {
  let rec = null;
  const sigOf = (e) => (e ? JSON.stringify(e) : null);
  return {
    get(fp) {
      const e = map.get(fp);
      if (rec && !rec.seen.has(fp)) { rec.seen.add(fp); rec.lookups.push([fp, sigOf(e)]); }
      return e;
    },
    set(fp, value) { map.set(fp, value); if (rec) rec.ops.push(['set', fp, value]); },
    pushCopy(fp, existing, copy) {
      if (!existing.copies) existing.copies = [{ showId: existing.showId, file: existing.file, url: existing.url, isCombinedReview: existing.isCombinedReview, combinedWith: existing.combinedWith }];
      existing.copies.push(copy);
      if (rec) rec.ops.push(['copy', fp, copy]);
    },
    begin() { rec = { seen: new Set(), lookups: [], ops: [] }; },
    end() { const r = rec || { lookups: [], ops: [] }; rec = null; return { lookups: r.lookups, ops: r.ops.map(o => JSON.parse(JSON.stringify(o))) }; },
    matches(lookups) {
      // A lookup made after this show's own set of the same fp saw its own entry; replay re-creates it.
      return (lookups || []).every(([fp, sig]) => sigOf(map.get(fp)) === sig);
    },
    replay(ops) {
      for (const [op, fp, value] of ops || []) {
        if (op === 'set') map.set(fp, JSON.parse(JSON.stringify(value)));
        else { const e = map.get(fp); if (e) this.pushCopy(fp, e, JSON.parse(JSON.stringify(value))); }
      }
    },
  };
}

/**
 * Global-key part for the live cross-show excerpt check (BRO-8543). With
 * DRY_RUN_CROSS_SHOW=false, excerptMentionsWrongShow() suppresses excerpts naming
 * ANY other show's title, so every show's rows depend on the whole title list;
 * in dry run (the default) the check only logs and rows never depend on it.
 * `titles` is excerpt-validation's getMatchableTitles() Map (id -> { title }).
 */
function crossShowTitlesPart(crossShowDryRun, titles) {
  if (crossShowDryRun) return null;
  const list = [...(titles || new Map())].map(([id, t]) => `${id}\u0001${t && t.title}`).sort();
  return sha1(list.join('\n'));
}

/** sha1 over a show folder: sorted file names and bytes. Missing folder -> 'none'. */
function digestShowDir(dir) {
  let names;
  try { names = fs.readdirSync(dir).sort(); } catch { return 'none'; }
  const h = crypto.createHash('sha1');
  for (const n of names) {
    const p = path.join(dir, n);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    h.update(n + '\0');
    h.update(fs.readFileSync(p));
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * Shows whose inputs can change `showId`'s rows: same normalized title (cross-market
 * relay index, OB->Broadway transfer guard, multi-production guards), earlier/later
 * runs (prior-run siblings, both directions) and shows sharing one of its review URLs.
 */
function linkedShows(showId, { titleGroups, titleKeyOf, priorLinks, urlPartners }) {
  const out = new Set();
  const tk = titleKeyOf.get(showId);
  for (const id of (tk && titleGroups.get(tk)) || []) out.add(id);
  for (const id of priorLinks.get(showId) || []) out.add(id);
  for (const id of urlPartners.get(showId) || []) out.add(id);
  out.delete(showId);
  return [...out].sort();
}

module.exports = {
  createRowCache,
  startReadTracking,
  createFingerprintRecorder,
  crossShowTitlesPart,
  digestShowDir,
  linkedShows,
  modeFromEnv,
  sha1,
  _internal: { snapshot, diff, apply, encode, decode, isTrackedPath, isDataInput, Uncacheable, DEFAULT_MAX_AGE_MS },
};
