#!/usr/bin/env node
'use strict';
/**
 * check-app-parity-resolved.js (BRO-9647): the runnable check on an "App parity" card.
 *   node scripts/check-app-parity-resolved.js --key=BRO9475
 * Exits 0 when a commit on main of thomaspryor/BroadwayScorecard-app carries "APP-PARITY-WEB <key>" in
 * its message (the worker who ports the change puts it there), 1 when none does, 2 on a read failure.
 * Needs gh auth. --repo=owner/name overrides the app repo.
 */
require('./lib/cli-help').exitOnHelp(module);
const { spawnSync } = require('child_process');
const ap = require('./lib/app-parity.js');

const argv = process.argv.slice(2);
const arg = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
const key = arg('key');
const repo = arg('repo') || 'thomaspryor/BroadwayScorecard-app';
if (!key) { console.error('check-app-parity-resolved: --key=<card key, e.g. BRO9475> is required'); process.exit(2); }

const messages = [];
for (let page = 1; page <= 5; page += 1) {
  const r = spawnSync('gh', ['api', `repos/${repo}/commits?sha=main&per_page=100&page=${page}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60e3 });
  if (r.status !== 0) { console.error(`check-app-parity-resolved: gh api failed: ${(r.stderr || r.error || '').toString().trim()}`); process.exit(2); }
  let list;
  try { list = JSON.parse(r.stdout); } catch (e) { console.error('check-app-parity-resolved: unreadable gh output'); process.exit(2); }
  messages.push(...list.map((c) => (c && c.commit && c.commit.message) || ''));
  if (list.length < 100) break;
}
if (ap.appCommitsResolve(messages, key)) { console.log(`PASS: an app commit carries "${ap.parityMarker(key)}"`); process.exit(0); }
console.log(`FAIL: none of the last ${messages.length} app commits on main carries "${ap.parityMarker(key)}"`);
process.exit(1);
