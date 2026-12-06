/**
 * land-import-graph.js (BRO-8562): which test files reach a changed file through imports.
 *
 * land-fast-tests.js used to match a test to a changed file only by text: the path, basename or
 * stem written inside the test. A test that imports helper.js, which imports the changed
 * check-paths.js, names neither, so land.yml found the failure 20 minutes later (BRO-8548 was
 * refused three times in an hour by 7 such tests).
 *
 * Edges are file -> file references found in source text:
 *   - relative require('./x'), import './x', import x from './x', export ... from './x', import('./x')
 *   - '@/x' (the tsconfig alias for src/)
 *   - a repo-relative path literal naming an existing code file ('scripts/lib/x.js'), and
 *     path.join/resolve(ROOT, 'scripts', 'lib', 'x.js') argument lists, which is how
 *     tests/unit/enrich-card-acceptance-drafting.test.mjs reaches scripts/enrich-card-acceptance.js
 * A reference to a file that exists at neither the tip nor in the diff (a deleted file counts as
 * existing) is dropped. No parsing beyond regexes: a missed edge only means the old behaviour.
 */
'use strict';

const path = require('path');

const CODE_EXT = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'];
const SCAN_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx)$/;

const SPEC_RES = [
  /\brequire\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
  /\bimport\s*\(\s*(['"`])([^'"`\n]+)\1\s*\)/g,
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"`])([^'"`\n]+)\1/g,
  /^\s*import\s*(['"`])([^'"`\n]+)\1/gm,
];
const JOIN_RE = /\b(?:join|resolve)\s*\(([^()]*)\)/g;
const LITERAL_RE = /(['"`])([^'"`\n\s]*\/[^'"`\n\s]*)\1/g;

/** specifier relative to <fromFile> (or '@/...') -> the existing repo file it names, or null. */
function resolveSpec(fromFile, spec, exists) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  else if (spec.startsWith('@/')) base = 'src/' + spec.slice(2);
  else return null;
  return probe(base, exists);
}

function probe(base, exists) {
  if (SCAN_RE.test(base) && exists(base)) return base;
  for (const e of CODE_EXT) if (exists(base + e)) return base + e;
  // ESM TypeScript imports name the .js a .ts file compiles to.
  if (/\.m?js$/.test(base)) { const stem = base.replace(/\.m?js$/, ''); for (const e of ['.ts', '.tsx']) if (exists(stem + e)) return stem + e; }
  for (const e of CODE_EXT) if (exists(base + '/index' + e)) return base + '/index' + e;
  return null;
}

/** Repo files a source text refers to. */
function referencesIn(file, text, exists) {
  const out = new Set();
  const add = (t) => { if (t && t !== file) out.add(t); };
  for (const re of SPEC_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) add(resolveSpec(file, m[2], exists));
  }
  JOIN_RE.lastIndex = 0;
  let j;
  while ((j = JOIN_RE.exec(text))) {
    const parts = [...j[1].matchAll(/(['"`])([^'"`\n]*)\1/g)].map((m) => m[2]).filter(Boolean);
    // Drop leading '..' / '.' segments: the base is the file's own dir or the repo root, both unknown here.
    while (parts.length && (parts[0] === '..' || parts[0] === '.')) parts.shift();
    if (!parts.length) continue;
    const joined = path.posix.normalize(parts.join('/'));
    if (!SCAN_RE.test(joined)) continue;
    if (exists(joined)) add(joined);
    // path.join(__dirname, 'x.js') names a file beside this one.
    const beside = path.posix.join(path.posix.dirname(file), joined);
    if (exists(beside)) add(beside);
  }
  LITERAL_RE.lastIndex = 0;
  let l;
  while ((l = LITERAL_RE.exec(text))) {
    const lit = l[2];
    if (!SCAN_RE.test(lit) || lit.startsWith('.') || lit.startsWith('/')) continue;
    if (exists(lit)) add(lit);
  }
  return out;
}

/**
 * files: repo paths to scan (the code files of the tree); extraExisting: paths that count as existing
 * although absent from the tree (files the diff deletes). readText(file) -> source.
 * -> { reverse: Map(file -> Set(files that reference it)), scanned, ms }
 */
function buildImportGraph({ files, readText, extraExisting = [] }) {
  const t0 = Date.now();
  const set = new Set(files.filter((f) => SCAN_RE.test(f)));
  for (const f of extraExisting) set.add(f);
  const exists = (f) => set.has(f);
  const reverse = new Map();
  let scanned = 0;
  for (const f of set) {
    let text;
    try { text = readText(f); } catch { continue; }
    scanned++;
    for (const dep of referencesIn(f, text, exists)) {
      if (!reverse.has(dep)) reverse.set(dep, new Set());
      reverse.get(dep).add(f);
    }
  }
  return { reverse, scanned, ms: Date.now() - t0 };
}

/**
 * Breadth-first from the changed files along reverse edges, up to maxDist hops.
 * -> Map(file -> { dist, via }) for every reached file that is not itself a changed file;
 * via is the changed file the shortest chain starts from.
 */
// A changed file with more direct importers than this is a hub (review-guards.js has 172 importing tests):
// only its direct importers are followed, and they are flagged so the selector ranks them below name matches.
const HUB_FANIN = 30;

function reachedFrom(graph, changed, maxDist = 3, hubLimit = HUB_FANIN) {
  const seen = new Map();
  const changedSet = new Set(changed);
  let frontier = changed.map((c) => ({ file: c, root: c, hub: (graph.reverse.get(c) || new Set()).size > hubLimit }));
  for (let dist = 1; dist <= maxDist && frontier.length; dist++) {
    const next = [];
    for (const { file, root, hub } of frontier) {
      for (const importer of graph.reverse.get(file) || []) {
        if (changedSet.has(importer)) continue;
        const prev = seen.get(importer);
        // A hub root's hit never blocks a non-hub root that reaches the same file (changed-file order must not matter).
        if (prev && !(prev.hub && !hub)) continue;
        seen.set(importer, { dist, via: root, from: file, hub: !!hub });
        if (!hub) next.push({ file: importer, root, hub: false });
      }
    }
    frontier = next;
  }
  return seen;
}

module.exports = { HUB_FANIN, buildImportGraph, reachedFrom, referencesIn, resolveSpec, CODE_EXT };
