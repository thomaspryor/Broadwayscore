// Tests for scripts/lib/mac-launchd-installer.js (BRO-7389): a launchd job
// committed under scripts/launchd/ must not sit uninstalled on the Mac. The
// NYT opening-window recovery plist did, for three weeks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const inst = require('./mac-launchd-installer.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OW = 'com.broadwayscore.gap-recovery-opening-window';

const rp = (label, stem = label) => ({ file: `/repo/scripts/launchd/${stem}.plist`, label });

test('a repo plist the Mac has no trace of is installed', () => {
  const plan = inst.planInstall({ repoPlists: [rp(OW)], agentFiles: ['com.broadwayscore.gap-recovery-nightly.plist'], loaded: new Set(['com.broadwayscore.gap-recovery-nightly']) });
  assert.deepEqual(plan.install.map((a) => a.label), [OW]);
});

test('loaded, present, switched-off, retired, twin and mislabelled plists are left alone', () => {
  const plan = inst.planInstall({
    repoPlists: [rp('com.x.loaded'), rp('com.x.present'), rp('com.x.off'), rp('com.x.gone'), rp('com.bwsc.twin'), rp('com.x.other', 'com.x.wrongname'), rp(null, 'com.x.nolabel')],
    agentFiles: ['com.x.present.plist', 'com.x.off.plist.disabled-2026-08-02'],
    loaded: new Set(['com.x.loaded', 'com.broadwayscore.twin']),
    retiredLabels: new Set(['com.x.gone']),
  });
  assert.deepEqual(plan.install, []);
  const why = Object.fromEntries(plan.skipped.map((s) => [s.label, s.reason]));
  assert.equal(why['com.x.loaded'], 'loaded');
  assert.match(why['com.x.present'], /present/);
  assert.match(why['com.x.off'], /switched off/);
  assert.match(why['com.x.gone'], /retired/);
  assert.match(why['com.bwsc.twin'], /twin/);
  assert.match(why['com.x.wrongname'], /does not match/);
  assert.match(why['com.x.nolabel'], /does not match/);
});

test('plistLabel reads the Label key', () => {
  assert.equal(inst.plistLabel('<dict>\n  <key>Label</key>\n  <string>com.a.b</string>'), 'com.a.b');
  assert.equal(inst.plistLabel('<dict></dict>'), null);
});

test('real repo: the NYT opening-window recovery plist would be installed on a Mac without it', () => {
  const repoPlists = inst.readRepoPlists(path.join(ROOT, 'scripts', 'launchd'));
  const ow = repoPlists.find((p) => path.basename(p.file) === `${OW}.plist`);
  assert.ok(ow, 'opening-window plist must stay in scripts/launchd');
  assert.equal(ow.label, OW);
  const others = repoPlists.filter((p) => p !== ow).map((p) => p.label).filter(Boolean);
  const plan = inst.planInstall({
    repoPlists,
    agentFiles: others.map((l) => `${l}.plist`),
    loaded: new Set(others),
    retiredLabels: inst.readRetiredLabels(path.join(ROOT, 'config', 'mac-retired.json')),
  });
  assert.deepEqual(plan.install.map((a) => a.label), [OW]);
});

test('real repo: every scripts/launchd plist is installable or retired (label = file name)', () => {
  const retired = inst.readRetiredLabels(path.join(ROOT, 'config', 'mac-retired.json'));
  for (const p of inst.readRepoPlists(path.join(ROOT, 'scripts', 'launchd'))) {
    const stem = path.basename(p.file, '.plist');
    if (retired.has(stem)) continue;
    assert.equal(p.label, stem, `${stem}.plist: <Label> must equal the file name or the installer skips it`);
  }
});

test('checkout-sync-post runs the installer step', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'checkout-sync-post.js'), 'utf8');
  assert.match(src, /\['install', install\]/);
});

test('applyInstall copies then bootstraps, and reports a failed bootstrap', () => {
  const calls = [];
  const plan = { install: [{ label: 'com.a.ok', file: '/r/com.a.ok.plist' }, { label: 'com.a.bad', file: '/r/com.a.bad.plist' }] };
  const out = inst.applyInstall(plan, {
    dir: '/LA', uid: 501, log: () => {},
    copy: (from, to) => calls.push(['cp', from, to]),
    run: (cmd, args) => { calls.push([cmd, ...args]); if (args[2].includes('bad')) throw new Error('Bootstrap failed: 5'); },
  });
  assert.deepEqual(calls[0], ['cp', '/r/com.a.ok.plist', '/LA/com.a.ok.plist']);
  assert.deepEqual(calls[1], ['launchctl', 'bootstrap', 'gui/501', '/LA/com.a.ok.plist']);
  assert.deepEqual(out.done.map((a) => a.label), ['com.a.ok']);
  assert.deepEqual(out.failed.map((a) => a.label), ['com.a.bad']);
});
