'use strict';
// scripts/lib/mac-launchd-installer.js — install launchd jobs that were
// committed under scripts/launchd/ but never installed on the Mac (BRO-7389).
//
// WHY: the NYT opening-window text recovery (scripts/launchd/
// com.broadwayscore.gap-recovery-opening-window.plist) landed 2026-11-12 as the
// fix for "first pass gets no NYT full text", and then never ran for three
// weeks: a plist in the repo does nothing until someone copies it into
// ~/Library/LaunchAgents and bootstraps it, and nobody did. Retirement already
// had a reconciler (mac-retired-reconciler.js); installation had none.
//
// Runs from com.broadwayscore.checkout-sync after a successful sync (via
// scripts/checkout-sync-post.js), so a newly landed plist starts within one
// 30-min tick of reaching origin/main.
//
// Conservative by design. A repo plist is installed ONLY when it was first
// added to the repo on or after AUTO_INSTALL_SINCE (older plists document a
// "bootout + rm the plist" retirement, which must not resurrect them), it is
// not marked <key>Disabled</key><true/>, and the Mac has no trace of it:
//  * not loaded in launchctl;
//  * no <label>.plist in ~/Library/LaunchAgents (present-but-unloaded is a
//    choice someone made, or a load failure we must not loop on);
//  * no <label>.plist.<anything> (".disabled-<date>", ".retired-<date>": a
//    job someone switched off by hand);
//  * not listed in config/mac-retired.json;
//  * no twin (com.bwsc.X vs com.broadwayscore.X run the same script) that is
//    loaded or has any LaunchAgents copy;
//  * the plist's own <Label> equals its file name and is a safe label.
// To stop a newer job for good: list it in config/mac-retired.json (or delete
// it from scripts/launchd/). A failed bootstrap removes its copy and is
// reported, so it is retried next tick instead of sticking silently.
// Kill switch: ~/.broadwayscore-state/launchd-autoinstall-disabled.
//
// planInstall() is pure (scripts/lib/mac-launchd-installer.test.mjs);
// applyInstall() does the copy + launchctl bootstrap.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const AUTO_INSTALL_SINCE = '2026-11-01';
const OUR_PREFIXES = ['com.broadwayscore.', 'com.bwsc.'];
const KILL_SWITCH = path.join('.broadwayscore-state', 'launchd-autoinstall-disabled');

function plistLabel(xml) {
  const m = /<key>\s*Label\s*<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(String(xml || ''));
  return m ? m[1] : null;
}

function plistDisabled(xml) {
  return /<key>\s*Disabled\s*<\/key>\s*<true\s*\/>/.test(String(xml || ''));
}

// Twin key: the label without our namespace prefix; null for foreign labels.
function twinKey(label) {
  const p = OUR_PREFIXES.find((x) => String(label).startsWith(x));
  return p ? String(label).slice(p.length) : null;
}

function twinLabels(label) {
  const k = twinKey(label);
  return k ? OUR_PREFIXES.map((p) => p + k).filter((l) => l !== label) : [];
}

/**
 * @param {object} p
 * @param {Array<{file: string, label: string|null, addedAt?: string|null, disabled?: boolean}>} p.repoPlists
 *   scripts/launchd/*.plist: label parsed from the XML, addedAt = YYYY-MM-DD of the commit that added it
 * @param {string[]} p.agentFiles  file names in ~/Library/LaunchAgents
 * @param {Set<string>} p.loaded   labels from `launchctl list`
 * @param {Set<string>} p.retiredLabels  labels in config/mac-retired.json
 * @returns {{install: Array<{label: string, file: string}>, skipped: Array<{label: string, reason: string}>}}
 */
function planInstall({ repoPlists = [], agentFiles = [], loaded = new Set(), retiredLabels = new Set(), since = AUTO_INSTALL_SINCE }) {
  const install = [];
  const skipped = [];
  const hasCopy = (label) => agentFiles.find((f) => f === `${label}.plist` || f.startsWith(`${label}.plist.`));
  for (const p of repoPlists) {
    const stem = path.basename(p.file).replace(/\.plist$/, '');
    const label = p.label;
    if (!label || label !== stem) { skipped.push({ label: stem, reason: `Label in plist (${label || 'none'}) does not match file name` }); continue; }
    if (!LABEL_RE.test(label)) { skipped.push({ label, reason: 'unsafe label' }); continue; }
    if (!p.addedAt || p.addedAt < since) { skipped.push({ label, reason: `predates auto-install (added ${p.addedAt || 'unknown'})` }); continue; }
    if (p.disabled) { skipped.push({ label, reason: 'plist sets Disabled' }); continue; }
    if (retiredLabels.has(label)) { skipped.push({ label, reason: 'retired (config/mac-retired.json)' }); continue; }
    if (loaded.has(label)) { skipped.push({ label, reason: 'loaded' }); continue; }
    if (agentFiles.includes(`${label}.plist`)) { skipped.push({ label, reason: 'plist present in LaunchAgents but not loaded (left alone)' }); continue; }
    const offCopy = agentFiles.find((f) => f.startsWith(`${label}.plist.`));
    if (offCopy) { skipped.push({ label, reason: `switched off by hand (${offCopy})` }); continue; }
    const twin = twinLabels(label).find((t) => loaded.has(t) || retiredLabels.has(t) || hasCopy(t));
    if (twin) { skipped.push({ label, reason: `twin ${twin} is loaded, retired or has a LaunchAgents copy` }); continue; }
    install.push({ label, file: p.file });
  }
  return { install, skipped };
}

