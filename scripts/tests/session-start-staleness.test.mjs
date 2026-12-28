// BRO-2663: nothing warned when the ~/Broadwayscore CODE checkout itself was
// behind origin/main — a crown session read a stale checkout (18 commits
// behind) and nearly concluded a landed commit's tests had been reverted,
// when they hadn't. Real functions via require() — never copies (CLAUDE.md
// §15). See scripts/lib/code-checkout-staleness.js for the full incident.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { execFileSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { realNowMs } from '../../tests/helpers/clock-shift.mjs';

const require = createRequire(import.meta.url);
const {
  formatCodeCheckoutStaleMessage,
  runCodeCheckoutStalenessCheck,
  UNPUSHED_BACKLOG_THRESHOLD,
} = require('../lib/code-checkout-staleness.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── formatCodeCheckoutStaleMessage: pure ────────────────────────────────────

test('formatCodeCheckoutStaleMessage: behind-only carries the ff-only remedy and the data/audit telemetry note', () => {
  const msg = formatCodeCheckoutStaleMessage({ behind: 18, ahead: 0 }, '/Users/tompryor/Broadwayscore');
  assert.match(msg, /STALE CODE CHECKOUT/);
  assert.match(msg, /18 commit\(s\) behind/);
  assert.match(msg, /git merge --ff-only origin\/main/);
  assert.match(msg, /data\/audit/, 'must warn about the telemetry that blocks the ff-only merge');
  assert.match(msg, /commit\s+it first/i);
  assert.match(msg, /Do NOT `git stash`/, 'must steer away from the forbidden remedy on the shared checkout');
});

test('formatCodeCheckoutStaleMessage: diverged (behind AND ahead) does not claim ff-only works', () => {
  const msg = formatCodeCheckoutStaleMessage({ behind: 3, ahead: 2 }, '/Users/tompryor/Broadwayscore');
  assert.match(msg, /DIVERGED/);
  assert.doesNotMatch(msg, /--ff-only/, 'ff-only cannot succeed once local commits exist, must not be suggested');
});

test('formatCodeCheckoutStaleMessage: current checkout (0 behind) produces no message', () => {
  assert.equal(formatCodeCheckoutStaleMessage({ behind: 0, ahead: 0 }, '/repo'), null);
  assert.equal(formatCodeCheckoutStaleMessage({ behind: 0, ahead: 4 }, '/repo'), null, 'ahead-only (normal worktree state) is not a staleness warning');
});

// ── runCodeCheckoutStalenessCheck: real git repos ───────────────────────────

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeScratchRepoTrio() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-2663-staleness-'));
  const originDir = path.join(root, 'origin.git');
  const seedDir = path.join(root, 'seed');
  const cloneDir = path.join(root, 'clone');

  fs.mkdirSync(originDir);
  git(originDir, ['init', '--bare', '-q', '-b', 'main']);

  fs.mkdirSync(seedDir);
  git(seedDir, ['init', '-q', '-b', 'main']);
  git(seedDir, ['config', 'user.email', 'test@example.com']);
  git(seedDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(seedDir, 'a.txt'), '1');
  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-q', '-m', 'c1']);
  git(seedDir, ['remote', 'add', 'origin', originDir]);
  git(seedDir, ['push', '-q', 'origin', 'main']);

  execFileSync('git', ['clone', '-q', originDir, cloneDir], { encoding: 'utf8' });
  git(cloneDir, ['config', 'user.email', 'test@example.com']);
  git(cloneDir, ['config', 'user.name', 'Test']);

  return { root, originDir, seedDir, cloneDir };
}

function pushMoreCommits(seedDir, count) {
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(seedDir, `extra-${i}.txt`), String(i));
    git(seedDir, ['add', '.']);
    git(seedDir, ['commit', '-q', '-m', `extra ${i}`]);
  }
  git(seedDir, ['push', '-q', 'origin', 'main']);
}

