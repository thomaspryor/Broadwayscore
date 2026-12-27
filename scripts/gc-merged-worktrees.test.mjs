import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { decideRemoteBranchPrune } = require('./lib/remote-branch-prune.js');

const now = Date.parse('2026-10-29T00:00:00Z');
const old = '2026-10-01T00:00:00Z';
const base = { mergedIntoMain: true, tipCommittedAt: old, now };

test('prunes merged throwaway-prefix branches', () => {
  for (const branch of ['worktree-foo', 'job/abc', 'claude/x', 'bro-123-fix', 'parked/claude/x']) {
    assert.equal(decideRemoteBranchPrune({ ...base, branch }).prune, true, branch);
  }
});

test('never prunes protected, unknown-prefix or land/** branches', () => {
  for (const branch of ['main', 'land/foo', 'release/1', 'feature/x', 'fix/y', 'wip/z']) {
    assert.equal(decideRemoteBranchPrune({ ...base, branch }).prune, false, branch);
  }
});

test('keeps unmerged, open-PR, live-worktree, young and undated branches', () => {
  const b = { ...base, branch: 'worktree-foo' };
  assert.equal(decideRemoteBranchPrune({ ...b, mergedIntoMain: false }).reason, 'unmerged');
  assert.equal(decideRemoteBranchPrune({ ...b, openPr: true }).reason, 'open-pr');
  assert.equal(decideRemoteBranchPrune({ ...b, liveWorktree: true }).reason, 'live-worktree');
  assert.equal(decideRemoteBranchPrune({ ...b, tipCommittedAt: '2026-10-25T12:00:00Z' }).reason, 'too-young');
  assert.equal(decideRemoteBranchPrune({ ...b, tipCommittedAt: null }).reason, 'tip-date-unreadable');
});

// ---------------------------------------------------------------------------
// BRO-8526: self-healing headroom floor (scripts/lib/disk-headroom-tiers.js)
// and the unthrottled low-disk report (scripts/lib/mac-disk-digest.js).
// ---------------------------------------------------------------------------
const tiers = require('./lib/disk-headroom-tiers.js');
const macDisk = require('./lib/mac-disk-digest.js');
const GB = 1048576;

test('selectTiers: nothing at/above the floor, escalates in order until projected free reaches it', () => {
  const t = [{ id: 'a', kb: 5 * GB }, { id: 'b', kb: 0 }, { id: 'c', kb: 10 * GB }, { id: 'd', kb: 3 * GB }];
  assert.deepEqual(tiers.selectTiers({ freeGb: 40, floorGb: 40, tierSizesKb: t }), []);
  assert.deepEqual(tiers.selectTiers({ freeGb: 38, floorGb: 40, tierSizesKb: t }), ['a']);
  assert.deepEqual(tiers.selectTiers({ freeGb: 30, floorGb: 40, tierSizesKb: t }), ['a', 'c'], 'empty tier b skipped');
  assert.deepEqual(tiers.selectTiers({ freeGb: 17, floorGb: 40, tierSizesKb: t }), ['a', 'c', 'd'], 'all safe tiers when still short');
  assert.deepEqual(tiers.selectTiers({ freeGb: NaN, floorGb: 40, tierSizesKb: t }), [], 'unmeasurable disk runs nothing');
});

