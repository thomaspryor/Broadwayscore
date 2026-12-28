#!/usr/bin/env node
/**
 * Post-build check (BRO-8155, BRO-9804):
 *  1. A route whose compiled code reads a big data file with fs must have that file
 *     in its trace, or the route answers 500 in production.
 *  2. A route whose module graph imports a stand-in (READERS_FILE, written by the
 *     build) must have that stand-in's runtime copy in its own trace. Same 500.
 *  3. No server chunk may carry a big data file inside its JavaScript. Parsing a
 *     50 MB one cost a cold server ~5 s before its first byte.
 *  4. Only a declared reader (REVIEWS_JSON_FS_READERS) may ship data/reviews.json beside
 *     its runtime copy. Together they are 94 MB; api/health/drift did, passed the 180 MB
 *     limit as data grew, and every deploy failed on 2026-12-27 (BRO-10023).
 *
 * Usage: node scripts/lib/check-trace-runtime-reads.js [.next dir]
 * Exit 0 ok, 1 a problem above, 2 no build output.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const { READERS_FILE, RUNTIME_JSON, runtimeCopyFor, swappedFiles } = require('./runtime-json');
const { REVIEWS_JSON_FS_READERS } = require('./trace-route-excludes');

// A compiled fs read names the file as path.join(.., 'data', 'x.json'),
// 'data/x.json' (cwd + '/data/x.json', join(cwd, 'data/x.json'), ../data/x.json) or a
// bare last argument (join(dataDir, 'x.json')) or variable (name = 'x.json'). A URL like `/show/${slug}/x.json` has a
// slash before the name inside a longer literal, and a list of file names
// (["shows.json","reviews.json"]) is no read, so neither matches.
function readsFileRegex(file) {
  const name = path.posix.basename(file).replace(/\./g, '\\.');
  return new RegExp(`["']data["']\\s*,\\s*["']${name}["']|data\\/${name}|,\\s*["']${name}["']\\s*\\)|=\\s*["']${name}["']`);
}
const READS_FILE = readsFileRegex('data/reviews.json'); // kept for tests

/**
 * @param {string} nftPath a .nft.json written by next build
 * @param {string} repoRoot
 * @returns {{ file: string, traced: boolean, readers: string[] }[]} per data file:
 *   traced = it is in the trace; readers = traced compiled files whose code names it.
 */
function inspectNft(nftPath, repoRoot, files = RUNTIME_JSON) {
  const nft = JSON.parse(fs.readFileSync(nftPath, 'utf8'));
  const dir = path.dirname(nftPath);
  const res = new Map(files.map((f) => [f, { file: f, traced: false, readers: [], re: readsFileRegex(f) }]));
  for (const f of nft.files || []) {
    const abs = path.resolve(dir, f);
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (res.has(rel)) { res.get(rel).traced = true; continue; }
    if (rel.startsWith('node_modules/') || !abs.endsWith('.js')) continue;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    for (const r of res.values()) if (r.re.test(text)) r.readers.push(rel);
  }
  return [...res.values()].map(({ file, traced, readers }) => ({ file, traced, readers }));
}

function listNfts(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.nft.json')) out.push(p);
    }
  })(dir);
  return out;
}

/** Biggest server chunk allowed. Dec 2026: the biggest was 52.7 MB with reviews.json inlined, 8.2 MB without. */
const MAX_CHUNK_MB = 20;

/** Server chunks over the limit, biggest first. */
function oversizedChunks(serverDir, maxMb = MAX_CHUNK_MB) {
  const dir = path.join(serverDir, 'chunks');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.js'))
    .map((f) => ({ file: f, mb: fs.statSync(path.join(dir, f)).size / 1e6 }))
    .filter((c) => c.mb > maxMb)
    .sort((a, b) => b.mb - a.mb);
}

/**
 * Routes that read a runtime copy their own trace lacks.
 * @returns {{ entry: string, missing: string[] }[]|null} null when the build recorded no readers.
 */
