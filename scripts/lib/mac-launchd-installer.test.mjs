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
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OW = 'com.broadwayscore.gap-recovery-opening-window';

const rp = (label, stem = label, extra = {}) => ({ file: `/repo/scripts/launchd/${stem}.plist`, label, addedAt: '2026-11-12', disabled: false, ...extra });

test('a repo plist the Mac has no trace of is installed', () => {
  const plan = inst.planInstall({ repoPlists: [rp(OW)], agentFiles: ['com.broadwayscore.gap-recovery-nightly.plist'], loaded: new Set(['com.broadwayscore.gap-recovery-nightly']) });
  assert.deepEqual(plan.install.map((a) => a.label), [OW]);
});

test('loaded, present, switched-off, retired, twin, old, Disabled and mislabelled plists are left alone', () => {
  const plan = inst.planInstall({
    repoPlists: [
      rp('com.x.loaded'), rp('com.x.present'), rp('com.x.off'), rp('com.x.gone'),
      rp('com.bwsc.twin'), rp('com.broadwayscore.offtwin'), rp('com.broadwayscore.rettwin'),
      rp('com.x.other', 'com.x.wrongname'), rp(null, 'com.x.nolabel'),
      rp('com.x.old', 'com.x.old', { addedAt: '2026-08-26' }), rp('com.x.nodate', 'com.x.nodate', { addedAt: null }),
      rp('com.x.dis', 'com.x.dis', { disabled: true }),
    ],
    agentFiles: ['com.x.present.plist', 'com.x.off.plist.disabled-2026-08-02', 'com.bwsc.offtwin.plist.disabled-2026-12-03'],
    loaded: new Set(['com.x.loaded', 'com.broadwayscore.twin']),
    retiredLabels: new Set(['com.x.gone', 'com.bwsc.rettwin']),
  });
  assert.deepEqual(plan.install, []);
  const why = Object.fromEntries(plan.skipped.map((s) => [s.label, s.reason]));
  assert.equal(why['com.x.loaded'], 'loaded');
  assert.match(why['com.x.present'], /present/);
  assert.match(why['com.x.off'], /switched off/);
  assert.match(why['com.x.gone'], /retired/);
  assert.match(why['com.bwsc.twin'], /twin com.broadwayscore.twin/);
  assert.match(why['com.broadwayscore.offtwin'], /twin com.bwsc.offtwin/);
  assert.match(why['com.broadwayscore.rettwin'], /twin com.bwsc.rettwin/);
  assert.match(why['com.x.wrongname'], /does not match/);
  assert.match(why['com.x.nolabel'], /does not match/);
  assert.match(why['com.x.old'], /predates/);
  assert.match(why['com.x.nodate'], /predates/);
  assert.match(why['com.x.dis'], /Disabled/);
});

test('a foreign label with the same last segment is not a twin', () => {
  const plan = inst.planInstall({ repoPlists: [rp('com.broadwayscore.agent')], loaded: new Set(['com.google.keystone.agent']) });
  assert.deepEqual(plan.install.map((a) => a.label), ['com.broadwayscore.agent']);
});

test('an unreadable retired config throws instead of meaning "nothing retired"', (t) => {
  const bad = path.join(makeTmpDir(t, 'mli-'), 'mac-retired.json');
  fs.writeFileSync(bad, '{not json');
  assert.throws(() => inst.readRetiredLabels(bad));
  fs.writeFileSync(bad, '{"entries": {}}');
  assert.throws(() => inst.readRetiredLabels(bad));
  assert.equal(inst.readRetiredLabels(bad + '.missing').size, 0);
});

test('plistDisabled reads <key>Disabled</key><true/>', () => {
  assert.equal(inst.plistDisabled('<key>Disabled</key>\n<true/>'), true);
  assert.equal(inst.plistDisabled('<key>Disabled</key><false/>'), false);
});

test('plistLabel reads the Label key', () => {
  assert.equal(inst.plistLabel('<dict>\n  <key>Label</key>\n  <string>com.a.b</string>'), 'com.a.b');
  assert.equal(inst.plistLabel('<dict></dict>'), null);
});