test('isSafeCacheTarget: allowlisted caches only; never credentials, cookies, profiles or worktrees', () => {
  const h = '/Users/u';
  for (const ok of ['.npm/_cacache', 'Library/Caches/CocoaPods', 'Library/Caches/com.openai.codex', 'Library/Caches/Codex',
    'Library/Caches/Yarn']) assert.equal(tiers.isSafeCacheTarget(path.join(h, ok), h), true, ok);
  for (const bad of ['.ssh', '.aws/credentials', 'Library/Keychains', 'Library/Cookies', 'Library/Caches/BroadwayScorecard/browser-profiles',
    'Library/Caches/BroadwayScorecard', 'Library/Caches', '.npm', 'Broadwayscore/.claude/worktrees/job-x', 'Library/Caches/ms-playwright',
    'Library/Caches/ms-playwright/chromium-1100', 'Library/Caches/CocoaPods/../../../.ssh', 'Library/Messages']) {
    assert.equal(tiers.isSafeCacheTarget(path.join(h, bad), h), false, bad);
  }
  assert.equal(tiers.isSafeCacheTarget('/Users/other/Library/Caches/CocoaPods', h), false, 'outside home');
  // BRO-9646: Chrome's HTTP/JS cache leaves for a scraper profile are safe; the logins
  // (Application Support profile) and every other browser-profiles path are not.
  for (const ok of ['Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cache',
    'Library/Caches/BroadwayScorecard/browser-profiles/thetimes/Default/Code Cache',
    'Library/Caches/BroadwayScorecard/browser-profiles/ft/Profile 1/GPUCache']) assert.equal(tiers.isSafeCacheTarget(path.join(h, ok), h), true, ok);
  for (const bad of ['Library/Application Support/BroadwayScorecard/browser-profiles/nyt/Default/Cache',
    'Library/Caches/BroadwayScorecard/browser-profiles/nyt', 'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default',
    'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cookies', 'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Local Storage',
    'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Cache', 'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cache/x',
    'Library/Caches/BroadwayScorecard/browser-profiles/../../Keychains/x/Cache', 'Library/Caches/BroadwayScorecard/browser-profiles/Cookies/Default/Cache',
    'Library/Caches/Other/browser-profiles/nyt/Default/Cache']) {
    assert.equal(tiers.isSafeCacheTarget(path.join(h, bad), h), false, bad);
  }
  assert.equal(tiers.isSafeCacheTarget(`${h}/Library/Caches/BroadwayScorecard/browser-profiles/../../../.ssh/Default/Cache`, h), false, 'raw .. path');
  assert.equal(tiers.argsBusy('scraper-chrome', ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/u/Library/Application Support/BroadwayScorecard/browser-profiles/nyt']), true);
  assert.equal(tiers.argsBusy('scraper-chrome', ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']), false);
  assert.equal(tiers.argsBusy('scraper-chrome', ['tail -f /Users/u/Library/Caches/BroadwayScorecard/browser-profiles/nyt/x.log']), false, 'a tail/editor on the path does not pin the tier');
  for (const t of tiers.defaultTiers(h)) for (const p of t.targets || []) assert.equal(tiers.isSafeCacheTarget(p, h), true, `default target ${p} allowlisted`);
});

test('argsBusy: real process titles (npm runs as node, title "npm ci"); long-lived npm exec servers are not busy', () => {
  const idle = ['npm exec @playwright/mcp@latest', '/opt/homebrew/bin/node /Users/x/.claude/bin/claude', 'node scripts/gc.js', 'python3 -m http.server'];
  for (const n of ['npm', 'npx', 'yarn', 'pip', 'pip3', 'pod']) assert.equal(tiers.argsBusy(n, idle), false, n);
  assert.equal(tiers.argsBusy('npm', [...idle, 'npm ci']), true);
  assert.equal(tiers.argsBusy('npm', ['npm install --no-audit']), true);
  assert.equal(tiers.argsBusy('npm', ['/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js install']), true);
  assert.equal(tiers.argsBusy('npx', ['npx -y tsx x.ts']), true);
  assert.equal(tiers.argsBusy('npm', ['npm --prefix /tmp/app ci']), true, 'global options before the subcommand');
  assert.equal(tiers.argsBusy('pip', ['python3 -m pip --disable-pip-version-check install foo']), true);
  assert.equal(tiers.argsBusy('npm', ['npm run lint']), false);
  assert.equal(tiers.argsBusy('yarn', ['node /usr/local/lib/node_modules/yarn/bin/yarn.js install']), true);
  assert.equal(tiers.argsBusy('pip', ['/usr/bin/python3 -m pip install foo']), true);
  assert.equal(tiers.argsBusy('pod', ['ruby /opt/homebrew/bin/pod install']), true);
  assert.equal(tiers.argsBusy('codex', ['codex']), false, 'no args rule: Codex keeps pgrep -x');
});

test('busyProcess: a tier whose tool is running is skipped', () => {
  assert.equal(tiers.busyProcess(['npm', 'pod'], (n) => n === 'pod'), 'pod');
  assert.equal(tiers.busyProcess(['npm'], () => false), null);
});

test('run(): real deletes in a temp home, re-measures per tier, spares unlisted, busy and symlinked dirs', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'headroom-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'headroom-outside-'));
  try {
    const mk = (rel, mb, root = home) => { const d = path.join(root, rel); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'blob'), Buffer.alloc(mb * 1024 * 1024)); };
    mk('.npm/_cacache', 2); mk('Library/Caches/CocoaPods', 1); mk('Library/Caches/com.openai.codex', 1);
    mk('Library/Caches/ms-playwright/chromium-1', 1);
    mk('Library/Caches/BroadwayScorecard/browser-profiles', 1);
    mk('Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cache', 1);
    mk('Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Code Cache', 1);
    mk('Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cookies', 1);
    mk('Library/Application Support/BroadwayScorecard/browser-profiles/nyt/Default/Cache', 1);
    mk('victim', 1, outside);
    fs.symlinkSync(path.join(outside, 'victim'), path.join(home, 'Library/Caches/Yarn'));
    const lines = [];
    // Floor 1GB above a faked 0GB start: 2MB+1MB never reach it, so every tier runs.
    const r = tiers.run({ floorGb: 1, freeGbOverride: 0, home, log: (l) => lines.push(l), isRunning: () => false });
    assert.deepEqual(r.picked, ['package-caches', 'codex-caches', 'scraper-browser-caches']);
    for (const gone of ['.npm/_cacache', 'Library/Caches/CocoaPods', 'Library/Caches/com.openai.codex',
      'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cache', 'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Code Cache']) assert.ok(!fs.existsSync(path.join(home, gone)), gone);
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/BroadwayScorecard/browser-profiles/nyt/Default/Cookies/blob')), 'non-cache profile dirs kept');
    assert.ok(fs.existsSync(path.join(home, 'Library/Application Support/BroadwayScorecard/browser-profiles/nyt/Default/Cache/blob')), 'login profile untouched');
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/ms-playwright/chromium-1/blob')), 'playwright browsers are not a tier');
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/BroadwayScorecard/browser-profiles/blob')), 'scraper profiles kept');
    assert.ok(fs.existsSync(path.join(outside, 'victim/blob')), 'symlinked cache target not followed');
    assert.ok(lines.some((l) => /^ESCALATE  headroom floor 1GB: tiers=package-caches,codex-caches,scraper-browser-caches freed /.test(l)), lines.join('\n'));
    assert.equal(r.below, 1);
    // Above the floor: nothing runs, nothing is deleted.
    mk('.npm/_cacache', 1);
    const r2 = tiers.run({ floorGb: 40, freeGbOverride: 45, home, log: () => {}, isRunning: () => false });
    assert.deepEqual(r2.picked, []);
    assert.ok(fs.existsSync(path.join(home, '.npm/_cacache/blob')));
    // Busy tool: its tier is skipped, the next tier still runs.
    mk('Library/Caches/Codex', 1);
    const l3 = [];
    const r3 = tiers.run({ floorGb: 1, freeGbOverride: 0, home, log: (l) => l3.push(l), isRunning: (n) => n === 'npm' });
    assert.deepEqual(r3.picked, ['codex-caches']);
    assert.ok(fs.existsSync(path.join(home, '.npm/_cacache/blob')), 'npm cache kept while npm runs');
    assert.ok(l3.some((l) => /SKIP  headroom tier=package-caches — npm is running/.test(l)));
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); fs.rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('mac/disk report: 6h throttle above the floor, every run below it, LOW line fits a status description', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const last = { at: '2026-11-28T11:00:00Z' };
  assert.equal(macDisk.shouldPost({ last, nowMs: now, freeGb: 50, floorGb: 40 }), false);
  assert.equal(macDisk.shouldPost({ last, nowMs: now, freeGb: 17, floorGb: 40 }), true, 'below floor bypasses throttle');
  assert.equal(macDisk.shouldPost({ last: { at: '2026-11-28T05:00:00Z' }, nowMs: now, freeGb: 50, floorGb: 40 }), true);
  assert.equal(macDisk.shouldPost({ last, nowMs: now, freeGb: NaN, floorGb: 40 }), false);
  assert.equal(macDisk.shouldPost({ last: { ...last, low: true }, nowMs: now, freeGb: 50, floorGb: 40 }), true, 'recovery after a LOW post is published at once');
  const line = macDisk.macDiskLine({ freeGb: 17, floorGb: 40, worktrees: { total: 24, job: 20 },
    sizes: [{ label: 'job BRO-8393', kb: 4.2 * GB }, { label: 'Caches', kb: 14 * GB }, { label: 'job BRO-8416', kb: 3.5 * GB }] });
  assert.match(line, /^LOW DISK: Mac 17GB free < 40GB floor/);
  assert.ok(macDisk.statusDescription(line).length <= 140);
  assert.match(macDisk.macDiskLine({ freeGb: 50, floorGb: 40, worktrees: { total: 1, job: 0 }, sizes: null }), /^Mac disk: 50GB free/);
});

test('gc-merged-worktrees.sh runs the headroom tiers after the worktree pass (fixture repo, temp home)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-headroom-'));
  try {
    const repo = path.join(tmp, 'repo');
    const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    fs.mkdirSync(repo); g('init', '-q'); g('config', 'user.email', 't@t.t'); g('config', 'user.name', 't');
    fs.writeFileSync(path.join(repo, 'a'), 'a'); g('add', '-A'); g('commit', '-qm', 's'); g('branch', '-M', 'main');
    g('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, 'Library/Caches/CocoaPods'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Library/Caches/CocoaPods/blob'), Buffer.alloc(1024 * 1024));
    const env = { ...process.env, WORKTREE_GC_LOG: path.join(tmp, 'gc.log'), WORKTREE_GC_LOCK_DIR: path.join(tmp, 'gc.lock'),
      WORKTREE_GC_REPOS_JSON: JSON.stringify([{ name: 'fx', path: repo, worktreeDir: '.claude/worktrees', buildArtifactDirs: [] }]),
      WORKTREE_GC_DISK_FLOOR_GB: '0', WORKTREE_GC_HEADROOM_HOME: home, WORKTREE_GC_HEADROOM_IGNORE_BUSY: '1', WORKTREE_GC_HEADROOM_FREE_GB: '10', WORKTREE_GC_HEADROOM_FLOOR_GB: '40' };
    const script = fileURLToPath(new URL('./gc-merged-worktrees.sh', import.meta.url));
    const dry = execFileSync('bash', [script, '--dry-run'], { env, encoding: 'utf8', timeout: 120000 });
    assert.match(dry, /WOULD-CLEAN  headroom tier=package-caches .*CocoaPods/);
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/CocoaPods/blob')), 'dry run deletes nothing');
    const out = execFileSync('bash', [script], { env, encoding: 'utf8', timeout: 120000 });
    assert.match(out, /ESCALATE  headroom floor 40GB: tiers=package-caches freed 1MB/);
    assert.match(out, /ALERT: disk free still below headroom floor 40GB after the safe cache tiers/);
    assert.ok(!fs.existsSync(path.join(home, 'Library/Caches/CocoaPods')));
    assert.ok(out.indexOf('ESCALATE') > out.indexOf('DIGEST[fx]'), 'tiers run after the worktree pass');
    // A fixture run WITHOUT the temp-home seam must not touch real caches at all.
    const { WORKTREE_GC_HEADROOM_HOME, ...noSeam } = env; void WORKTREE_GC_HEADROOM_HOME;
    assert.doesNotMatch(execFileSync('bash', [script, '--dry-run'], { env: noSeam, encoding: 'utf8', timeout: 120000 }), /headroom/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('headroom CLI refuses a temp-path --home that symlinks to the real home (ship-check/Codex)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'headroom-link-'));
  const link = path.join(tmp, 'home');
  fs.symlinkSync(os.homedir(), link);
  try {
    const out = execFileSync('node', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib/disk-headroom-tiers.js'), '--floor-gb=40', '--free-gb=0', '--dry-run', `--home=${link}`],
      { encoding: 'utf8', env: { ...process.env, WORKTREE_GC_HEADROOM_IGNORE_BUSY: '1' } });
    assert.match(out, /--home rejected/);
    assert.doesNotMatch(out, /WOULD-CLEAN/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('run(): above the floor sizes nothing and deletes nothing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'headroom-above-'));
  try {
    fs.mkdirSync(path.join(tmp, '.npm/_cacache'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.npm/_cacache/x'), 'x'.repeat(4096));
    const tiers = require('./lib/disk-headroom-tiers.js');
    const r = tiers.run({ floorGb: 40, freeGbOverride: 100, home: tmp, log: () => {}, isRunning: () => false });
    assert.equal(r.freed, 0);
    assert.deepEqual(r.picked, []);
    assert.ok(fs.existsSync(path.join(tmp, '.npm/_cacache/x')));
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

// BRO-8526: landed, idle job worktrees with leftover code edits are snapshotted
// to refs/gc-snapshots/ and removed instead of being kept forever.
const snap = require('./lib/worktree-gc-snapshot.js');

test('snapshot classifyEntries: captures edits/untracked/deletes; refuses staged+unstaged, conflicts, nested repos, big files', () => {
  const size = (n) => () => n;
  assert.equal(snap.classifyEntries([], size(1)).eligible, false);
  const ok = snap.classifyEntries([{ xy: ' M', path: 'a.js' }, { xy: 'M ', path: 'b.js' }, { xy: '??', path: 'c.js' }, { xy: ' D', path: 'd.js' }, { xy: 'A ', path: 'e.js' }], size(10));
  assert.deepEqual([ok.eligible, ok.files, ok.bytes], [true, 5, 40]);
  assert.match(snap.classifyEntries([{ xy: 'MM', path: 'a.js' }], size(1)).reason, /staged and unstaged/);
  assert.match(snap.classifyEntries([{ xy: 'UU', path: 'a.js' }], size(1)).reason, /conflict/);
  assert.match(snap.classifyEntries([{ xy: '??', path: 'sub/' }], size(1)).reason, /nested/);
  assert.match(snap.classifyEntries([{ xy: '??', path: 'big' }], size(snap.MAX_FILE_BYTES + 1)).reason, /over 20MB/);
  assert.match(snap.classifyEntries([{ xy: '??', path: 'sock' }], () => null).reason, /not a regular file/);
  const B = 'a'.repeat(40);
  const hidden = snap.hiddenFromStatus(`H 100644 ${B} 0\ta.js\0h 100644 ${B} 0\tb.js\0S 100644 ${B} 0\tc d.js\0`);
  assert.deepEqual(hidden.map((h) => [h.tag, h.path]), [['h', 'b.js'], ['S', 'c d.js']]);
  const none = () => { throw new Error('must not hash'); };
  assert.equal(snap.riskyHidden([{ tag: 'S', blob: B, path: 'gone' }], { exists: () => false, hashOf: none }), null, 'sparse-omitted file is safe');
  assert.equal(snap.riskyHidden([{ tag: 'S', blob: B, path: 'x' }], { exists: () => true, hashOf: () => [B] }), null, 'on disk, unchanged');
  assert.equal(snap.riskyHidden([{ tag: 'S', blob: B, path: 'x' }], { exists: () => true, hashOf: () => ['b'.repeat(40)] }), 'x');
  assert.equal(snap.riskyHidden([{ tag: 'h', blob: B, path: 'y' }], { exists: () => false, hashOf: () => [''] }), 'y', 'assume-unchanged deleted file refuses');
  assert.deepEqual(snap.parseStatusZ(' R new.js\0old.js\0?? x\0').map((e) => e.path), ['new.js', 'x']);
  assert.match(snap.snapshotRef('/x/job-linear-BRO-1-ab', new Date('2026-11-29T01:02:03Z')), /^refs\/gc-snapshots\/job-linear-BRO-1-ab-20261129-010203$/);
});

function fixtureRepo(tmp) {
  const repo = path.join(tmp, 'repo');
  const g = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
  fs.mkdirSync(repo); g('init', '-q'); g('config', 'user.email', 't@t.t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.js'), 'a\n'); fs.writeFileSync(path.join(repo, 'gone.js'), 'g\n');
  g('add', '-A'); g('commit', '-qm', 's'); g('branch', '-M', 'main');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { repo, g };
}
const ageTree = (dir) => execFileSync('find', [dir, '-exec', 'touch', '-h', '-t', '202601010000', '{}', '+']);

test('snapshot(): commit holds the exact working tree (parent HEAD), worktree index untouched, create-only ref', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-snap-'));
  try {
    const { repo, g } = fixtureRepo(tmp);
    fs.writeFileSync(path.join(repo, 'a.js'), 'edited\n');
    fs.writeFileSync(path.join(repo, 'new.js'), 'new\n');
    fs.rmSync(path.join(repo, 'gone.js'));
    const before = g('status', '--porcelain');
    assert.equal(snap.snapshot(repo, { checkOnly: true }).eligible, true);
    assert.equal(g('for-each-ref', 'refs/gc-snapshots/'), '', 'check-only writes nothing');
    const r = snap.snapshot(repo, { now: new Date('2026-11-29T00:00:00Z') });
    assert.equal(r.eligible, true, r.reason);
    assert.equal(g('status', '--porcelain'), before, 'worktree state and index unchanged');
    assert.equal(g('show', `${r.ref}:a.js`), 'edited\n');
    assert.equal(g('show', `${r.ref}:new.js`), 'new\n');
    assert.throws(() => g('cat-file', '-e', `${r.ref}:gone.js`));
    assert.equal(g('rev-parse', `${r.ref}^`).trim(), g('rev-parse', 'HEAD').trim());
    // A retry with the same content reuses the ref instead of adding one per hour.
    const again = snap.snapshot(repo, { now: new Date('2026-11-29T01:00:00Z') });
    assert.deepEqual([again.reused, again.ref], [true, r.ref]);
    assert.equal(g('for-each-ref', 'refs/gc-snapshots/').trim().split('\n').length, 1);
    assert.equal(snap.verifyAgainst(repo, r.ref).eligible, true);
    fs.writeFileSync(path.join(repo, 'new.js'), 'written after snapshot\n');
    assert.match(snap.verifyAgainst(repo, r.ref).reason, /changed since snapshot/);
    assert.equal(snap.verifyAgainst(repo, 'refs/gc-snapshots/nope').eligible, false);
    assert.match(snap.snapshot(repo, { checkOnly: true, openHandles: () => true }).reason, /file open/);
    g('update-index', '--assume-unchanged', 'a.js');
    assert.match(snap.snapshot(repo, { checkOnly: true }).reason, /assume-unchanged\/skip-worktree path a\.js/);
    g('update-index', '--no-assume-unchanged', 'a.js');
    // Sparse checkout: a skip-worktree file absent from disk does not block, and its blob stays in the snapshot.
    fs.writeFileSync(path.join(repo, 'sparse.js'), 's\n'); g('add', 'sparse.js'); g('commit', '-qm', 'sp', '--', 'sparse.js');
    g('update-index', '--skip-worktree', 'sparse.js'); fs.rmSync(path.join(repo, 'sparse.js'));
    const sp = snap.snapshot(repo, { now: new Date('2026-11-29T02:00:00Z') });
    assert.equal(sp.eligible, true, sp.reason);
    assert.equal(g('show', `${sp.ref}:sparse.js`), 's\n');
    g('add', 'a.js'); fs.writeFileSync(path.join(repo, 'a.js'), 'again\n');
    assert.match(snap.snapshot(repo).reason, /staged and unstaged/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('gc-merged-worktrees.sh: idle landed job worktree with code edits is snapshotted then removed; a fresh one is kept', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-snap-e2e-'));
  try {
    const { repo, g } = fixtureRepo(tmp);
    const wtDir = path.join(repo, '.claude/worktrees');
    const idle = path.join(wtDir, 'job-linear-BRO-1-idle');
    const fresh = path.join(wtDir, 'job-linear-BRO-2-fresh');
    g('worktree', 'add', '-q', '-b', 'job/linear-BRO-1-idle', idle, 'main');
    g('worktree', 'add', '-q', '-b', 'job/linear-BRO-2-fresh', fresh, 'main');
    for (const w of [idle, fresh]) { fs.writeFileSync(path.join(w, 'a.js'), 'leftover edit\n'); fs.writeFileSync(path.join(w, 'note.js'), 'x\n'); }
    ageTree(idle);
    const leases = path.join(tmp, 'leases'); fs.mkdirSync(leases);
    const env = { ...process.env, WORKTREE_GC_LOG: path.join(tmp, 'gc.log'), WORKTREE_GC_LOCK_DIR: path.join(tmp, 'gc.lock'),
      WORKTREE_GC_REPOS_JSON: JSON.stringify([{ name: 'fx', path: repo, worktreeDir: '.claude/worktrees', buildArtifactDirs: [] }]),
      WORKTREE_GC_DISK_FLOOR_GB: '0', WORKTREE_GC_HEADROOM_FLOOR_GB: '0', BSC_JOB_LEASE_ROOT: leases };
    const script = fileURLToPath(new URL('./gc-merged-worktrees.sh', import.meta.url));
    const dry = execFileSync('bash', [script, '--dry-run'], { env, encoding: 'utf8', timeout: 180000 });
    assert.match(dry, /WOULD-SNAPSHOT-REMOVE  \[fx\] job-linear-BRO-1-idle/);
    assert.match(dry, /WOULD-SKIP  \[fx\] job-linear-BRO-2-fresh/);
    assert.equal(g('for-each-ref', 'refs/gc-snapshots/'), '', 'dry run writes no ref');
    const out = execFileSync('bash', [script], { env, encoding: 'utf8', timeout: 180000 });
    assert.match(out, /SNAPSHOT-REMOVE \[fx\] job-linear-BRO-1-idle .*"ref":"refs\/gc-snapshots\/job-linear-BRO-1-idle-/);
    assert.doesNotMatch(out, /NOTE  \[fx\] job-linear-BRO-1-idle — edits snapshot not used/);
    assert.ok(!fs.existsSync(idle), 'idle worktree removed');
    assert.ok(fs.existsSync(path.join(fresh, 'note.js')), 'fresh worktree untouched');
    const ref = g('for-each-ref', '--format=%(refname)', 'refs/gc-snapshots/').trim();
    assert.equal(g('show', `${ref}:a.js`), 'leftover edit\n');
    assert.equal(g('show', `${ref}:note.js`), 'x\n');
    // Kill switch restores the old keep behaviour.
    fs.writeFileSync(path.join(fresh, 'a.js'), 'y\n'); ageTree(fresh);
    const off = execFileSync('bash', [script, '--dry-run'], { env: { ...env, WORKTREE_GC_SNAPSHOT_DIRTY: '0' }, encoding: 'utf8', timeout: 180000 });
    assert.match(off, /WOULD-SKIP  \[fx\] job-linear-BRO-2-fresh/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('gc-merged-worktrees.sh: under disk pressure an idle unpinned kept worktree loses .next (never node_modules); no pressure, fresh or pinned keeps it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-pressure-'));
  let sleeper;
  try {
    const { repo, g } = fixtureRepo(tmp);
    const wt = path.join(repo, '.claude/worktrees', 'job-linear-BRO-3-failed');
    g('worktree', 'add', '-q', '-b', 'job/linear-BRO-3-failed', wt, 'main');
    const w = (...a) => execFileSync('git', a, { cwd: wt, stdio: 'pipe', encoding: 'utf8' });
    fs.writeFileSync(path.join(wt, '.gitignore'), '.next/\nnode_modules/\nios/build/\nios/Pods/\n');
    w('add', '.gitignore'); w('commit', '-qm', 'unmerged work');
    const fill = () => {
      for (const d of ['.next', 'node_modules', 'ios/build', 'ios/Pods']) { fs.mkdirSync(path.join(wt, d), { recursive: true }); fs.writeFileSync(path.join(wt, d, 'blob'), Buffer.alloc(64 * 1024)); }
    };
    // Ages every file except .git (build output included: the pressure idle check scans it).
    const ageHours = (h) => { const t = new Date(Date.now() - h * 3600e3);
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else fs.utimesSync(f, t, t); } };
      walk(wt); };
    const { cwdPinStatus } = require('./lib/gc-worktree-liveness.js');
    const waitPin = async (want) => { for (let i = 0; i < 50; i++) { if ((cwdPinStatus(wt).pin === 'none') === (want === 'none')) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(`pin never became ${want}`); };
    fill(); ageHours(5);
    const leases = path.join(tmp, 'leases'); fs.mkdirSync(leases);
    const env = { ...process.env, WORKTREE_GC_LOG: path.join(tmp, 'gc.log'), WORKTREE_GC_LOCK_DIR: path.join(tmp, 'gc.lock'),
      WORKTREE_GC_REPOS_JSON: JSON.stringify([{ name: 'fx', path: repo, worktreeDir: '.claude/worktrees', buildArtifactDirs: ['ios/build', 'ios/Pods'] }]),
      WORKTREE_GC_DISK_FLOOR_GB: '0', WORKTREE_GC_HEADROOM_FLOOR_GB: '40', WORKTREE_GC_HEADROOM_FREE_GB: '60', BSC_JOB_LEASE_ROOT: leases };
    const script = fileURLToPath(new URL('./gc-merged-worktrees.sh', import.meta.url));
    const run = (extra = {}, args = []) => execFileSync('bash', [script, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 180000 });
    const strip = /STRIP  job-linear-BRO-3-failed/;
    // Plenty of disk: kept (5h idle is under the 3-day rule).
    assert.doesNotMatch(run(), strip);
    assert.ok(fs.existsSync(path.join(wt, '.next/blob')));
    // Floor 0 disables pressure.
    assert.doesNotMatch(run({ WORKTREE_GC_HEADROOM_FREE_GB: '10', WORKTREE_GC_HEADROOM_FLOOR_GB: '0' }), strip);
    // A process with its cwd in the worktree pins it.
    sleeper = spawn('sleep', ['60'], { cwd: wt, stdio: 'ignore' });
    await waitPin('pinned');
    assert.doesNotMatch(run({ WORKTREE_GC_HEADROOM_FREE_GB: '10' }), strip);
    assert.ok(fs.existsSync(path.join(wt, '.next/blob')), 'pinned worktree keeps .next');
    await new Promise((r) => { sleeper.once('exit', r); sleeper.kill(); }); sleeper = null;
    await waitPin('none');
    // Pressure, idle, unpinned: dry run reports and deletes nothing.
    assert.match(run({ WORKTREE_GC_HEADROOM_FREE_GB: '10' }, ['--dry-run']), /WOULD-STRIP  job-linear-BRO-3-failed\/\.next — .*disk pressure \(10GB free < 40GB floor\)/);
    assert.ok(fs.existsSync(path.join(wt, '.next/blob')));
    // Real run strips .next only.
    const out = run({ WORKTREE_GC_HEADROOM_FREE_GB: '10' });
    assert.match(out, /STRIP  job-linear-BRO-3-failed\/\.next — freed .*disk pressure/);
    assert.doesNotMatch(out, /STRIP  job-linear-BRO-3-failed\/(node_modules|ios\/Pods)/);
    assert.match(out, /STRIP  job-linear-BRO-3-failed\/ios\/build — freed .*disk pressure/);
    assert.ok(fs.existsSync(path.join(wt, 'ios/Pods/blob')), 'Pods kept');
    assert.ok(!fs.existsSync(path.join(wt, '.next')), '.next stripped');
    assert.ok(fs.existsSync(path.join(wt, 'node_modules/blob')), 'node_modules kept');
    assert.ok(fs.existsSync(wt), 'worktree itself kept');
    // Recently touched source: kept even under pressure.
    fill(); ageHours(5); fs.utimesSync(path.join(wt, 'a.js'), new Date(), new Date());
    assert.doesNotMatch(run({ WORKTREE_GC_HEADROOM_FREE_GB: '10' }), strip);
    // Build output still being written (source idle, cwd elsewhere): kept.
    ageHours(5); fs.writeFileSync(path.join(wt, '.next/fresh'), 'x');
    assert.doesNotMatch(run({ WORKTREE_GC_HEADROOM_FREE_GB: '10' }), strip);
    assert.ok(fs.existsSync(path.join(wt, '.next/blob')), 'fresh worktree keeps .next');
  } finally { if (sleeper) sleeper.kill(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('gc-merged-worktrees.sh (BRO-9646): a landed worktree kept for local inputs still loses .next under disk pressure; a possible live lease or a non-job detached HEAD keeps it', async () => {
  let sleeper;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-kept-inputs-')));
  try {
    const { repo, g } = fixtureRepo(tmp);
    fs.writeFileSync(path.join(repo, '.gitignore'), '.next/\nnode_modules/\ndata/private/\n');
    fs.mkdirSync(path.join(repo, 'data')); fs.writeFileSync(path.join(repo, 'data/tracked.json'), '{}'); // so git names data/private/, not data/
    g('add', '-A'); g('commit', '-qm', 'ignore'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const names = ['job-kept-inputs', 'job-kept-detached', 'mine-detached'];
    const wts = Object.fromEntries(names.map((n) => [n, path.join(repo, '.claude/worktrees', n)]));
    const old = new Date(Date.now() - 5 * 3600e3);
    for (const n of names) {
      if (n.endsWith('detached')) g('worktree', 'add', '-q', '--detach', wts[n], 'main');
      else g('worktree', 'add', '-q', '-b', `job/${n}`, wts[n], 'main');
      for (const d of ['.next', 'node_modules', 'data/private']) {
        fs.mkdirSync(path.join(wts[n], d), { recursive: true });
        fs.writeFileSync(path.join(wts[n], d, 'blob'), Buffer.alloc(64 * 1024));
      }
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else fs.utimesSync(f, old, old); } };
      walk(wts[n]);
    }
    const has = (n, d) => fs.existsSync(path.join(wts[n], d, 'blob'));
    const leases = path.join(tmp, 'leases'); fs.mkdirSync(leases);
    const env = { ...process.env, WORKTREE_GC_LOG: path.join(tmp, 'gc.log'), WORKTREE_GC_LOCK_DIR: path.join(tmp, 'gc.lock'),
      WORKTREE_GC_REPOS_JSON: JSON.stringify([{ name: 'fx', path: repo, worktreeDir: '.claude/worktrees', buildArtifactDirs: [] }]),
      WORKTREE_GC_DISK_FLOOR_GB: '0', WORKTREE_GC_HEADROOM_FLOOR_GB: '40', WORKTREE_GC_HEADROOM_FREE_GB: '10', BSC_JOB_LEASE_ROOT: leases };
    const script = fileURLToPath(new URL('./gc-merged-worktrees.sh', import.meta.url));
    const run = (args = []) => execFileSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 180000 });
    const dry = run(['--dry-run']);
    assert.match(dry, /KEEP .*job-kept-inputs — local inputs \(keeps: data\/private\/\)/);
    for (const n of names.slice(0, 2)) { assert.match(dry, new RegExp(`WOULD-STRIP  ${n}/\\.next`)); assert.ok(has(n, '.next'), 'dry run deletes nothing'); }
    // A half-written lease could be anyone's: it reads as live, nothing is stripped.
    const lease = path.join(leases, 'x', 'lease.json');
    fs.mkdirSync(path.dirname(lease)); fs.writeFileSync(lease, '{');
    run();
    for (const n of names) assert.ok(has(n, '.next'), `${n} keeps .next while a lease may be live`);
    fs.rmSync(path.dirname(lease), { recursive: true });
    // A session sitting in the detached one, no file touched for 9 days:
    // the 3-day rule applies, and a live process must stop it.
    const aged = new Date(Date.now() - 9 * 86400e3);
    const ageAll = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const f = path.join(d, e.name); if (e.isDirectory()) ageAll(f); else fs.utimesSync(f, aged, aged); } };
    ageAll(wts['mine-detached']);
    const { cwdPinStatus } = require('./lib/gc-worktree-liveness.js');
    sleeper = spawn('sleep', ['60'], { cwd: wts['job-kept-detached'], stdio: 'ignore' });
    const waitPin = async (pinned) => { for (let i = 0; i < 50; i++) { if ((cwdPinStatus(wts['job-kept-detached']).pin !== 'none') === pinned) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(`pinned never became ${pinned}`); };
    await waitPin(true);
    ageAll(wts['job-kept-detached']);
    run();
    for (const d of ['.next', 'node_modules']) assert.ok(has('job-kept-detached', d), `a live process keeps ${d}`);
    await new Promise((r) => { sleeper.once('exit', r); sleeper.kill(); }); sleeper = null;
    await waitPin(false);
    // Same age, nobody there: the 3-day rule takes .next but never the install.
    assert.match(run(), /STRIP  job-kept-detached\/\.next — freed .*untouched >/);
    assert.ok(has('job-kept-detached', 'node_modules'), 'installs stay under the 3-day rule too');
    fs.mkdirSync(path.join(wts['job-kept-detached'], '.next')); fs.writeFileSync(path.join(wts['job-kept-detached'], '.next/blob'), 'x');
    for (const d of ['.next', 'node_modules', 'data/private']) fs.utimesSync(path.join(wts['job-kept-detached'], d, 'blob'), old, old);
    fs.utimesSync(path.join(wts['job-kept-detached'], 'a.js'), old, old);
    fs.mkdirSync(path.join(wts['job-kept-inputs'], '.next'), { recursive: true }); fs.writeFileSync(path.join(wts['job-kept-inputs'], '.next/blob'), 'x'); fs.utimesSync(path.join(wts['job-kept-inputs'], '.next/blob'), old, old);
    const out = run();
    for (const n of names.slice(0, 2)) { assert.match(out, new RegExp(`STRIP  ${n}/\\.next — freed .*disk pressure`)); assert.ok(!has(n, '.next')); }
    assert.ok(has('mine-detached', '.next'), 'a detached worktree that is not a job is left alone');
    for (const n of names) for (const d of ['node_modules', 'data/private']) assert.ok(has(n, d), `${n}/${d} kept`);
  } finally { if (sleeper) sleeper.kill(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