test('runCodeCheckoutStalenessCheck: reports a non-zero behind count when HEAD is an ancestor of origin/main', () => {
  const { root, seedDir, cloneDir } = makeScratchRepoTrio();
  try {
    pushMoreCommits(seedDir, 2);

    const { behind, ahead, message } = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });

    assert.equal(ahead, 0);
    assert.equal(behind, 2, 'clone HEAD is exactly 2 commits behind the pushed origin/main');
    assert.match(message, /STALE CODE CHECKOUT/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runCodeCheckoutStalenessCheck: goes to zero-behind once HEAD is brought current (proves the prior assertion can fail)', () => {
  // Same scenario as the previous test, but this time we apply the hook's
  // own remedy before asserting. If the behind-count logic were broken (e.g.
  // always returning a hardcoded non-zero, or comparing the wrong refs),
  // this assertion — not the previous one — is what would go red.
  const { root, seedDir, cloneDir } = makeScratchRepoTrio();
  try {
    pushMoreCommits(seedDir, 2);
    runCodeCheckoutStalenessCheck({ repoDir: cloneDir }); // fetches origin/main into the clone's tracking ref

    git(cloneDir, ['merge', '--ff-only', 'origin/main']);

    const { behind, ahead, message } = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
    assert.equal(behind, 0, 'HEAD now IS origin/main — must read as current, not stale');
    assert.equal(ahead, 0);
    assert.equal(message, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runCodeCheckoutStalenessCheck: diverged when the clone has local commits AND origin has moved on', () => {
  const { root, seedDir, cloneDir } = makeScratchRepoTrio();
  try {
    pushMoreCommits(seedDir, 1);
    fs.writeFileSync(path.join(cloneDir, 'local.txt'), 'local');
    git(cloneDir, ['add', '.']);
    git(cloneDir, ['commit', '-q', '-m', 'local commit']);

    const { behind, ahead, message } = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
    assert.equal(behind, 1);
    assert.equal(ahead, 1);
    assert.match(message, /DIVERGED/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ── BRO-3006: local main AHEAD of origin/main (unpushed backlog) ─────────

test('formatCodeCheckoutStaleMessage: local main ahead past the threshold warns UNPUSHED BACKLOG with the count', () => {
  const msg = formatCodeCheckoutStaleMessage({ behind: 0, ahead: 86, branch: 'main' }, '/repo');
  assert.match(msg, /UNPUSHED BACKLOG/);
  assert.match(msg, /86 commit\(s\) ahead of origin\/main/);
  assert.match(msg, /git log --oneline origin\/main\.\.main/);
});

test('formatCodeCheckoutStaleMessage: no backlog warning at or under the threshold, or off main', () => {
  assert.equal(formatCodeCheckoutStaleMessage({ behind: 0, ahead: UNPUSHED_BACKLOG_THRESHOLD, branch: 'main' }, '/repo'), null);
  assert.equal(formatCodeCheckoutStaleMessage({ behind: 0, ahead: 40, branch: 'claude/feature-x' }, '/repo'), null,
    'a feature or harness branch is ahead by design');
  assert.equal(formatCodeCheckoutStaleMessage({ behind: 0, ahead: 40 }, '/repo'), null, 'unknown branch stays silent');
});

function commitLocally(cloneDir, count, tag = 'a') {
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(path.join(cloneDir, `local-${tag}-${i}.txt`), String(i));
    git(cloneDir, ['add', '.']);
    git(cloneDir, ['commit', '-q', '-m', `local ${i}`]);
  }
}

test('runCodeCheckoutStalenessCheck: real repo, local main 6 ahead of origin/main warns UNPUSHED BACKLOG', () => {
  const { root, cloneDir } = makeScratchRepoTrio();
  try {
    commitLocally(cloneDir, UNPUSHED_BACKLOG_THRESHOLD + 1);
    const { behind, ahead, branch, message } = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
    assert.equal(behind, 0);
    assert.equal(ahead, 6);
    assert.equal(branch, 'main');
    assert.match(message, /UNPUSHED BACKLOG: local main .* is 6 commit\(s\) ahead/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runCodeCheckoutStalenessCheck: real repo, 5 ahead / even / behind print no backlog warning', () => {
  const { root, seedDir, cloneDir } = makeScratchRepoTrio();
  try {
    assert.equal(runCodeCheckoutStalenessCheck({ repoDir: cloneDir }).message, null, 'even with origin/main');
    pushMoreCommits(seedDir, 1);
    const behindOnly = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
    assert.doesNotMatch(behindOnly.message, /UNPUSHED BACKLOG/);
    git(cloneDir, ['merge', '--ff-only', '-q', 'origin/main']);
    commitLocally(cloneDir, UNPUSHED_BACKLOG_THRESHOLD);
    const atThreshold = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
    assert.equal(atThreshold.ahead, 5);
    assert.equal(atThreshold.message, null);
    commitLocally(cloneDir, 1, 'b');
    git(cloneDir, ['checkout', '-q', '-b', 'feature']);
    assert.equal(runCodeCheckoutStalenessCheck({ repoDir: cloneDir }).message, null, 'same commits on a feature branch');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// ── session-start.sh wiring ──────────────────────────────────────────────

test('session-start.sh (repo copy) is wired to code-checkout-staleness.js and skips inside a worktree', () => {
  const hookSrc = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh'), 'utf8');
  assert.match(hookSrc, /scripts\/lib\/code-checkout-staleness\.js/, 'hook must require the lib, not just leave it unused');
  assert.match(hookSrc, /runCodeCheckoutStalenessCheck/);
  assert.match(hookSrc, /\.claude\/worktrees\//, 'must gate out worktree sessions — a worktree branch is ahead of origin/main by definition');
});

test('session-start.sh (global ~/.claude copy) carries the same wiring — local sessions self-skip the repo copy', () => {
  const globalPath = path.join(os.homedir(), '.claude', 'hooks', 'session-start.sh');
  if (!fs.existsSync(globalPath)) return; // cloud sandboxes have no ~/.claude
  const hookSrc = fs.readFileSync(globalPath, 'utf8');
  assert.match(hookSrc, /scripts\/lib\/code-checkout-staleness\.js/);
  assert.match(hookSrc, /runCodeCheckoutStalenessCheck/);
  assert.match(hookSrc, /\.claude\/worktrees\//);
});

// ── BRO-4229: cloud auto-sync (fast-forward only) ───────────────────────────
// Real scratch repos, real git. Every refusal must leave HEAD and the tree
// exactly as they were.

const {
  trySyncCodeCheckout,
  reconcileInterruptedFastForward,
  formatCodeCheckoutSyncMessage,
  registeredHookScripts,
} = require('../lib/code-checkout-staleness.js');

function withTrio(fn) {
  const trio = makeScratchRepoTrio();
  try { return fn(trio); } finally { fs.rmSync(trio.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}
function staleThenSync(cloneDir, env = {}) {
  const r = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
  return trySyncCodeCheckout({ repoDir: cloneDir, behind: r.behind, ahead: r.ahead, env });
}
function commitIn(dir, file, content, msg) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', msg]);
}

test('trySyncCodeCheckout: behind-only fast-forwards to origin/main and says how to undo', () => withTrio(({ seedDir, cloneDir }) => {
  const before = git(cloneDir, ['rev-parse', 'HEAD']);
  pushMoreCommits(seedDir, 3);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
  assert.equal(s.from, before);
  const msg = formatCodeCheckoutSyncMessage(s, cloneDir);
  assert.match(msg, /CODE CHECKOUT SYNCED: fast-forwarded .* by 3 commit\(s\)/);
  assert.match(msg, new RegExp(`reset --keep ${before.slice(0, 11)}`));
}));

test('trySyncCodeCheckout: diverged (local commits) is left alone — fast-forward only', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1);
  commitIn(cloneDir, 'local.txt', 'local', 'local work');
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /fast-forward only/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('trySyncCodeCheckout: uncommitted tracked change refuses and the edit survives', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1);
  fs.writeFileSync(path.join(cloneDir, 'a.txt'), 'edited');
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /uncommitted changes/);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'a.txt'), 'utf8'), 'edited');
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('trySyncCodeCheckout: an untracked file the fast-forward would overwrite makes git refuse; nothing changes', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1); // adds extra-0.txt upstream
  fs.writeFileSync(path.join(cloneDir, 'extra-0.txt'), 'mine');
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /fast-forward refused/);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'extra-0.txt'), 'utf8'), 'mine');
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('trySyncCodeCheckout: an operation in progress (MERGE_HEAD) refuses', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(cloneDir, '.git', 'MERGE_HEAD'), `${head}\n`);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /MERGE_HEAD in progress/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('trySyncCodeCheckout: refuses when origin/main deletes a hook script this session has registered', () => withTrio(({ seedDir, cloneDir }) => {
  const settings = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash "$R/.claude/hooks/gone.sh"' }] }] } });
  commitIn(seedDir, '.claude/settings.json', settings, 'register gone.sh');
  commitIn(seedDir, '.claude/hooks/gone.sh', 'exit 0\n', 'add gone.sh');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  git(seedDir, ['rm', '-q', '.claude/hooks/gone.sh']);
  git(seedDir, ['commit', '-q', '-m', 'retire gone.sh']);
  git(seedDir, ['push', '-q', 'origin', 'main']);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /removes registered hook script\(s\): \.claude\/hooks\/gone\.sh/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('trySyncCodeCheckout: CODE_SYNC_DISABLED=1 is a kill switch', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1);
  const s = staleThenSync(cloneDir, { CODE_SYNC_DISABLED: '1' });
  assert.equal(s.synced, false);
  assert.match(s.reason, /disabled/);
}));

test('trySyncCodeCheckout: a changed CLAUDE.md / settings.json is called out for re-read / new session', () => withTrio(({ seedDir, cloneDir }) => {
  commitIn(seedDir, 'CLAUDE.md', 'new rules', 'rules');
  commitIn(seedDir, '.claude/settings.json', '{}', 'settings');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.deepEqual(s.changedWatched, ['CLAUDE.md', '.claude/settings.json']);
  const msg = formatCodeCheckoutSyncMessage(s, cloneDir);
  assert.match(msg, /CLAUDE\.md\. Re-read them now/);
  assert.match(msg, /new hook wiring only takes effect in a new session/);
}));

// ── BRO-5784: a fast-forward killed mid-checkout leaves a half-written tree ────────────────────────────
// `git merge --ff-only` writes files BEFORE it moves HEAD/index; a kill leaves tracked files modified (holding
// origin/main's bytes) and origin/main's new files untracked, and every later sync refused on "uncommitted changes".
function halfWrittenScenario({ seedDir, cloneDir }) {
  commitIn(seedDir, '[ab].txt', 'bracket', 'baseline');
  commitIn(seedDir, 'f', 'was a file', 'baseline f');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  commitIn(seedDir, 'a.txt', 'upstream', 'upstream a');
  commitIn(seedDir, '[ab].txt', 'bracket2', 'upstream bracket');
  commitIn(seedDir, 'sub/new.txt', 'new', 'upstream new');
  git(seedDir, ['rm', '-q', 'f']);
  commitIn(seedDir, 'f/y', 'now a dir', 'upstream f->dir');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['fetch', '-q', 'origin', 'main']);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  return { head, tear: (files) => { // the bytes a killed merge had already written
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(cloneDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(cloneDir, rel), body);
    }
  } };
}
const tearAll = { 'a.txt': 'upstream', 'sub/new.txt': 'new' };

test('trySyncCodeCheckout: a half-written tree from an interrupted fast-forward is completed, not refused (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  tear(tearAll);
  fs.rmSync(path.join(cloneDir, 'f'));
  tear({ 'f/y': 'now a dir' });
  assert.ok(git(cloneDir, ['status', '--porcelain']).length > 0, 'precondition: tree is torn');
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
  assert.equal(git(cloneDir, ['status', '--porcelain']), '');
  assert.equal(fs.readFileSync(path.join(cloneDir, 'a.txt'), 'utf8'), 'upstream');
  assert.equal(fs.readFileSync(path.join(cloneDir, '[ab].txt'), 'utf8'), 'bracket2');
}));

test('trySyncCodeCheckout: bytes a killed fast-forward wrote for an OLDER origin/main tip are debris too (BRO-6104)', () => withTrio((trio) => {
  const { seedDir, cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  tear({ 'a.txt': 'upstream' }); // the first (killed) merge wrote the tip of its day ...
  commitIn(seedDir, 'a.txt', 'upstream again', 'a edited once more'); // ... and origin/main has moved on since
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['fetch', '-q', 'origin', 'main']);
  assert.ok(git(cloneDir, ['status', '--porcelain']).length > 0, 'precondition: tree is torn');
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(cloneDir, ['status', '--porcelain']), '');
  assert.equal(fs.readFileSync(path.join(cloneDir, 'a.txt'), 'utf8'), 'upstream again');
}));

