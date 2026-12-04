#!/usr/bin/env node
'use strict';
// BRO-8772 CLI for press-night-clock.yml: node scripts/embargo-shot.js --show=ID --kind=es1 --embargo-at=ISO [--dry-run]
// Exit 0 dispatched or skipped, 1 dispatch failed, 2 bad arguments. Decision logic: scripts/lib/embargo-shot.js.
const { execFileSync } = require('child_process');
require('./lib/cli-help').exitOnHelp(module);
const lib = require('./lib/embargo-shot');
const arg = (k) => { const h = process.argv.find((x) => x.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : ''; };
const showId = arg('show'); const kind = arg('kind'); const embargoMs = Date.parse(arg('embargo-at'));
if (!/^[a-z0-9-]+$/.test(showId) || !lib.isShotKind(kind) || !Number.isFinite(embargoMs)) { console.error('usage: --show=ID --kind=es1 --embargo-at=ISO'); process.exit(2); }
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', timeout: 60000 });
let runs = null;
try { runs = JSON.parse(gh(['run', 'list', `--workflow=${lib.POLLER_WORKFLOW}`, '--limit', '60', '--json', 'displayTitle,createdAt,startedAt,status,conclusion'])); } catch (e) { console.log(`::warning::could not list poller runs (${e.message.split('\n')[0]})`); }
const d = lib.decideEmbargoShot({ kind, showId, embargoMs, nowMs: Date.now(), runs, disabled: process.env.EMBARGO_SHOT_DISABLED === 'true' });
console.log(`embargo shot ${kind} for ${showId}: ${d.action} (${d.reason})`);
if (d.action !== 'dispatch' || process.argv.includes('--dry-run')) process.exit(0);
for (let i = 1; i <= 3; i++) {
  try { gh(lib.dispatchArgs(showId)); console.log(`Dispatched a targeted poller run for ${showId} (embargo_shot).`); process.exit(0); }
  catch (e) { console.log(`::warning::dispatch attempt ${i} failed: ${e.message.split('\n')[0]}`); if (i < 3) execFileSync('sleep', ['20']); }
}
process.exit(1);
