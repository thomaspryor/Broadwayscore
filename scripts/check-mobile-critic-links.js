#!/usr/bin/env node
/**
 * check-mobile-critic-links.js — ADVISORY in prebuild (BRO-9116; CLAUDE.md §19,
 * new gates land advisory first): scripts/prebuild.sh runs it as
 * `node scripts/check-mobile-critic-links.js || echo ::warning::...`, so a
 * failure warns and never stops the site deploy. Run by hand it exits 1.
 *
 * Every `cs` / `oi` link on the app's show-detail review rows
 * (public/data/shows/<id>.json, schema v7) must resolve to a generated critic
 * entry (public/data/critics/c-<hhh>.json, bucket = src/lib/mobile-bucket.ts)
 * or outlet file (public/data/outlets/<oi>.json). It also fails, rather than
 * passing vacuously, when any detail file is older than v7 or unreadable,
 * when review rows exist but none carries a link, or when a critic/outlet file
 * is not valid JSON (scripts/lib/mobile-critic-links.js findDanglingLinks).
 *
 * Usage: node scripts/check-mobile-critic-links.js [--root=<dir>]
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { findDanglingLinks, isDetailFileName } = require('./lib/mobile-critic-links');

const USAGE = `check-mobile-critic-links.js: fail when an app show-detail review row links a critic or outlet with no generated file, or when the detail files carry no links to check (BRO-9116).

Usage:
  node scripts/check-mobile-critic-links.js [--root=<dir>]   check <root>/public/data/{shows,critics,outlets} (root defaults to the repo)
  node scripts/check-mobile-critic-links.js --help, -h      print this usage and exit

Exit 1 on any dangling link, detail file older than schema v7 or unreadable,
review rows with no cs/oi link at all, or a critic/outlet file that is not JSON.`;

function readJson(file) {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { return { ok: false }; }
}

function jsonFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [];
}

function main() {
  const rootArg = (process.argv.find(a => a.startsWith('--root=')) || '').slice('--root='.length);
  const root = rootArg ? path.resolve(rootArg) : path.join(__dirname, '..');
  const data = path.join(root, 'public', 'data');
  const { mobileBucket } = require('tsx/cjs/api').require('../src/lib/mobile-bucket.ts', __filename);

  const badFiles = [];
  const criticShards = new Map();
  for (const f of jsonFiles(path.join(data, 'critics'))) {
    const j = readJson(path.join(data, 'critics', f));
    if (!j.ok || !j.value || typeof j.value.critics !== 'object') { badFiles.push(`critics/${f}`); continue; }
    criticShards.set(f, j.value.critics);
  }
  const outlets = new Set();
  for (const f of jsonFiles(path.join(data, 'outlets'))) {
    const j = readJson(path.join(data, 'outlets', f));
    if (!j.ok || !j.value || typeof j.value !== 'object') { badFiles.push(`outlets/${f}`); continue; }
    outlets.add(f.slice(0, -5));
  }
  const hasCritic = slug => {
    const s = criticShards.get(`c-${mobileBucket(slug)}.json`);
    return !!(s && Object.prototype.hasOwnProperty.call(s, slug));
  };
  const hasOutlet = id => outlets.has(id);

  const showsDir = path.join(data, 'shows');
  const details = [];
  const unreadable = [];
  for (const f of jsonFiles(showsDir).filter(isDetailFileName)) {
    const j = readJson(path.join(showsDir, f));
    if (!j.ok || !j.value || typeof j.value !== 'object') { unreadable.push(f); continue; }
    details.push({ id: f.slice(0, -5), detail: j.value });
  }
  const r = findDanglingLinks(details, hasCritic, hasOutlet, { unreadable, badFiles });
  if (!r.ok) {
    for (const msg of r.failures) console.error(`::error::[mobile-critic-links] ${msg}`);
    if (r.dangling.length) {
      console.error(`::error::[mobile-critic-links] ${r.dangling.length} app review-row links do not resolve to a generated critic/outlet file (run scripts/generate-critics-mobile.js before the check):`);
      for (const d of r.dangling.slice(0, 20)) console.error(`  ${d.show}: ${d.kind}=${d.value}`);
    }
    process.exit(1);
  }
  console.log(`[mobile-critic-links] OK: ${details.length} detail files, ${r.rows} review rows, ${r.cs} critic links + ${r.oi} outlet links all resolve`);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    process.exit(0);
  }
  main();
}