test('trySyncCodeCheckout: a session\'s own deletion of a file that exists at the tip still refuses (BRO-6104)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { head } = halfWrittenScenario(trio);
  fs.rmSync(path.join(cloneDir, '[ab].txt'));
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  assert.equal(fs.existsSync(path.join(cloneDir, '[ab].txt')), false, 'the deletion is kept');
}));

test('trySyncCodeCheckout: a file matching no origin/main blob, old or new, still refuses (BRO-6104)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { head, tear } = halfWrittenScenario(trio);
  tear({ 'a.txt': 'my own edit' });
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'a.txt'), 'utf8'), 'my own edit');
}));

test('trySyncCodeCheckout: a torn tree plus a genuine edit still refuses, keeps the edit, and a bracket path is not a glob (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { head, tear } = halfWrittenScenario(trio);
  tear({ '[ab].txt': 'bracket2', 'sub/new.txt': 'new', 'a.txt': 'my own edit' }); // a.txt matches [ab] as a glob
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /uncommitted changes/);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'a.txt'), 'utf8'), 'my own edit');
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  // A refused sync changes nothing: the torn-but-matching files are left exactly as they were.
  assert.equal(fs.readFileSync(path.join(cloneDir, '[ab].txt'), 'utf8'), 'bracket2');
  assert.equal(fs.readFileSync(path.join(cloneDir, 'sub/new.txt'), 'utf8'), 'new');
}));

test('trySyncCodeCheckout: a merge killed after it wrote the index (new file staged as an add) is healed (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  tear(tearAll);
  git(cloneDir, ['add', 'sub/new.txt']); // index written, HEAD not moved
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(cloneDir, ['status', '--porcelain']), '');
}));

test('reconcileInterruptedFastForward: bytes are compared raw, so a CRLF copy of origin/main\'s file is not debris (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  git(cloneDir, ['config', 'core.autocrlf', 'true']);
  tear({ 'sub/new.txt': 'new\r\n' });
  const r = reconcileInterruptedFastForward({ repoDir: cloneDir });
  assert.equal(r.removed, 0);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'sub/new.txt'), 'utf8'), 'new\r\n');
}));

test('reconcileInterruptedFastForward: reports a git failure instead of claiming success (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  halfWrittenScenario(trio);
  const r = reconcileInterruptedFastForward({ repoDir: cloneDir, execFn: () => { throw new Error('boom'); } });
  assert.equal(r.error, 'boom');
}));

test('trySyncCodeCheckout: an untracked file that differs from origin/main is never removed (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  tear({ 'sub/new.txt': 'mine, not upstream' });
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.equal(fs.readFileSync(path.join(cloneDir, 'sub/new.txt'), 'utf8'), 'mine, not upstream');
}));

