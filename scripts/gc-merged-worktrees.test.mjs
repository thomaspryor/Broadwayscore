import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { decideRemoteBranchPrune } = require('./lib/remote-branch-prune.js');

const now = Date.parse('2026-10-29T00:00:00Z');
const old = '2026-10-01T00:00:00Z';
const base = { mergedIntoMain: true, tipCommittedAt: old, now };

test('prunes merged throwaway-prefix branches', () => {
  for (const branch of ['worktree-foo', 'job/abc', 'claude/x', 'bro-123-fix']) {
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
    mk('victim', 1, outside);
    fs.symlinkSync(path.join(outside, 'victim'), path.join(home, 'Library/Caches/Yarn'));
    const lines = [];
    // Floor 1GB above a faked 0GB start: 2MB+1MB never reach it, so every tier runs.
    const r = tiers.run({ floorGb: 1, freeGbOverride: 0, home, log: (l) => lines.push(l), isRunning: () => false });
    assert.deepEqual(r.picked, ['package-caches', 'codex-caches']);
    for (const gone of ['.npm/_cacache', 'Library/Caches/CocoaPods', 'Library/Caches/com.openai.codex']) assert.ok(!fs.existsSync(path.join(home, gone)), gone);
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/ms-playwright/chromium-1/blob')), 'playwright browsers are not a tier');
    assert.ok(fs.existsSync(path.join(home, 'Library/Caches/BroadwayScorecard/browser-profiles/blob')), 'scraper profiles kept');
    assert.ok(fs.existsSync(path.join(outside, 'victim/blob')), 'symlinked cache target not followed');
    assert.ok(lines.some((l) => /^ESCALATE  headroom floor 1GB: tiers=package-caches,codex-caches freed /.test(l)), lines.join('\n'));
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