function untracedCopies(serverDir, repoRoot) {
  const file = path.join(serverDir, READERS_FILE);
  if (!fs.existsSync(file)) return null;
  const out = [];
  for (const [entry, copies] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) {
    const nft = path.join(serverDir, `${entry}.js.nft.json`);
    if (!copies.length) continue;
    const files = fs.existsSync(nft) ? JSON.parse(fs.readFileSync(nft, 'utf8')).files : []; // no trace = nothing ships
    const traced = new Set(files
      .map((f) => path.relative(repoRoot, path.resolve(path.dirname(nft), f)).split(path.sep).join('/')));
    const missing = copies.filter((c) => !traced.has(c));
    if (missing.length) out.push({ entry, missing });
  }
  return out;
}

/** Undeclared routes whose trace has both data/reviews.json and its runtime copy. */
function doubleShipped(nftPaths, serverDir, repoRoot, readers = REVIEWS_JSON_FS_READERS) {
  const original = 'data/reviews.json';
  const declared = new Set(readers.map((r) => `app${r}/route.js.nft.json`));
  return nftPaths.filter((nft) => {
    if (declared.has(path.relative(serverDir, nft).split(path.sep).join('/'))) return false;
    const files = new Set((JSON.parse(fs.readFileSync(nft, 'utf8')).files || [])
      .map((f) => path.relative(repoRoot, path.resolve(path.dirname(nft), f)).split(path.sep).join('/')));
    return files.has(original) && files.has(runtimeCopyFor(original));
  }).map((nft) => path.relative(serverDir, nft));
}

function main() {
  const nextDir = path.resolve(process.argv[2] || '.next');
  const repoRoot = path.dirname(nextDir);
  const serverDir = path.join(nextDir, 'server');
  if (!fs.existsSync(serverDir)) { console.error(`no build output at ${serverDir}`); process.exit(2); }
  let failed = 0;
  const nfts = listNfts(serverDir);
  const stillTraced = Object.fromEntries(RUNTIME_JSON.map((f) => [f, 0]));
  for (const nft of nfts) {
    for (const { file, traced, readers } of inspectNft(nft, repoRoot)) {
      if (traced) stillTraced[file]++;
      if (!traced && readers.length) {
        failed++;
        console.log(`FAIL ${path.relative(serverDir, nft)}: reads ${file} but does not trace it (${readers.slice(0, 2).join(', ')}). The route would fail in production: check outputFileTracingExcludes in next.config.js`);
      }
    }
  }
  // A symlinked data file stays compiled in (owner's Mac), so 2 and 3 don't apply there.
  const linked = swappedFiles(repoRoot).length < RUNTIME_JSON.length;
  const untraced = untracedCopies(serverDir, repoRoot);
  if (!untraced && !linked) {
    failed++;
    console.log(`FAIL ${READERS_FILE} is missing: the build did not swap the big data files (next.config.js webpack())`);
  }
  for (const { entry, missing } of untraced || []) {
    failed++;
    console.log(`FAIL ${entry}: reads ${missing.join(', ')} but does not ship it. The route would answer 500 in production: check outputFileTracingExcludes and the resolver in scripts/lib/runtime-json/`);
  }
  for (const c of linked ? [] : oversizedChunks(serverDir)) {
    failed++;
    console.log(`FAIL chunks/${c.file} is ${c.mb.toFixed(1)} MB (limit ${MAX_CHUNK_MB}): a big data file is compiled into the server code. Add it to RUNTIME_JSON, with a stand-in module, in scripts/lib/runtime-json/index.js`);
  }
  for (const entry of doubleShipped(nfts, serverDir, repoRoot)) {
    failed++;
    console.log(`FAIL ${entry}: ships data/reviews.json and its runtime copy. Import the data instead of reading it with fs, and load a smaller helper if one it requires names the file`);
  }
  console.log(`checked ${nfts.length} traces; routes shipping each file: ${JSON.stringify(stillTraced)}; ${failed} problem(s)`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main();

module.exports = { MAX_CHUNK_MB, doubleShipped, inspectNft, oversizedChunks, readsFileRegex, READS_FILE, untracedCopies };