test('trySyncCodeCheckout: a fast-forward killed mid-checkout is rolled back clean, flagged timedOut, and the next run converges (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { head, tear } = halfWrittenScenario(trio);
  const killedMerge = (cmd, args, opts) => {
    if (args.includes('merge')) {
      tear(tearAll);
      const e = new Error('spawnSync git ETIMEDOUT');
      e.code = 'ETIMEDOUT'; e.killed = true;
      throw e;
    }
    return execFileSync(cmd, args, opts);
  };
  const r = runCodeCheckoutStalenessCheck({ repoDir: cloneDir });
  const s1 = trySyncCodeCheckout({ repoDir: cloneDir, behind: r.behind, ahead: r.ahead, execFn: killedMerge, startBackground: () => 4242 });
  assert.equal(s1.synced, false);
  assert.equal(s1.timedOut, true);
  assert.equal(s1.bgPid, 4242);
  assert.match(s1.reason, /background catch-up started, pid 4242/);
  assert.equal(git(cloneDir, ['status', '--porcelain']), '', 'tree left clean, not half-written');
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  const s2 = staleThenSync(cloneDir);
  assert.equal(s2.synced, true, s2.reason);
}));

test('backgroundCatchUp: completes a fast-forward over a half-written tree (BRO-5784)', () => withTrio((trio) => {
  const { cloneDir } = trio;
  const { tear } = halfWrittenScenario(trio);
  tear(tearAll);
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const r = backgroundCatchUp({ repoDir: cloneDir, sleepFn: () => {}, attempts: 1, pauseMs: 0 });
  assert.equal(r.synced, true, r.reason);
  assert.equal(git(cloneDir, ['status', '--porcelain']), '');
}));

test('trySyncCodeCheckout: works from a shallow clone (cloud clones are shallow)', () => withTrio(({ root, originDir, seedDir }) => {
  pushMoreCommits(seedDir, 4);
  const shallowDir = path.join(root, 'shallow');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${originDir}`, shallowDir]);
  assert.equal(git(shallowDir, ['rev-parse', '--is-shallow-repository']), 'true');
  commitIn(seedDir, 'late-0.txt', '0', 'late 0');
  commitIn(seedDir, 'late-1.txt', '1', 'late 1');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  const s = staleThenSync(shallowDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(shallowDir, ['rev-parse', 'HEAD']), git(shallowDir, ['rev-parse', 'origin/main']));
}));

test('registeredHookScripts: pulls every .claude/hooks/*.sh out of settings.json text', () => {
  const real = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8');
  const hooks = registeredHookScripts(real);
  assert.ok(hooks.includes('.claude/hooks/verify-edits.sh'));
  assert.ok(hooks.includes('.claude/hooks/session-start.sh'));
  for (const h of hooks) assert.ok(fs.existsSync(path.join(REPO_ROOT, h)), `${h} registered but missing`);
});

test('session-start.sh: end-to-end in a cloud-like env, a resumed stale checkout is fast-forwarded', () => withTrio(({ seedDir, cloneDir }) => {
  // The real hook + real lib, committed into the scratch repo so the hook's
  // `-f $CODE_DIR/scripts/lib/...` gate finds it at CLAUDE_PROJECT_DIR.
  commitIn(seedDir, 'scripts/lib/code-checkout-staleness.js',
    fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'code-checkout-staleness.js'), 'utf8'), 'lib');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  pushMoreCommits(seedDir, 2);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-4229-home-'));
  try {
    const out = execFileSyncStdinFile('bash', [path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh')], {
      cwd: cloneDir, input: '{"source":"resume"}', encoding: 'utf8', timeout: 120000,
      env: { ...process.env, HOME: fakeHome, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: cloneDir, CODE_SYNC_DISABLED: '' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    assert.match(out, /CODE CHECKOUT SYNCED: fast-forwarded .* by 2 commit\(s\)/);
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}));

test('session-start.sh: without CLAUDE_CODE_REMOTE (Mac-like) it only warns and never moves HEAD', () => withTrio(({ seedDir, cloneDir }) => {
  commitIn(seedDir, 'scripts/lib/code-checkout-staleness.js',
    fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'code-checkout-staleness.js'), 'utf8'), 'lib');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  pushMoreCommits(seedDir, 2);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-4229-home-'));
  try {
    const env = { ...process.env, HOME: fakeHome };
    delete env.CLAUDE_CODE_REMOTE;
    delete env.CLAUDE_PROJECT_DIR;
    const out = execFileSyncStdinFile('bash', [path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh')], {
      cwd: cloneDir, input: '{"source":"resume"}', encoding: 'utf8', timeout: 120000, env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    assert.match(out, /STALE CODE CHECKOUT/);
    assert.doesNotMatch(out, /SYNCED/);
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}));

// BRO-4234's printed owner banner was replaced by the installed global
// instructions (BRO-4237): see scripts/tests/global-instructions.test.mjs.

// ── BRO-5359: a slow fetch used to fail silently, leaving cloud hooks a day old ─────────────────────

test('fetch timeout: cloud gets the long budget, the default stays 5s, and a failed fetch is reported (not swallowed)', () => {
  const { CLOUD_FETCH_TIMEOUT_MS, FETCH_TIMEOUT_MS, fetchOriginMain, formatFetchFailedMessage } = require('../lib/code-checkout-staleness.js');
  assert.equal(FETCH_TIMEOUT_MS, 5000);
  assert.ok(CLOUD_FETCH_TIMEOUT_MS >= 30000, 'a cold cloud fetch of this repo needs far more than 5s');
  const seen = [];
  const slow = (cmd, args, opts) => { if (!args.includes('fetch')) return ''; seen.push(opts.timeout); if (opts.timeout < 30000) { const e = new Error('ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; } return ''; };
  assert.equal(fetchOriginMain('/x', slow), false, 'the default 5s budget fails against a slow remote');
  assert.equal(fetchOriginMain('/x', slow, CLOUD_FETCH_TIMEOUT_MS), true, 'the cloud budget succeeds');
  assert.deepEqual(seen, [5000, CLOUD_FETCH_TIMEOUT_MS]);

  const r = runCodeCheckoutStalenessCheck({ repoDir: '/x', execFn: (cmd, args) => { if (args.includes('fetch')) throw new Error('timeout'); return args.includes('rev-list') ? '0' : ''; } });
  assert.equal(r.fetched, false, 'the check says the fetch failed');
  const msg = formatFetchFailedMessage('/home/user/broadwayscore', 'Tue Oct 13 13:18:36 2026');
  assert.match(msg, /HOOKS MAY BE STALE/);
  assert.match(msg, /timed out after \d+s, or a network\/auth error/);
  assert.match(msg, /Tue Oct 13 13:18:36 2026/);
  assert.match(msg, /merge --ff-only origin\/main/);
});

test('session-start.sh passes the cloud budget and prints the stale-hooks warning when the fetch fails', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh'), 'utf8');
  assert.match(src, /fetchTimeoutMs: cloud \? lib\.CLOUD_FETCH_TIMEOUT_MS : undefined/);
  assert.match(src, /r\.fetched === false/);
  assert.match(src, /formatFetchFailedMessage/);
});

// ── BRO-5359: background catch-up for a checkout too far behind to fetch within the startup budget ─────

function makeStaleClone() {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-sync-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const sh = (cwd, c) => { const r = spawnSync('bash', ['-c', c], { cwd, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${c}\n${r.stderr}`); return r.stdout.trim(); };
  const noMaint = 'git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false';
  const publish = ['git', 'push', '-q', 'origin', 'main'].join(' ');
  sh(dir, `git init -q --bare -b main origin.git && (cd origin.git && ${noMaint} && git config receive.autogc false) && git clone -q origin.git seed 2>/dev/null; cd seed && ${noMaint} && git checkout -q -B main && mkdir -p data scripts && echo one > data/core.json && echo code1 > scripts/a.js && git add -A && git commit -q -m one && ${publish} && cd .. && git clone -q origin.git stale && cd stale && ${noMaint}`);
  sh(path.join(dir, 'seed'), `echo code2 > scripts/a.js && echo two > data/core.json && git commit -qam two && echo code3 > scripts/a.js && git commit -qam three && ${publish}`);
  return { dir, env, stale: path.join(dir, 'stale'), sh, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) };
}

