// BRO-9240: no code that runs in the browser may import the big data files.
//
// On Dec 11 a small badge in the shared show-cards folder imported
// getAudienceGrade from data-audience.ts, which reads audience-buzz.json,
// shows.json and show-score-urls.json at module load. Because show-cards is
// used by client components on every page, ~10 MB of show data (1.9 MB
// gzipped) landed in a chunk that every page downloaded, the 404 page included.
//
// This test walks the static import graph from every 'use client' file and
// fails if it reaches a data JSON file that is large (or one of the known
// heavy ones when the data copy is absent). Fix a failure by importing the
// pure helper instead (e.g. audience-grade-utils.ts), or by passing the
// values in as props from a server component.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(ROOT, 'src');

// Data files that must never reach the browser bundle, whatever their size on
// this machine (CI may run without the private data copy).
const ALWAYS_HEAVY = new Set([
  'shows.json', 'reviews.json', 'audience-buzz.json', 'audience.json',
  'buzz.json', 'show-score-urls.json', 'grosses-history.json',
  'commercial.json', 'awards.json', 'blog-reviews-for-scoring.json',
]);
const MAX_CLIENT_JSON_BYTES = 150 * 1024;

// Known, pre-existing exceptions: importer -> why it is tolerated for now.
// Each one must name a card. Do not add to this list to get a build green.
const KNOWN_EXCEPTIONS = new Map([
  // Only reached from PlanSheet, which loads lazily when someone opens the
  // plan sheet, so it does not weigh on page load. Still ~2 MB on open.
  ['src/lib/data-showtimes.ts', 'BRO-9241: PlanSheet bundles show-schedules + todaytix-showtimes'],
]);

const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (EXTS.some((e) => name.endsWith(e)) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

function resolveSpec(fromFile, spec) {
  let base;
  if (spec.startsWith('@/')) base = join(SRC, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec);
  else return null; // package import
  if (spec.endsWith('.json')) return base;
  for (const cand of [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => join(base, 'index' + e))]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

// Static, value-level imports and re-exports only. `import type` / `export type`
// are erased by TypeScript; dynamic import() becomes its own lazy chunk.
const IMPORT_RE = /^\s*(?:import|export)\s+(?!type\b)(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm;

function importsOf(file) {
  const src = readFileSync(file, 'utf8');
  const specs = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    // `import { type A, type B } from` erases entirely.
    const stmt = m[0];
    const braces = stmt.match(/\{([^}]*)\}/);
    if (braces && !/^\s*(import|export)\s+\w+\s*,/.test(stmt) && !/\*\s+as/.test(stmt)) {
      const names = braces[1].split(',').map((s) => s.trim()).filter(Boolean);
      if (names.length && names.every((n) => n.startsWith('type '))) continue;
    }
    specs.push(m[1]);
  }
  return specs;
}

function isHeavyJson(p) {
  if (!p.endsWith('.json')) return false;
  const name = p.split('/').pop();
  if (!relative(ROOT, p).startsWith('data/')) return false;
  if (ALWAYS_HEAVY.has(name)) return true;
  return existsSync(p) && statSync(p).size > MAX_CLIENT_JSON_BYTES;
}

function isClientEntry(file) {
  const head = readFileSync(file, 'utf8').slice(0, 400);
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/.test(head);
}

test('no browser code imports a heavy data JSON file (BRO-9240)', () => {
  const files = walk(SRC);
  const entries = files.filter(isClientEntry);
  assert.ok(entries.length > 50, `expected many 'use client' files, found ${entries.length}`);

  const offenders = new Map(); // json -> example chain
  const seen = new Map(); // file -> parent
  const queue = [];
  for (const e of entries) { seen.set(e, null); queue.push(e); }
  while (queue.length) {
    const f = queue.shift();
    if (f.endsWith('.json')) continue;
    for (const spec of importsOf(f)) {
      const r = resolveSpec(f, spec);
      if (!r) continue;
      if (isHeavyJson(r) && !offenders.has(r) && !KNOWN_EXCEPTIONS.has(relative(ROOT, f))) {
        const chain = [relative(ROOT, r)];
        for (let p = f; p; p = seen.get(p)) chain.push(relative(ROOT, p));
        offenders.set(r, chain.reverse().join('\n    -> '));
      }
      if (!seen.has(r)) { seen.set(r, f); queue.push(r); }
    }
  }
  assert.equal(
    offenders.size, 0,
    'Browser code reaches heavy data files (this ships them to every visitor):\n  ' +
      [...offenders.values()].join('\n  '),
  );
});
