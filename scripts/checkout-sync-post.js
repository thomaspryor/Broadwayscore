#!/usr/bin/env node
'use strict';
// scripts/checkout-sync-post.js — what com.broadwayscore.checkout-sync does
// after a SUCCESSFUL sync (BRO-5085). Called from the EXIT trap of
// scripts/lib/sync-audit-checkout.sh only when SYNC_TAG=checkout-sync and the
// sync exited 0, after the push mutex is released, with cwd = the checkout.
//
//  1. Retire Mac launchd jobs listed in config/mac-retired.json
//     (scripts/lib/mac-retired-reconciler.js).
//  2. Install launchd jobs committed under scripts/launchd/ that the Mac has no
//     trace of (scripts/lib/mac-launchd-installer.js, BRO-7389).
//  3. Post the applied-sha heartbeat (scripts/lib/mac-applied-heartbeat.js).
//  4. Alert on any of our launchd jobs whose last run failed
//     (scripts/lib/mac-job-failures.js, BRO-10500).
//
// Always exits 0: nothing here may turn a good sync into a refusal.
//
// Usage: node scripts/checkout-sync-post.js [--dry-run] [--no-heartbeat]

const { hasHelpFlag } = require('./lib/cli-help.js');
const gitGuard = require('./lib/git-proc-guard.js'); // BRO-7458: network git timeouts kill orphaned helpers
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/checkout-sync-post.js [--dry-run] [--no-heartbeat]\nRuns after a successful checkout-sync: retires launchd jobs in config/mac-retired.json, installs never-installed scripts/launchd jobs, posts the applied-sha heartbeat, alerts on jobs whose last run failed.');
  process.exit(0);
}

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const rec = require('./lib/mac-retired-reconciler.js');
const hb = require('./lib/mac-applied-heartbeat.js');
const installer = require('./lib/mac-launchd-installer.js');

const REPO = 'thomaspryor/Broadwayscore';
const RETIRE_CONTEXT = 'mac/launchd-retire';
const INSTALL_CONTEXT = 'mac/launchd-install';
const ROOT = path.resolve(__dirname, '..');
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');

function log(msg) { console.log(msg); }

function reconcile() {
  const file = path.join(ROOT, 'config', 'mac-retired.json');
  if (!fs.existsSync(file)) return;
  const config = rec.readConfig(file);
  const dir = rec.launchAgentsDir();
  const listOut = execFileSync('launchctl', ['list'], { encoding: 'utf8', timeout: 30000 });
  const plan = rec.planReconcile({ config, loaded: listOut, presentPlists: rec.presentPlistLabels(config, dir), now: new Date() });
  if (DRY) {
    for (const r of plan.refused) log(`[mac-retired] (dry-run) REFUSED ${r.label}: ${r.reason}`);
    for (const w of plan.waiting) log(`[mac-retired] (dry-run) waiting ${w.label}: acts from ${w.actFrom}`);
    for (const a of plan.actions) log(`[mac-retired] (dry-run) would ${a.type} ${a.label}`);
    if (!plan.actions.length) log('[mac-retired] (dry-run) nothing to do');
    return;
  }
  const outcome = rec.applyPlan(plan, { dir, log });
  // A partial retirement (bootout ok, rename failed, or the reverse) must be
  // visible off the Mac: post it as its own commit status next to the
  // heartbeat. Only on ticks that attempted something.
  const st = rec.outcomeStatus(outcome);
  if (st) postStatus(RETIRE_CONTEXT, st.state, st.description);
}

function install() {
  if (installer.killSwitchOn()) { log(`[mac-launchd-install] kill switch ~/${installer.KILL_SWITCH} present; skipping`); return; }
  const dir = rec.launchAgentsDir();
  if (!fs.existsSync(dir)) return;
  const listOut = execFileSync('launchctl', ['list'], { encoding: 'utf8', timeout: 30000 });
  const plan = installer.planInstall({
    repoPlists: installer.readRepoPlists(path.join(ROOT, 'scripts', 'launchd')),
    agentFiles: fs.readdirSync(dir),
    loaded: rec.parseLaunchctlList(listOut),
    retiredLabels: installer.readRetiredLabels(path.join(ROOT, 'config', 'mac-retired.json')),
  });
  for (const s of plan.skipped) if (s.reason !== 'loaded' && !s.reason.startsWith('predates')) log(`[mac-launchd-install] skip ${s.label}: ${s.reason}`);
  if (DRY) {
    for (const a of plan.install) log(`[mac-launchd-install] (dry-run) would install ${a.label}`);
    if (!plan.install.length) log('[mac-launchd-install] (dry-run) nothing to install');
    return;
  }
  const st = installer.outcomeStatus(installer.applyInstall(plan, { dir, log }));
  if (st) postStatus(INSTALL_CONTEXT, st.state, st.description);
}

