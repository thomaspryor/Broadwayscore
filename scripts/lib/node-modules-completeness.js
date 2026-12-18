/**
 * node-modules-completeness (BRO-9486): is node_modules usable, not merely present?
 *
 * 2026-12-17 (BRO-9485): a cloud container had node_modules without next and cheerio,
 * and tsx/dist missing a chunk, so the land preflight died on MODULE_NOT_FOUND and was
 * bypassed, and land.yml then refused two script guards the preflight would have caught.
 * installed-deps-drift.js only compares versions; this checks the pieces the preflight needs.
 *
 * Pure core: findProblems(dir, {fs}). CLI wrapper: scripts/check-node-modules-completeness.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REQUIRED = ['next', 'cheerio', 'tsx'];
const REL = /(?:require\(\s*|from\s*|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** Relative chunk files that a package's top-level dist files load but that are not on disk. */
function missingChunks(pkgDir, fsImpl = fs) {
  const distDir = path.join(pkgDir, 'dist');
  let entries;
  try { entries = fsImpl.readdirSync(distDir); } catch (_) { return [`${path.basename(pkgDir)}/dist (missing)`]; }
  const missing = [];
  for (const f of entries) {
    if (!/\.(cjs|mjs|js)$/.test(f)) continue;
    let src;
    try { src = fsImpl.readFileSync(path.join(distDir, f), 'utf8'); } catch (_) { continue; }
    for (const m of src.matchAll(REL)) {
      const target = path.resolve(distDir, m[1]);
      if (!/\.(cjs|mjs|js|json|node)$/.test(target)) continue; // extensionless: resolved by node, not checkable here
      if (!fsImpl.existsSync(target)) missing.push(`${path.basename(pkgDir)}/dist/${path.relative(distDir, target)} (loaded by ${f})`);
    }
  }
  return [...new Set(missing)];
}

/** @returns {string[]} one line per problem; empty = complete. */
function findProblems(dir, { fsImpl = fs, required = REQUIRED } = {}) {
  const problems = [];
  for (const name of required) {
    const pkgDir = path.join(dir, 'node_modules', name);
    if (!fsImpl.existsSync(path.join(pkgDir, 'package.json'))) { problems.push(`${name} not installed`); continue; }
    if (name === 'tsx') problems.push(...missingChunks(pkgDir, fsImpl).map((c) => `chunk missing: ${c}`));
  }
  return problems;
}

module.exports = { findProblems, missingChunks, REQUIRED };