// addedAt comes from git (date of the commit that added the file). A git
// failure gives null, which planInstall treats as "too old" (skip).
function gitAddedAt(file, run = execFileSync) {
  try {
    const out = run('git', ['log', '--diff-filter=A', '--format=%cs', '-1', '--', path.basename(file)], { cwd: path.dirname(file), encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /^\d{4}-\d{2}-\d{2}$/.test(String(out).trim()) ? String(out).trim() : null;
  } catch { return null; }
}

function readRepoPlists(dir, { addedAt = gitAddedAt } = {}) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.plist')).sort().map((f) => {
    const file = path.join(dir, f);
    let xml = '';
    try { xml = fs.readFileSync(file, 'utf8'); } catch { /* unreadable: no label, skipped */ }
    return { file, label: plistLabel(xml), disabled: plistDisabled(xml), addedAt: addedAt(file) };
  });
}

// Throws on an unreadable or malformed config: not knowing what is retired
// must stop the install, never read as "nothing retired". A missing file is
// an empty list.
function readRetiredLabels(configFile) {
  if (!fs.existsSync(configFile)) return new Set();
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (!cfg || !Array.isArray(cfg.entries)) throw new Error(`${configFile}: no entries array`);
  return new Set(cfg.entries.map((e) => e && e.label).filter(Boolean));
}

// The reverse gap (BRO-3635, BRO-4117): a job installed by hand whose plist was
// never committed has no recovery path if the Mac is lost.
const TRACKABLE_PREFIXES = [...OUR_PREFIXES, 'com.broadwayscorecard.'];

// Committed on origin/main, not merely present on disk: an uncommitted copy
// recovers nothing.
function committedPlists(root, run = execFileSync) {
  return run('git', ['ls-tree', '--name-only', 'origin/main', 'scripts/launchd/'], { cwd: root, encoding: 'utf8', timeout: 15000 })
    .split('\n').filter(Boolean).map((f) => path.basename(f));
}

/** Labels with a <label>.plist in LaunchAgents and none in scripts/launchd/. */
function findUntrackedInstalled({ agentFiles = [], repoFiles = [], retiredLabels = new Set() }) {
  const tracked = new Set(repoFiles);
  return agentFiles
    .filter((f) => f.endsWith('.plist') && !tracked.has(f) && TRACKABLE_PREFIXES.some((p) => f.startsWith(p)))
    .map((f) => f.slice(0, -'.plist'.length))
    .filter((label) => !retiredLabels.has(label))
    .sort();
}

function killSwitchOn(home = process.env.HOME) {
  return fs.existsSync(path.join(home, KILL_SWITCH));
}

function applyInstall(plan, { dir, uid = process.getuid(), log = console.log, run = execFileSync, copy = fs.copyFileSync, remove = fs.unlinkSync } = {}) {
  const done = [];
  const failed = [];
  for (const a of plan.install) {
    const dest = path.join(dir, `${a.label}.plist`);
    let copied = false;
    try {
      // COPYFILE_EXCL: never overwrite a plist someone installed by hand
      // between the plan and now.
      copy(a.file, dest, fs.constants.COPYFILE_EXCL);
      copied = true;
      run('launchctl', ['bootstrap', `gui/${uid}`, dest], { stdio: 'pipe', timeout: 30000 });
      log(`[mac-launchd-install] installed ${a.label}`);
      done.push(a);
    } catch (err) {
      const reason = String(err.stderr || err.message).trim().split('\n')[0];
      // Remove our copy so the next tick retries (a leftover copy would read
      // as "present, left alone" forever).
      if (copied) { try { remove(dest); } catch { /* reported below */ } }
      log(`[mac-launchd-install] install ${a.label}: FAILED (${reason})`);
      failed.push({ ...a, reason });
    }
  }
  return { done, failed };
}

function outcomeStatus({ done, failed }) {
  if (failed.length) return { state: 'failure', description: `launchd install failed: ${failed.map((f) => f.label).join(', ')}`.slice(0, 140) };
  if (done.length) return { state: 'success', description: `installed ${done.map((d) => d.label).join(', ')}`.slice(0, 140) };
  return null;
}

module.exports = { committedPlists, findUntrackedInstalled, planInstall, plistLabel, plistDisabled, twinLabels, gitAddedAt, readRepoPlists, readRetiredLabels, killSwitchOn, applyInstall, outcomeStatus, KILL_SWITCH, AUTO_INSTALL_SINCE };