// Both read-only assertions need the same real files. Avoid a second
// history walk per plist. Either test can still run on its own.
let snapshot;
function realPlists() {
  return snapshot ??= Object.freeze(inst.readRepoPlists(path.join(ROOT, 'scripts', 'launchd')).map(Object.freeze));
}

test('real repo: the NYT opening-window recovery plist would be installed on a Mac without it', () => {
  const repoPlists = realPlists();
  const ow = repoPlists.find((p) => path.basename(p.file) === `${OW}.plist`);
  assert.ok(ow, 'opening-window plist must stay in scripts/launchd');
  assert.equal(ow.label, OW);
  const others = repoPlists.filter((p) => p !== ow).map((p) => p.label).filter(Boolean);
  assert.ok(ow.addedAt >= inst.AUTO_INSTALL_SINCE, `added ${ow.addedAt}`);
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
  for (const p of realPlists()) {
    const stem = path.basename(p.file, '.plist');
    if (retired.has(stem)) continue;
    assert.equal(p.label, stem, `${stem}.plist: <Label> must equal the file name or the installer skips it`);
  }
});

test('checkout-sync-post runs the installer step', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'checkout-sync-post.js'), 'utf8');
  assert.match(src, /\['install', install\]/);
});

test('applyInstall copies exclusively then bootstraps; a failed bootstrap removes its copy and is reported', () => {
  const calls = [];
  const plan = { install: [{ label: 'com.a.ok', file: '/r/com.a.ok.plist' }, { label: 'com.a.bad', file: '/r/com.a.bad.plist' }] };
  const out = inst.applyInstall(plan, {
    dir: '/LA', uid: 501, log: () => {},
    copy: (from, to, mode) => calls.push(['cp', from, to, mode]),
    remove: (f) => calls.push(['rm', f]),
    run: (cmd, args) => { calls.push([cmd, ...args]); if (args[2].includes('bad')) throw new Error('Bootstrap failed: 5'); },
  });
  assert.deepEqual(calls[0], ['cp', '/r/com.a.ok.plist', '/LA/com.a.ok.plist', fs.constants.COPYFILE_EXCL]);
  assert.deepEqual(calls[1], ['launchctl', 'bootstrap', 'gui/501', '/LA/com.a.ok.plist']);
  assert.deepEqual(calls.at(-1), ['rm', '/LA/com.a.bad.plist']);
  assert.deepEqual(out.done.map((a) => a.label), ['com.a.ok']);
  assert.deepEqual(out.failed.map((a) => a.label), ['com.a.bad']);
  assert.equal(inst.outcomeStatus(out).state, 'failure');
  assert.equal(inst.outcomeStatus({ done: [], failed: [] }), null);
});

test('a real copy refuses to overwrite an existing plist', (t) => {
  const dir = makeTmpDir(t, 'mli-');
  const src = path.join(dir, 'src.plist');
  fs.writeFileSync(src, 'new');
  fs.writeFileSync(path.join(dir, 'com.a.x.plist'), 'hand-installed');
  const out = inst.applyInstall({ install: [{ label: 'com.a.x', file: src }] }, { dir, uid: 501, log: () => {}, run: () => {} });
  assert.equal(out.failed.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'com.a.x.plist'), 'utf8'), 'hand-installed');
});

test('findUntrackedInstalled lists installed jobs with no tracked plist, skipping retired, switched-off and foreign ones', () => {
  const out = inst.findUntrackedInstalled({
    agentFiles: ['com.broadwayscore.b.plist', 'com.broadwayscorecard.a.plist', 'com.bwsc.tracked.plist', 'com.broadwayscore.gone.plist', 'com.broadwayscore.off.plist.disabled-1', 'com.apple.x.plist'],
    repoFiles: ['com.bwsc.tracked.plist'],
    retiredLabels: new Set(['com.broadwayscore.gone']),
  });
  assert.deepEqual(out, ['com.broadwayscore.b', 'com.broadwayscorecard.a']);
});

test('checkout-sync-post runs the untracked-plist check', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'checkout-sync-post.js'), 'utf8');
  assert.match(src, /\['heartbeat', heartbeat\], \['untracked', untracked\]/);
});
