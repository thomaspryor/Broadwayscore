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
// Conservative by design. A repo plist is installed ONLY when the Mac has no
// trace of it at all:
//  * not loaded in launchctl;
//  * no <label>.plist in ~/Library/LaunchAgents (present-but-unloaded is a
//    choice someone made, or a load failure we must not loop on);
//  * no <label>.plist.<anything> (".disabled-<date>", ".retired-<date>": a
//    job someone switched off by hand);
//  * not listed in config/mac-retired.json;
//  * no loaded twin with the same last label segment (com.bwsc.X vs
//    com.broadwayscore.X run the same script);
//  * the plist's own <Label> equals its file name and is a safe label.
// Kill switch: ~/.broadwayscore-state/launchd-autoinstall-disabled.
//
// planInstall() is pure (scripts/lib/mac-launchd-installer.test.mjs);
// applyInstall() does the copy + launchctl bootstrap.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KILL_SWITCH = path.join('.broadwayscore-state', 'launchd-autoinstall-disabled');

function plistLabel(xml) {
  const m = /<key>\s*Label\s*<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(String(xml || ''));
  return m ? m[1] : null;
}

function lastSegment(label) {
  const parts = String(label).split('.');
  return parts[parts.length - 1];
}

/**
 * @param {object} p
 * @param {Array<{file: string, label: string|null}>} p.repoPlists  scripts/launchd/*.plist, label parsed from the XML
 * @param {string[]} p.agentFiles  file names in ~/Library/LaunchAgents
 * @param {Set<string>} p.loaded   labels from `launchctl list`
 * @param {Set<string>} p.retiredLabels  labels in config/mac-retired.json
 * @returns {{install: Array<{label: string, file: string}>, skipped: Array<{label: string, reason: string}>}}
 */
function planInstall({ repoPlists = [], agentFiles = [], loaded = new Set(), retiredLabels = new Set() }) {
  const install = [];
  const skipped = [];
  const loadedSegments = new Set([...loaded].map(lastSegment));
  for (const p of repoPlists) {
    const stem = path.basename(p.file).replace(/\.plist$/, '');
    const label = p.label;
    if (!label || label !== stem) { skipped.push({ label: stem, reason: `Label in plist (${label || 'none'}) does not match file name` }); continue; }
    if (!LABEL_RE.test(label)) { skipped.push({ label, reason: 'unsafe label' }); continue; }
    if (retiredLabels.has(label)) { skipped.push({ label, reason: 'retired (config/mac-retired.json)' }); continue; }
    if (loaded.has(label)) { skipped.push({ label, reason: 'loaded' }); continue; }
    if (agentFiles.includes(`${label}.plist`)) { skipped.push({ label, reason: 'plist present in LaunchAgents but not loaded (left alone)' }); continue; }
    const offCopy = agentFiles.find((f) => f.startsWith(`${label}.plist.`));
    if (offCopy) { skipped.push({ label, reason: `switched off by hand (${offCopy})` }); continue; }
    if (loadedSegments.has(lastSegment(label))) { skipped.push({ label, reason: `a twin with the same name (${lastSegment(label)}) is loaded` }); continue; }
    install.push({ label, file: p.file });
  }
  return { install, skipped };
}

function readRepoPlists(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.plist')).sort().map((f) => {
    const file = path.join(dir, f);
    let label = null;
    try { label = plistLabel(fs.readFileSync(file, 'utf8')); } catch { /* unreadable: no label, skipped */ }
    return { file, label };
  });
}

function readRetiredLabels(configFile) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    return new Set(((cfg && cfg.entries) || []).map((e) => e && e.label).filter(Boolean));
  } catch { return new Set(); }
}

function killSwitchOn(home = process.env.HOME) {
  return fs.existsSync(path.join(home, KILL_SWITCH));
}

function applyInstall(plan, { dir, uid = process.getuid(), log = console.log, run = execFileSync, copy = fs.copyFileSync } = {}) {
  const done = [];
  const failed = [];
  for (const a of plan.install) {
    const dest = path.join(dir, `${a.label}.plist`);
    try {
      copy(a.file, dest);
      run('launchctl', ['bootstrap', `gui/${uid}`, dest], { stdio: 'pipe', timeout: 30000 });
      log(`[mac-launchd-install] installed ${a.label}`);
      done.push(a);
    } catch (err) {
      const reason = String(err.stderr || err.message).trim().split('\n')[0];
      log(`[mac-launchd-install] install ${a.label}: FAILED (${reason})`);
      failed.push({ ...a, reason });
    }
  }
  return { done, failed };
}

module.exports = { planInstall, plistLabel, readRepoPlists, readRetiredLabels, killSwitchOn, applyInstall, KILL_SWITCH };