test('backgroundCatchUp: a modified tracked data/ file is preserved byte for byte across the fast-forward', () => {
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    const mine = 'my local cloud copy, not what the repo has\n';
    fs.writeFileSync(path.join(t.stale, 'data', 'core.json'), mine); // the edit that blocks a plain `merge --ff-only`
    const head = t.sh(t.stale, 'git rev-parse HEAD');
    const privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-tmp-')); // a private TMPDIR: parallel tests cannot touch the backup scan
    const oldTmp = process.env.TMPDIR;
    process.env.TMPDIR = privateTmp;
    let r;
    try { r = backgroundCatchUp({ repoDir: t.stale, expectHead: head, attempts: 1 }); } finally { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; }
    assert.equal(r.synced, true, JSON.stringify(r));
    assert.equal(r.preserved, 1);
    assert.deepEqual(r.upstreamChangedKept, ['data/core.json'], 'upstream also changed this file: reported, not silent');
    assert.deepEqual(fs.readdirSync(privateTmp), [], 'the temporary backup was cleaned up');
    assert.equal(fs.readFileSync(path.join(t.stale, 'scripts', 'a.js'), 'utf8').trim(), 'code3', 'the code is current');
    assert.equal(fs.readFileSync(path.join(t.stale, 'data', 'core.json'), 'utf8'), mine, 'the data file has exactly the bytes it had');
  } finally { t.cleanup(); }
});

test('backgroundCatchUp: an incoming commit that deletes the dirty file and its directory still gets the session bytes back', () => {
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    t.sh(path.join(t.dir, 'seed'), ['git rm -q -r data', 'git commit -q -m drop-data', ['git', 'push', '-q', 'origin', 'main'].join(' ')].join(' && '));
    const mine = 'bytes that must not be lost\n';
    fs.writeFileSync(path.join(t.stale, 'data', 'core.json'), mine);
    const head = t.sh(t.stale, 'git rev-parse HEAD');
    const logs = [];
    const r = backgroundCatchUp({ repoDir: t.stale, expectHead: head, attempts: 1, log: (m) => logs.push(m) });
    assert.equal(r.synced, true, JSON.stringify(r));
    assert.equal(r.preserved, 1);
    assert.equal(fs.readFileSync(path.join(t.stale, 'data', 'core.json'), 'utf8'), mine, 'directory recreated, bytes intact');
    assert.match(logs[0], /saved to .*code-sync-backup-.* before the fast-forward/, 'the backup location is logged before the checkout');
  } finally { t.cleanup(); }
});

test('backgroundCatchUp: when the bytes cannot be written back, the backup is KEPT and its path reported', () => {
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    // the incoming commit turns data/core.json into a directory: the session file cannot be put back there
    t.sh(path.join(t.dir, 'seed'), ['git rm -q data/core.json', 'mkdir -p data/core.json', 'echo x > data/core.json/inner.txt', 'git add -A', 'git commit -q -m dir', ['git', 'push', '-q', 'origin', 'main'].join(' ')].join(' && '));
    const mine = 'precious\n';
    fs.writeFileSync(path.join(t.stale, 'data', 'core.json'), mine);
    const head = t.sh(t.stale, 'git rev-parse HEAD');
    const r = backgroundCatchUp({ repoDir: t.stale, expectHead: head, attempts: 1 });
    try {
      assert.deepEqual(r.restoreFailed, ['data/core.json']);
      assert.ok(r.backupDir && fs.readFileSync(path.join(r.backupDir, 'data', 'core.json'), 'utf8') === mine, 'the backup still holds the session bytes');
      assert.equal(r.preserved, 0, 'only successful restores are counted');
    } finally { if (r.backupDir) fs.rmSync(r.backupDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
  } finally { t.cleanup(); }
});

test('backgroundCatchUp: never touches real work (tracked edit outside data/, local commits, moved HEAD, kill switch)', () => {
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    const head = t.sh(t.stale, 'git rev-parse HEAD');
    // 1. a tracked edit outside data/ is real work: refused, and the edit is untouched
    fs.writeFileSync(path.join(t.stale, 'scripts', 'a.js'), 'my edit\n');
    let r = backgroundCatchUp({ repoDir: t.stale, expectHead: head, attempts: 1 });
    assert.equal(r.synced, false);
    assert.match(r.reason, /uncommitted changes outside data\//);
    assert.equal(fs.readFileSync(path.join(t.stale, 'scripts', 'a.js'), 'utf8'), 'my edit\n');
    t.sh(t.stale, 'git checkout -q -- scripts');
    // 2. the kill switch wins before anything (even the fetch) happens
    const calls = [];
    r = backgroundCatchUp({ repoDir: t.stale, execFn: (...a) => { calls.push(a); return ''; }, env: { CODE_SYNC_DISABLED: '1' } });
    assert.equal(r.synced, false);
    assert.match(r.reason, /CODE_SYNC_DISABLED/);
    assert.equal(calls.length, 0, 'no git command ran');
    // 3. HEAD moved since startup
    fs.writeFileSync(path.join(t.stale, 'scripts', 'b.js'), 'x\n');
    t.sh(t.stale, 'git add -A && git commit -q -m mine');
    r = backgroundCatchUp({ repoDir: t.stale, expectHead: head, attempts: 1 });
    assert.match(r.reason, /HEAD moved since startup/);
    // 4. even without a pinned HEAD, a local commit is "ahead" and is refused
    r = backgroundCatchUp({ repoDir: t.stale, attempts: 1 });
    assert.equal(r.synced, false);
    assert.match(r.reason, /local commit\(s\) not on origin\/main/);
  } finally { t.cleanup(); }
});

test('backgroundCatchUp: gives up quietly when the remote never answers, and does nothing when already current', () => {
  const { backgroundCatchUp } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    const sleeps = [];
    t.sh(t.dir, 'mv origin.git origin.gone');
    let r = backgroundCatchUp({ repoDir: t.stale, attempts: 3, sleepFn: (ms) => sleeps.push(ms), pauseMs: 7 });
    assert.equal(r.synced, false);
    assert.match(r.reason, /could not be fetched after 3 attempt/);
    assert.deepEqual(sleeps, [7, 7], 'pauses between attempts, not after the last');
    t.sh(t.dir, 'mv origin.gone origin.git');
    r = backgroundCatchUp({ repoDir: t.stale, attempts: 1 });
    assert.equal(r.synced, true);
    r = backgroundCatchUp({ repoDir: t.stale, attempts: 1 });
    assert.equal(r.reason, 'already current');
  } finally { t.cleanup(); }
});

