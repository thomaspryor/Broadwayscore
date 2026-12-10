#!/usr/bin/env node
/**
 * check-mobile-critic-links.js — BLOCKING (BRO-9116): every `cs` / `oi` link on
 * the app's show-detail review rows (public/data/shows/<id>.json, schema v7)
 * must resolve to a generated critic entry (public/data/critics/c-<hhh>.json,
 * bucket = src/lib/mobile-bucket.ts) or outlet file (public/data/outlets/<oi>.json).
 * Runs in prebuild right after generate-mobile-show-details.js; exits 1 and
 * lists the dangling links when any fails to resolve.
 *
 * Usage: node scripts/check-mobile-critic-links.js [--root=<dir>]
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { findDanglingLinks } = require('./lib/mobile-critic-links');

const USAGE = `check-mobile-critic-links.js: fail when an app show-detail review row links a critic or outlet with no generated file (BRO-9116).

Usage:
  node scripts/check-mobile-critic-links.js [--root=<dir>]   check <root>/public/data/{shows,critics,outlets} (root defaults to the repo)
  node scripts/check-mobile-critic-links.js --help, -h      print this usage and exit`;

function main() {
  const rootArg = (process.argv.find(a => a.startsWith('--root=')) || '').slice('--root='.length);
  const root = rootArg ? path.resolve(rootArg) : path.join(__dirname, '..');
  const data = path.join(root, 'public', 'data');
  const { mobileBucket } = require('tsx/cjs/api').require('../src/lib/mobile-bucket.ts', __filename);

  const shards = new Map();
  const shard = b => {
    if (!shards.has(b)) {
      let critics = null;
      try { critics = JSON.parse(fs.readFileSync(path.join(data, 'critics', `c-${b}.json`), 'utf8')).critics || null; } catch { /* missing */ }
      shards.set(b, critics);
    }
    return shards.get(b);
  };
  const hasCritic = slug => { const s = shard(mobileBucket(slug)); return !!(s && Object.prototype.hasOwnProperty.call(s, slug)); };
  const hasOutlet = id => fs.existsSync(path.join(data, 'outlets', `${id}.json`));

  const showsDir = path.join(data, 'shows');
  const details = [];
  for (const f of fs.existsSync(showsDir) ? fs.readdirSync(showsDir) : []) {
    if (!f.endsWith('.json')) continue;
    let detail;
    try { detail = JSON.parse(fs.readFileSync(path.join(showsDir, f), 'utf8')); } catch { continue; }
    if (detail && Array.isArray(detail.rv)) details.push({ id: f.slice(0, -5), detail });
  }
  const r = findDanglingLinks(details, hasCritic, hasOutlet);
  if (r.dangling.length) {
    console.error(`::error::[mobile-critic-links] ${r.dangling.length} app review-row links do not resolve to a generated critic/outlet file (run scripts/generate-critics-mobile.js before the check):`);
    for (const d of r.dangling.slice(0, 20)) console.error(`  ${d.show}: ${d.kind}=${d.value}`);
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
