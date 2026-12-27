/**
 * node-modules-completeness (BRO-9486): is node_modules usable, not merely present?
 *
 * 2026-12-17 (BRO-9485): a cloud container had node_modules without next and cheerio,
 * and tsx/dist missing a chunk, so the land preflight died on MODULE_NOT_FOUND and was
 * bypassed, and land.yml then refused two script guards the preflight would have caught.
 * installed-deps-drift.js only compares versions; this checks the pieces the preflight needs.
 *
 * Pure core: findProblems(dir, {fsImpl}). CLI wrapper: scripts/check-node-modules-completeness.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REQUIRED = ['next', 'cheerio', 'tsx'];
const REL = /(?:require\(\s*|from\s*|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
const CODE = /\.(cjs|mjs|js)$/;

/** Every .cjs/.mjs/.js under dir (recursive). */
function walk(dir, fsImpl, out = []) {
  let entries;
  try { entries = fsImpl.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, fsImpl, out);
    else if (CODE.test(e.name)) out.push(p);
  }
  return out;
}

/** Relative files a package's dist code loads but that are not on disk. Each target resolves against the importing file's own directory. */
function missingChunks(pkgDir, fsImpl = fs) {
  const distDir = path.join(pkgDir, 'dist');
  const files = walk(distDir, fsImpl);
  if (!files.length) return [`${path.basename(pkgDir)}/dist (empty or missing)`];
  const missing = [];
  for (const file of files) {
    let src;
    try { src = fsImpl.readFileSync(file, 'utf8'); } catch (_) { continue; }
    for (const m of src.matchAll(REL)) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (!/\.(cjs|mjs|js|json|node)$/.test(target)) continue; // extensionless: node resolves it, not checkable here
      if (!fsImpl.existsSync(target)) missing.push(`${path.basename(pkgDir)}/${path.relative(pkgDir, target)} (loaded by ${path.relative(pkgDir, file)})`);
    }
  }
  return [...new Set(missing)];
}

// A child process, never require.resolve here: node caches parsed package.json files, so after `npm ci` replaced a broken
// package this process would still see the old one and keep reporting it broken (seen in the BRO-9486 --fix run).
function freshResolve(name, dir) {
  const r = require('child_process').spawnSync(process.execPath, ['-e', 'require.resolve(process.argv[1],{paths:[process.argv[2]]})', name, dir], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) { const e = new Error(String(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || 'resolve failed'); e.code = /MODULE_NOT_FOUND/.test(r.stderr || '') ? 'MODULE_NOT_FOUND' : 'ERR'; throw e; }
}

/** @returns {string[]} one line per problem; empty = complete. */
function findProblems(dir, { fsImpl = fs, required = REQUIRED, resolve = freshResolve } = {}) {
  const problems = [];
  for (const name of required) {
    const pkgDir = path.join(dir, 'node_modules', name);
    if (!fsImpl.existsSync(path.join(pkgDir, 'package.json'))) { problems.push(`${name} not installed`); continue; }
    try { resolve(name, dir); } catch (e) { problems.push(`${name} entry point does not resolve (${String(e.code || e.message).slice(0, 60)})`); continue; }
    if (name === 'tsx') problems.push(...missingChunks(pkgDir, fsImpl).map((c) => `chunk missing: ${c}`));
  }
  return problems;
}

module.exports = { findProblems, missingChunks, REQUIRED };