test('--bg-sync process: really runs detached-style, logs the outcome, and only one job runs at a time', () => {
  const { spawnSync } = require('child_process');
  const lib = path.join(REPO_ROOT, 'scripts', 'lib', 'code-checkout-staleness.js');
  const t = makeStaleClone();
  const log = path.join(t.dir, 'bg.log');
  const lock = path.join(t.dir, 'bg.lock');
  const run = () => spawnSync(process.execPath, [lib, '--bg-sync', t.stale, t.sh(t.stale, 'git rev-parse HEAD')], { encoding: 'utf8', env: { ...t.env, CODE_CHECKOUT_BG_LOG: log, CODE_CHECKOUT_BG_LOCK: lock } });
  try {
    // a fresh lock held by another job: exit without touching anything
    fs.mkdirSync(lock);
    assert.equal(run().status, 0);
    assert.match(fs.readFileSync(log, 'utf8'), /another catch-up is already running/);
    assert.equal(fs.readFileSync(path.join(t.stale, 'scripts', 'a.js'), 'utf8').trim(), 'code1', 'not synced while locked');
    // a stale lock (30+ minutes old) is taken over. Real (unshifted) clock: the
    // spawned --bg-sync child reads real time, so the lock mtime must too.
    const old = new Date(realNowMs() - 40 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    assert.equal(run().status, 0);
    assert.match(fs.readFileSync(log, 'utf8'), /synced \w+ -> \w+ \(2 commits\)/);
    assert.equal(fs.readFileSync(path.join(t.stale, 'scripts', 'a.js'), 'utf8').trim(), 'code3');
    assert.equal(fs.existsSync(lock), false, 'the lock is released');
  } finally { t.cleanup(); }
});

test('BRO-10034 backgroundCatchUp: an old shallow clone catches up without downloading old file versions', () => {
  const { backgroundCatchUp, trySyncCodeCheckout } = require('../lib/code-checkout-staleness.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10034-shallow-'));
  const git = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' }).trim();
  const origin = path.join(dir, 'origin'); const old = path.join(dir, 'old');
  try {
    fs.mkdirSync(origin); git(origin, 'init', '-q', '-b', 'main'); git(origin, 'config', 'uploadpack.allowFilter', 'true'); git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const commit = (v) => { fs.writeFileSync(path.join(origin, 'a.js'), `${v}\n`); git(origin, 'add', '-A'); git(origin, 'commit', '-qm', v); return git(origin, 'rev-parse', 'HEAD:a.js'); };
    commit('one'); commit('two');
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${origin}`, old]); git(old, 'checkout', '-q', '--detach');
    const between = commit('three'); commit('four');
    const r = backgroundCatchUp({ repoDir: old, attempts: 1 });
    assert.equal(r.synced, true, r.reason);
    assert.equal(fs.readFileSync(path.join(old, 'a.js'), 'utf8'), 'four\n');
    const missing = git(old, 'rev-list', '--objects', '--missing=print', 'HEAD').split('\n').filter((l) => l.startsWith('?'));
    assert.ok(missing.includes(`?${between}`), 'the in-between file version was not downloaded');
    // main fetched with --depth: the old checkout and main no longer share a commit
    const split = path.join(dir, 'split');
    execFileSync('git', ['clone', '-q', '--depth=1', `file://${origin}`, split]); git(split, 'checkout', '-q', '--detach');
    for (const v of ['five', 'six', 'seven']) commit(v);
    git(split, 'fetch', '-q', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/origin/main');
    assert.throws(() => git(split, 'merge-base', 'HEAD', 'origin/main'));
    let started = 0;
    const fg = trySyncCodeCheckout({ repoDir: split, behind: 1, ahead: 1, startBackground: () => { started += 1; return 7; } });
    assert.equal(fg.synced, false); assert.equal(started, 1, 'session start hands a split clone to the background job');
    const j = backgroundCatchUp({ repoDir: split, attempts: 1 });
    assert.equal(j.synced, true, j.reason);
    assert.equal(fs.readFileSync(path.join(split, 'a.js'), 'utf8'), 'seven\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('runBackgroundSyncMain: the lock is per checkout, so a second repo is not skipped by the first repo\'s job', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'code-checkout-staleness.js'), 'utf8');
  assert.match(src, /code-checkout-bg-sync-\$\{key\}\.lock/);
  assert.match(src, /utimesSync\(lockPath/, 'a working job refreshes its lock so it is not taken over as stale');
});

test('startBackgroundSync starts a detached node process for --bg-sync and reports its pid; the failure message mentions it', () => {
  const { startBackgroundSync, formatFetchFailedMessage } = require('../lib/code-checkout-staleness.js');
  const calls = [];
  const pid = startBackgroundSync('/home/user/x', { expectHead: 'abc123', spawnFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 4242, unref() {} }; } });
  assert.equal(pid, 4242);
  assert.equal(calls[0].cmd, process.execPath);
  assert.deepEqual(calls[0].args.slice(1), ['--bg-sync', '/home/user/x', 'abc123']);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(startBackgroundSync('/x', { spawnFn: () => { throw new Error('no'); } }), null, 'a spawn failure is swallowed');
  const withJob = formatFetchFailedMessage('/x', 'Tue', 4242);
  assert.match(withJob, /background catch-up is already running \(pid 4242\)/);
  assert.match(withJob, /do NOT run the merge by hand/);
  assert.doesNotMatch(formatFetchFailedMessage('/x', 'Tue'), /background catch-up/);
});