// Installed jobs with no committed plist get a card each (BRO-4117), keyed per
// label so a later job is not swallowed by an earlier one's cooldown. No email.
async function untracked() {
  const dir = rec.launchAgentsDir();
  if (!fs.existsSync(dir)) return;
  const agentFiles = fs.readdirSync(dir);
  const labels = installer.findUntrackedInstalled({
    agentFiles,
    repoFiles: installer.committedPlists(ROOT),
    retiredLabels: installer.readRetiredLabels(path.join(ROOT, 'config', 'mac-retired.json')),
  });
  if (labels.length) log(`[mac-launchd-untracked] installed but not in scripts/launchd/: ${labels.join(', ')}`);
  if (DRY) return;
  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router.js');
  const key = (label) => `mac:launchd-untracked:${label}`;
  for (const f of agentFiles) {
    const label = f.replace(/\.plist$/, '');
    if (f.endsWith('.plist') && !labels.includes(label)) resolveCondition(key(label));
  }
  for (const label of labels) {
    await routeAlert({
      conditionKey: key(label),
      title: `Mac launchd job ${label} has no tracked plist`,
      description: `MAC-ONLY. ~/Library/LaunchAgents/${label}.plist is not committed under scripts/launchd/. Commit a copy WITHOUT secrets (the repo is public), or retire it in config/mac-retired.json.`,
      severity: 'warning',
      disposition: 'auto',
    });
  }
}

// launchd records a failed run and tells nobody; say so, and clear it on the next good run.
async function failedJobs() {
  const { classifyJobs, failureAlert, conditionKey, neverRan } = require('./lib/mac-job-failures.js');
  const { failed, healthy } = classifyJobs(execFileSync('launchctl', ['list'], { encoding: 'utf8', timeout: 30000 }));
  log(`[mac-job-failures] ${healthy.length} jobs fine, ${failed.length} failed${failed.length ? `: ${failed.map((f) => `${f.label} (${f.status})`).join(', ')}` : ''}`);
  if (DRY) return;
  const { routeAlert, resolveCondition, loadLedger } = require('./lib/owner-alert-router.js');
  const { conditions } = loadLedger();
  for (const label of healthy) {
    if ((conditions[conditionKey(label)] || {}).status !== 'open') continue;
    try {
      const print = execFileSync('launchctl', ['print', `gui/${process.getuid()}/${label}`], { encoding: 'utf8', timeout: 30000 });
      if (!neverRan(print)) resolveCondition(conditionKey(label));
    } catch (err) { log(`[mac-job-failures] could not clear ${label} (non-fatal): ${err.message.split('\n')[0]}`); }
  }
  for (const job of failed) {
    try { await routeAlert(failureAlert(job)); } catch (err) { log(`[mac-job-failures] alert for ${job.label} failed (non-fatal): ${err.message}`); }
  }
}

function postStatus(context, state, description) {
  try {
    const git = (...a) => gitGuard.runGitOrThrow(a, { cwd: ROOT, encoding: 'utf8', timeout: 15000 }).trim();
    const sha = git('rev-parse', 'origin/main');
    execFileSync('gh', ['api', '-X', 'POST', `repos/${REPO}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${description}`], { stdio: 'pipe', timeout: 20000 });
    log(`[checkout-sync-post] posted ${context}=${state} on ${sha.slice(0, 10)}`);
  } catch (err) {
    log(`[checkout-sync-post] posting ${context} failed (non-fatal): ${String(err.stderr || err.message).trim().split('\n')[0]}`);
  }
}

function heartbeat() {
  const git = (...a) => gitGuard.runGitOrThrow(a, { cwd: ROOT, encoding: 'utf8', timeout: 15000 }).trim();
  // origin/main, not HEAD: two success paths in sync-audit-checkout.sh leave
  // HEAD on a local-only ledger commit GitHub has never seen (a status POST
  // on it 422s). Applied = origin/main is contained in HEAD.
  const sha = git('rev-parse', 'origin/main');
  try { git('merge-base', '--is-ancestor', sha, 'HEAD'); } catch { log(`[mac-applied] HEAD does not contain origin/main ${sha.slice(0, 10)}; not posting`); return; }
  let commonDir = git('rev-parse', '--git-common-dir');
  if (!path.isAbsolute(commonDir)) commonDir = path.join(ROOT, commonDir);
  const stateFile = path.join(commonDir, 'mac-applied-heartbeat.json');
  let last = null;
  try { last = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const now = new Date();
  if (!hb.shouldPost({ sha, last, now })) return;
  if (DRY) { log(`[mac-applied] (dry-run) would post ${hb.STATUS_CONTEXT} on ${sha.slice(0, 10)}`); return; }
  try {
    execFileSync('gh', hb.statusArgs({ repo: REPO, sha, now }), { stdio: 'pipe', timeout: 20000 });
    fs.writeFileSync(stateFile, JSON.stringify({ sha, at: now.toISOString() }) + '\n');
    log(`[mac-applied] posted ${hb.STATUS_CONTEXT} on ${sha.slice(0, 10)}`);
  } catch (err) {
    log(`[mac-applied] post failed (non-fatal): ${String(err.stderr || err.message).trim().split('\n')[0]}`);
  }
}

(async () => {
  for (const [name, fn] of [['reconcile', reconcile], ['install', install], ['heartbeat', heartbeat], ['untracked', untracked], ['failedJobs', failedJobs]]) {
    if (name === 'heartbeat' && args.has('--no-heartbeat')) continue;
    try { await fn(); } catch (err) { log(`[checkout-sync-post] ${name} failed (non-fatal): ${err.message}`); }
  }
  process.exit(0);
})();
