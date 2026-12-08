#!/usr/bin/env node
'use strict';
/**
 * BRO-9000: release backstop for the automation freeze that does not depend on GitHub's throttled cron.
 *
 * automation-freeze.yml's `17 *\/2 * * *` backstop fires every 8-12h in practice, so an expired freeze whose release
 * dispatch failed could keep ~130 workflows disabled for most of a day. vercel-deploy.yml (never frozen, ~300 runs/day,
 * max gap ~20 min) runs this in its preflight: read the ledger branch; when the freeze is past its expiry, dispatch
 * `automation-freeze.yml action=clock`, which releases it. Decision: planExpiryKick in scripts/lib/automation-freeze.js.
 *
 * Cost when nothing is frozen: one `git ls-remote` + a fetch of the tiny ledger branch, zero REST calls.
 * Exit 0 on every decision (kick or not); exit 1 only when it could not read or dispatch (the workflow step is
 * continue-on-error, so a deploy is never held by this).
 *
 * Usage: node scripts/freeze-expiry-kick.js [--dry-run] [--repo=owner/name] [--ledger=<file>] [--runs=<json file>] [--now=<ISO>]
 *   --ledger / --runs / --now read fixtures instead of git and the API (tests, offline checks).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('./lib/automation-freeze.js');
const store = require('./lib/freeze-ledger-store.js');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { exitFlushed } = require('./lib/exit-flushed.js');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const arg = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const DRY = args.includes('--dry-run');
const REPO = arg('repo') || process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const WORKFLOW = 'automation-freeze.yml';

function gh(apiArgs) {
  return execFileSync('gh', ['api', ...apiArgs], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function readLedger() {
  const file = arg('ledger');
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  return store.readBranch({ repoDir: ROOT }).ledger;
}

function readRuns() {
  const file = arg('runs');
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = gh([`repos/${REPO}/actions/workflows/${WORKFLOW}/runs?per_page=20`, '--jq', '[.workflow_runs[] | {status, created_at}]']);
  return JSON.parse(out);
}

function main() {
  const nowMs = arg('now') ? Date.parse(arg('now')) : Date.now();
  let ledger;
  try { ledger = readLedger(); } catch (e) {
    console.log(`::warning::freeze-expiry-kick: ledger unreadable (${String(e.message).slice(0, 200)}); not kicking`);
    return 1;
  }
  // Cheap pre-check: no REST call unless the ledger is frozen and expired.
  const pre = lib.planExpiryKick({ ledger, nowMs, runs: [] });
  if (!pre.kick) {
    console.log(`${pre.reason === 'expiry-unreadable' ? '::warning::' : ''}freeze-expiry-kick: no kick (${pre.reason})`);
    return 0;
  }

  let runs;
  try { runs = readRuns(); } catch (e) {
    console.log(`::warning::freeze-expiry-kick: could not list ${WORKFLOW} runs (${String(e.stderr || e.message).slice(0, 200)}); not kicking`);
    return 1;
  }
  const plan = lib.planExpiryKick({ ledger, nowMs, runs });
  if (!plan.kick) {
    const msg = `freeze-expiry-kick: freeze expired at ${ledger.expiresAt}, no kick (${plan.reason})`;
    console.log(plan.reason === 'slow-cooldown' ? `::warning::${msg}; ${lib.KICK_MAX}+ freeze runs since expiry did not release it, retrying hourly (the clock pages STUCK FREEZE)` : msg);
    return 0;
  }
  const what = `${plan.reason === 'expired-unreleased-slow' ? 'hourly retry: ' : ''}freeze expired ${plan.lateMin} min ago (${ledger.expiresAt}), ${plan.sinceExpiry} freeze run(s) since expiry`;
  if (DRY) { console.log(`freeze-expiry-kick: DRY RUN, would dispatch ${WORKFLOW} action=clock: ${what}`); return 0; }
  try {
    gh(['-X', 'POST', `repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, '-f', 'ref=main', '-f', 'inputs[action]=clock']);
  } catch (e) {
    console.log(`::warning::freeze-expiry-kick: dispatch failed (${String(e.stderr || e.message).slice(0, 200)}): ${what}`);
    return 1;
  }
  console.log(`::notice::freeze-expiry-kick: dispatched ${WORKFLOW} action=clock: ${what}`);
  return 0;
}

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/freeze-expiry-kick.js [--dry-run] [--repo=owner/name] [--ledger=<file>] [--runs=<json file>] [--now=<ISO>]\n'
      + 'Dispatches automation-freeze.yml action=clock when the freeze ledger is past its expiry (BRO-9000).');
    process.exit(0);
  }
  exitFlushed(main());
}
module.exports = { main };