test('startBackgroundSync pins the checkout HEAD itself when the caller gives none', () => {
  const { startBackgroundSync } = require('../lib/code-checkout-staleness.js');
  const t = makeStaleClone();
  try {
    const head = t.sh(t.stale, 'git rev-parse HEAD');
    const seen = [];
    startBackgroundSync(t.stale, { spawnFn: (cmd, args) => { seen.push(args); return { pid: 1, unref() {} }; } });
    assert.deepEqual(seen[0].slice(1), ['--bg-sync', t.stale, head]);
  } finally { t.cleanup(); }
});

test('session-start.sh starts the background catch-up when the startup fetch fails', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh'), 'utf8');
  // BRO-7789: startup/resume start it; compact swaps in a no-op (behavior covered by the BRO-7789 e2e test below).
  assert.match(src, /bg = ev === "compact" \? \(\) => null : lib\.startBackgroundSync;/);
  assert.match(src, /formatFetchFailedMessage\(repoDir, d, bg\(repoDir\)\)/);
});

// ── BRO-7789: sync on compact, detached checkouts, registration snapshot ─────
// A 10-compaction cloud session kept running hooks from before a gate fix landed: the sync ran on startup/resume
// only, and the main checkout was detached, which trySyncCodeCheckout refused outright.
const { recordHookRegistration } = require('../lib/code-checkout-staleness.js');

function runHook(cloneDir, source, extraEnv = {}) {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-7789-home-'));
  try {
    return execFileSyncStdinFile('bash', [path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh')], {
      cwd: cloneDir, input: JSON.stringify({ source }), encoding: 'utf8', timeout: 120000,
      env: { ...process.env, HOME: fakeHome, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: cloneDir, CODE_SYNC_DISABLED: '', ...extraEnv },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
function seedLib(seedDir, cloneDir) {
  commitIn(seedDir, 'scripts/lib/code-checkout-staleness.js',
    fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'code-checkout-staleness.js'), 'utf8'), 'lib');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
}

test('BRO-7789 session-start.sh: a compact event fast-forwards a stale checkout on main', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  pushMoreCommits(seedDir, 2);
  const out = runHook(cloneDir, 'compact');
  assert.match(out, /CODE CHECKOUT SYNCED: fast-forwarded .* by 2 commit\(s\)/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
}));

test('BRO-7789 session-start.sh: compact fast-forwards a claude/* branch with no local commits (the incident shape)', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  git(cloneDir, ['checkout', '-q', '-b', 'claude/self-improving-x']);
  pushMoreCommits(seedDir, 3);
  const out = runHook(cloneDir, 'compact');
  assert.match(out, /CODE CHECKOUT SYNCED/);
  assert.equal(git(cloneDir, ['symbolic-ref', '--short', 'HEAD']), 'claude/self-improving-x');
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
}));

test('BRO-7789 session-start.sh: compact fast-forwards a detached checkout with nothing local, and stays detached', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD']);
  pushMoreCommits(seedDir, 2);
  const out = runHook(cloneDir, 'compact');
  assert.match(out, /CODE CHECKOUT SYNCED/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
  assert.throws(() => git(cloneDir, ['symbolic-ref', '-q', 'HEAD']), 'HEAD stays detached');
}));

test('BRO-7789 session-start.sh: clear is still not a sync event', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  pushMoreCommits(seedDir, 1);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const out = runHook(cloneDir, 'clear');
  assert.doesNotMatch(out, /SYNCED|STALE CODE/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('BRO-7789 session-start.sh: a failed fetch on compact warns but never starts the background catch-up', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  git(cloneDir, ['remote', 'set-url', 'origin', path.join(os.tmpdir(), 'bro-7789-no-such-origin.git')]);
  const out = runHook(cloneDir, 'compact');
  assert.match(out, /HOOKS MAY BE STALE/);
  assert.doesNotMatch(out, /background catch-up is already running/);
}));

test('BRO-7789 trySyncCodeCheckout: a detached HEAD with local commits is left alone', () => withTrio(({ seedDir, cloneDir }) => {
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD']);
  commitIn(cloneDir, 'local.txt', 'mine', 'local work');
  pushMoreCommits(seedDir, 1);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /detached HEAD with commits not on origin\/main/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('BRO-7789 trySyncCodeCheckout: a bisect in progress (detached, nothing local) is refused', () => withTrio(({ seedDir, cloneDir }) => {
  pushMoreCommits(seedDir, 1);
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD']);
  fs.writeFileSync(path.join(cloneDir, '.git', 'BISECT_START'), 'main\n');
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /BISECT_START in progress/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('BRO-7789 trySyncCodeCheckout: a script registered at startup stays protected after an earlier sync unregistered it', () => withTrio(({ seedDir, cloneDir }) => {
  const reg = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash "$R/.claude/hooks/gone.sh"' }] }] } });
  commitIn(seedDir, '.claude/settings.json', reg, 'register gone.sh');
  commitIn(seedDir, '.claude/hooks/gone.sh', 'exit 0\n', 'add gone.sh');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  assert.ok(recordHookRegistration(cloneDir, 'startup'), 'startup records the loaded settings.json');
  assert.equal(recordHookRegistration(cloneDir, 'compact'), null, 'compact never overwrites the snapshot');
  // Compact #1 brings in a settings.json that no longer registers gone.sh (the script still exists).
  commitIn(seedDir, '.claude/settings.json', '{}', 'unregister gone.sh');
  git(seedDir, ['push', '-q', 'origin', 'main']);
  assert.equal(staleThenSync(cloneDir).synced, true);
  // Compact #2 would delete the script the live process still runs.
  git(seedDir, ['rm', '-q', '.claude/hooks/gone.sh']);
  git(seedDir, ['commit', '-q', '-m', 'retire gone.sh']);
  git(seedDir, ['push', '-q', 'origin', 'main']);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /removes registered hook script\(s\): \.claude\/hooks\/gone\.sh/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  // A restart (resume) reloads registration from HEAD, which no longer lists it: now the sync may proceed.
  recordHookRegistration(cloneDir, 'resume');
  assert.equal(staleThenSync(cloneDir).synced, true);
}));

test('BRO-7789 trySyncCodeCheckout: a detached HEAD moved by hand since startup is left alone', () => withTrio(({ seedDir, cloneDir }) => {
  commitIn(seedDir, 'bro-7789-1.txt', '1', 'more 1'); git(seedDir, ['push', '-q', 'origin', 'main']);
  git(cloneDir, ['pull', '-q', '--ff-only', 'origin', 'main']);
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD']);
  recordHookRegistration(cloneDir, 'startup');
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD~1']); // inspecting old code mid-session
  commitIn(seedDir, 'bro-7789-2.txt', '2', 'more 2'); git(seedDir, ['push', '-q', 'origin', 'main']);
  const head = git(cloneDir, ['rev-parse', 'HEAD']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, false);
  assert.match(s.reason, /detached HEAD moved since the session started/);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
}));

test('BRO-7789 trySyncCodeCheckout: a detached checkout keeps syncing across compactions (the recorded HEAD follows each sync)', () => withTrio(({ seedDir, cloneDir }) => {
  git(cloneDir, ['checkout', '-q', '--detach', 'HEAD']);
  recordHookRegistration(cloneDir, 'startup');
  commitIn(seedDir, 'bro-7789-3.txt', '3', 'more 3'); git(seedDir, ['push', '-q', 'origin', 'main']);
  assert.equal(staleThenSync(cloneDir).synced, true);
  commitIn(seedDir, 'bro-7789-4.txt', '4', 'more 4'); git(seedDir, ['push', '-q', 'origin', 'main']);
  const s = staleThenSync(cloneDir);
  assert.equal(s.synced, true, s.reason);
  assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), git(cloneDir, ['rev-parse', 'origin/main']));
}));

test('BRO-7789 session-start.sh: compact stays out of the way of a background catch-up that holds its lock', () => withTrio(({ seedDir, cloneDir }) => {
  seedLib(seedDir, cloneDir);
  pushMoreCommits(seedDir, 1);
  const lock = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-7789-bglock-'));
  try {
    const head = git(cloneDir, ['rev-parse', 'HEAD']);
    const out = runHook(cloneDir, 'compact', { CODE_CHECKOUT_BG_LOCK: lock });
    assert.match(out, /auto-sync skipped: a background catch-up is still running/);
    assert.equal(git(cloneDir, ['rev-parse', 'HEAD']), head);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}));

test('BRO-7789 session-start.sh: the sync timeout path also gets the compact no-op background starter', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, '.claude', 'hooks', 'session-start.sh'), 'utf8');
  assert.match(src, /lib\.trySyncCodeCheckout\(\{ repoDir, behind: r\.behind, ahead: r\.ahead, startBackground: bg \}\)/);
});

test('linked checkout warns about an abandoned conflict only in its own index', () => withTrio(({ root, cloneDir }) => {
  const linked = path.join(root, 'linked checkout');
  git(cloneDir, ['worktree', 'add', '-q', '--detach', linked, 'HEAD']);
  const admin = git(linked, ['rev-parse', '--absolute-git-dir']);
  const main = git(cloneDir, ['rev-parse', '--absolute-git-dir']);
  assert.notEqual(admin, main);
  const warn = cwd => runHook(cwd, 'resume', { CODE_SYNC_DISABLED: '1' }).includes('STALLED MERGE STATE');
  assert.equal(warn(linked), false);
  const id = git(linked, ['rev-parse', 'HEAD:a.txt']);
  const stageConflict = cwd => execFileSyncStdinFile('git', ['update-index', '--index-info'], {
    cwd,
    input: '0 ' + '0'.repeat(id.length) + '\ta.txt\n' +
      [1, 2, 3].map(stage => '100644 ' + id + ' ' + stage + '\ta.txt\n').join(''),
  });
  stageConflict(linked);
  const conflicts = git(linked, ['ls-files', '-u']);
  assert.equal(conflicts.split('\n').length, 3);
  // An operation in the shared checkout must not hide a stale conflict here.
  const head = git(linked, ['rev-parse', 'HEAD']) + '\n';
  fs.writeFileSync(path.join(main, 'MERGE_HEAD'), head);
  assert.equal(warn(linked), true);
  assert.equal(warn(cloneDir), false);
  // If this one Git query is unavailable, do not read another checkout's state.
  const shim = path.join(root, 'bin');
  fs.mkdirSync(shim);
  fs.writeFileSync(path.join(shim, 'git'), [
    '#!/bin/sh',
    'case "$*" in *--absolute-git-dir*) exit 1;; esac',
    'case "$ALL_FAIL:$*" in 1:*--git-dir*) exit 1;; esac',
    'PATH="$REAL_PATH" exec git "$@"',
  ].join('\n'), { mode: 0o700 });
  const env = { CODE_SYNC_DISABLED: '1', REAL_PATH: process.env.PATH, PATH: shim + ':' + process.env.PATH };
  assert.match(runHook(linked, 'resume', env), /STALLED MERGE STATE/);

  for (const name of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const marker = path.join(admin, name);
    if (name.startsWith('rebase-')) fs.mkdirSync(marker);
    else fs.writeFileSync(marker, head);
    assert.equal(warn(linked), false, name);
    if (name.startsWith('rebase-')) fs.rmdirSync(marker);
    else fs.unlinkSync(marker);
  }
  assert.equal(warn(linked), true);
  assert.equal(git(linked, ['ls-files', '-u']), conflicts);
  assert.equal(fs.readFileSync(path.join(linked, 'a.txt'), 'utf8'), '1');
  assert.equal(fs.readFileSync(path.join(main, 'MERGE_HEAD'), 'utf8'), head);
  fs.unlinkSync(path.join(main, 'MERGE_HEAD'));
  stageConflict(cloneDir);
  const unavailable = { ...env, ALL_FAIL: '1' };
  assert.match(runHook(cloneDir, 'resume', unavailable), /STALLED MERGE STATE/);
  assert.doesNotMatch(runHook(linked, 'resume', unavailable), /STALLED MERGE STATE/);
  assert.equal(git(linked, ['ls-files', '-u']), conflicts);
}));
