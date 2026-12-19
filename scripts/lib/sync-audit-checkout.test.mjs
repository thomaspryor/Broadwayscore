// scripts/lib/sync-audit-checkout.test.mjs — BRO-2314.
//
// The gate at scripts/lib/sync-audit-checkout.sh refused every run for six
// days (2026-08-20 → 2026-08-26) and parked com.broadwayscore.predispatch-
// queue-audit, because ff-only was permanently blocked by dirty append-only
// data/audit/*.jsonl ledgers that CI also moves on origin/main.
//
// Two things are under test:
//   * the pure decision layer, require()d from scripts/lib/sync-audit-decision.js
//     rather than restated here (CLAUDE.md rule 15) — production changes break
//     these tests, which is the point;
//   * the REAL shell script, driven against throwaway bare-origin + clone
//     pairs, so "the sync completes and no refusal snapshot is written" is
//     proven end to end rather than inferred.
//
// The pre-existing scripts/lib/sync-audit-checkout.test.sh keeps its own
// coverage of the clean / regenerable-reset / diverged / untracked shapes and
// needs no assertion inverted: its dirty-jsonl case uses
// data/audit/score-history.jsonl, which is NOT declared merge=union, so
// refusing it is still correct behaviour.
//
// Run: node --test scripts/lib/sync-audit-checkout.test.mjs

import { realNowMs } from '../../tests/helpers/clock-shift.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = process.env.SYNC_AUDIT_LIB || path.join(HERE, 'sync-audit-checkout.sh');
const {
  ffBlockingPaths, classifyBlock, unionLedgerLines, stripTornTrailingLine, unionIsSafe,
} = require(path.join(HERE, 'sync-audit-decision.js'));

// Deliberately FIXTURE names, not the real data/audit/stage-latency.jsonl and
// score-history.jsonl. These paths are only ever written inside a mkdtemp
// throwaway clone, but scripts/test-data-write-guard.js (rightly) refuses to
// distinguish that from a write to the real tracked file — a test naming a
// real tracked data path is the exact hazard tasks #1649/#1662 exist for. The
// realism these tests need comes from the .jsonl extension plus the
// merge=union attribute, never from the filename, so fixture names cost
// nothing. Do not "restore" the real names.
const LEDGER = 'data/audit/fixture-union-ledger.jsonl';       // merge=union
const PLAIN_LEDGER = 'data/audit/fixture-plain-ledger.jsonl'; // NO union attribute
const GITATTRS = `${LEDGER} merge=union\n`;

// ── pure decision layer ──────────────────────────────────────────────────────

test('ffBlockingPaths keeps only dirty paths origin/main actually moves', () => {
  // The live bug: two unrelated untracked job outputs made the classifier
  // report "dirty-outside-audit" while the real blockers were the ledgers.
  const blocking = ffBlockingPaths({
    dirtyPaths: [
      'data/audit/scraper-spend-ledger.jsonl',
      'data/audit/stage-latency.jsonl',
      'data/newsletter-drafts/sunday-review-20260823-0900.log',
      'data/opening-night-monitor/attempt-14-noop.json',
    ],
    originChangedPaths: [
      'data/audit/scraper-spend-ledger.jsonl',
      'data/audit/stage-latency.jsonl',
      'public/data/shows/schmigadoon-2026.json',
    ],
  });
  assert.deepEqual(blocking, [
    'data/audit/scraper-spend-ledger.jsonl',
    'data/audit/stage-latency.jsonl',
  ]);
});

test('ffBlockingPaths keeps an untracked path origin ADDS (it does block ff-only)', () => {
  assert.deepEqual(
    ffBlockingPaths({ dirtyPaths: ['brand-new.txt'], originChangedPaths: ['brand-new.txt'] }),
    ['brand-new.txt'],
  );
});

test('classifyBlock names the real blocker, not the first non-data/audit path', () => {
  const d = classifyBlock({
    blockingPaths: [PLAIN_LEDGER],
    aheadCount: 0,
    unionMergePaths: [],
  });
  assert.equal(d.action, 'refuse');
  assert.equal(d.reason, 'dirty-jsonl-ledger', 'a dirty non-union ledger is the blocker, so say so');
});

test('classifyBlock routes an all-union blocker set to recovery', () => {
  const paths = ['data/audit/stage-latency.jsonl', 'data/audit/scraper-spend-ledger.jsonl'];
  const d = classifyBlock({ blockingPaths: paths, aheadCount: 0, unionMergePaths: paths });
  assert.equal(d.action, 'union-recover');
  assert.deepEqual(d.unionPaths, paths);
});

test('classifyBlock refuses when even one blocker is not union-safe', () => {
  const d = classifyBlock({
    blockingPaths: ['data/audit/stage-latency.jsonl', 'other.txt'],
    aheadCount: 0,
    unionMergePaths: ['data/audit/stage-latency.jsonl'],
  });
  assert.equal(d.action, 'refuse');
  assert.equal(d.reason, 'dirty-outside-audit');
});

test('classifyBlock routes a diverged checkout to commit-and-rebase when every blocker is union-safe (BRO-3212)', () => {
  // Was: refuse forever. A local commit ahead of origin purely because of a
  // ledger append is resolvable the same way any two branches that only
  // differ on an append-only log resolve — commit it and rebase.
  const paths = ['data/audit/stage-latency.jsonl'];
  const d = classifyBlock({ blockingPaths: paths, aheadCount: 1, unionMergePaths: paths });
  assert.equal(d.action, 'commit-and-rebase');
  assert.equal(d.reason, 'diverged-union-ledger');
});

test('classifyBlock still refuses a diverged checkout when even one blocker is NOT union-safe', () => {
  // A real content conflict on a non-ledger file needs a human — rebasing
  // over it would be exactly the failure mode this gate exists to prevent.
  const d = classifyBlock({
    blockingPaths: ['data/audit/stage-latency.jsonl', 'other.txt'],
    aheadCount: 1,
    unionMergePaths: ['data/audit/stage-latency.jsonl'],
  });
  assert.equal(d.action, 'refuse');
  assert.equal(d.reason, 'diverged');
});

test('classifyBlock routes a diverged checkout with NO dirty blockers to merge-origin (BRO-3393)', () => {
  // Was: refuse forever, on the reasoning "no file to blame and no union to
  // attempt — genuine, unresolvable divergence". That reasoning was exactly
  // backwards: nothing is in the way, so a plain 3-way merge of origin/main
  // lands it. It is also the state BRO-3212's commit-and-rebase recovery
  // LEAVES BEHIND when its rebase fails ("ledger commit preserved locally for
  // the next run to carry forward" — nothing carried it forward). On this
  // machine that stranded one ledger commit on 2026-09-14 18:30 and every
  // sync-gated launchd job refused for the next 17.5 hours, forcing the 07:30
  // morning digest's auto-fix into dry-run.
  const d = classifyBlock({ blockingPaths: [], aheadCount: 1, behindCount: 391, unionMergePaths: [] });
  assert.equal(d.action, 'merge-origin');
  assert.equal(d.reason, 'diverged-clean-tree');
});

test('classifyBlock still refuses when ahead with NOTHING behind — a fetch/ref problem, not divergence', () => {
  // The no-blocker branch also catches "origin/main unreadable or unmoved".
  // Merging in that state would act on a ref there is no reason to trust, so
  // behindCount > 0 is a required part of the merge-origin gate, not cosmetic.
  const d = classifyBlock({ blockingPaths: [], aheadCount: 1, behindCount: 0, unionMergePaths: [] });
  assert.equal(d.action, 'refuse');
  assert.equal(d.reason, 'diverged');
});

test('classifyBlock still refuses a diverged checkout when a non-union path IS blocking, even with behindCount set', () => {
  // merge-origin must never become a way around a real content conflict on a
  // non-ledger file — that is the case the whole gate exists to stop.
  const d = classifyBlock({
    blockingPaths: ['data/audit/stage-latency.jsonl', 'scripts/lib/some-wip.js'],
    aheadCount: 1,
    behindCount: 12,
    unionMergePaths: ['data/audit/stage-latency.jsonl'],
  });
  assert.equal(d.action, 'refuse');
  assert.equal(d.reason, 'diverged');
});

test("the recovery label 'diverged-clean-tree' can never reach a refusal snapshot", () => {
  // Same contract as the two union recovery labels below: the shell forces
  // REASON=diverged if the merge fails, so this label is a RECOVERY marker
  // only and the digest never has to render copy for it.
  const d = classifyBlock({ blockingPaths: [], aheadCount: 1, behindCount: 4, unionMergePaths: [] });
  assert.equal(d.reason, 'diverged-clean-tree');
  assert.equal(d.action, 'merge-origin', 'that reason is a RECOVERY label, never a refusal');
  assert.notEqual(
    classifyBlock({ blockingPaths: [], aheadCount: 0, behindCount: 4, unionMergePaths: [] }).reason,
    'diverged-clean-tree',
    'a checkout that is not ahead is not diverged and must not borrow this label',
  );
});

test('classifyBlock reports diverged when nothing dirty overlaps origin', () => {
  const d = classifyBlock({ blockingPaths: [], aheadCount: 0, unionMergePaths: [] });
  assert.equal(d.reason, 'diverged');
});

test('unionLedgerLines puts origin first and local-only rows last (rotation trims the front)', () => {
  const { merged, stats } = unionLedgerLines(['a', 'b', 'c'], ['b', 'c', 'local']);
  assert.deepEqual(merged, ['a', 'b', 'c', 'local']);
  assert.equal(stats.added, 1);
});

test('unionLedgerLines keeps an identical row appended on both sides exactly once', () => {
  const { merged } = unionLedgerLines(['x', 'same'], ['same']);
  assert.deepEqual(merged, ['x', 'same']);
});

test('unionLedgerLines never drops a row from either side (superset guarantee)', () => {
  const origin = ['o1', 'o2'];
  const local = ['l1', 'l2'];
  const { merged } = unionLedgerLines(origin, local);
  for (const l of [...origin, ...local]) assert.ok(merged.includes(l), `${l} survived`);
});

test('stripTornTrailingLine drops a half-written last row, keeps a clean one', () => {
  const good = ['{"a":1}', '{"b":2}'];
  assert.equal(stripTornTrailingLine(good).dropped, null);
  const torn = ['{"a":1}', '{"b":2}', '{"c":'];
  const r = stripTornTrailingLine(torn);
  assert.equal(r.dropped, '{"c":');
  assert.deepEqual(r.lines, good);
});

test('stripTornTrailingLine leaves a ledger that is legitimately not JSON alone', () => {
  const plain = ['hello', 'world'];
  assert.equal(stripTornTrailingLine(plain).dropped, null);
  assert.deepEqual(stripTornTrailingLine(plain).lines, plain);
});

test('unionIsSafe rejects a merge that would shrink either side', () => {
  assert.equal(unionIsSafe({ mergedCount: 5, baseCount: 4, extraCount: 5 }), true);
  assert.equal(unionIsSafe({ mergedCount: 3, baseCount: 4, extraCount: 1 }), false);
});

// ── integration: the real shell script ───────────────────────────────────────

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

function setupPair(root, name, { attributes = GITATTRS, ledgerLines = ['a', 'b', 'c'] } = {}) {
  // mkdtempSync HERE, not path.join off a parameter: scripts/test-data-write-
  // guard.js traces a write target back to a tmp base by static analysis, and
  // it cannot follow a directory handed in as a function argument. Rooting the
  // pair in its own mkdtemp makes every write below provably temp-scoped —
  // which it always was, just not visibly to the guard.
  const base = fs.mkdtempSync(path.join(root, `${name}-`));
  const origin = path.join(base, 'origin');
  const clone = path.join(base, 'clone');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', clone]);
  git(clone, 'config', 'user.email', 't@t.t');
  git(clone, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(clone, 'data', 'audit'), { recursive: true });
  if (attributes) fs.writeFileSync(path.join(clone, '.gitattributes'), attributes);
  fs.writeFileSync(path.join(clone, LEDGER), ledgerLines.join('\n') + '\n');
  fs.writeFileSync(path.join(clone, 'other.txt'), 'hello\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'init');
  git(clone, 'remote', 'add', 'origin', origin);
  git(clone, 'push', '-q', 'origin', 'main');
  return { origin, clone };
}

// Advance origin by one commit, as CI would. `mutate` receives the staging
// clone's path and writes whatever that commit should contain.
function advanceOrigin(root, origin, tmpName, mutate) {
  const via = path.join(root, tmpName);
  execFileSync('git', ['init', '-q', via]);
  git(via, 'config', 'user.email', 'ci@ci.ci');
  git(via, 'config', 'user.name', 'ci');
  git(via, 'remote', 'add', 'origin', origin);
  git(via, 'fetch', '-q', 'origin', 'main');
  git(via, 'checkout', '-q', 'main');
  mutate(via);
  git(via, 'add', '-A');
  git(via, 'commit', '-q', '-m', 'ci: advance');
  git(via, 'push', '-q', 'origin', 'main');
  fs.rmSync(via, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function runSync(clone, tag, env = {}) {
  const res = execFileSync('bash', [LIB, clone], {
    encoding: 'utf8',
    env: { ...process.env, SYNC_TAG: tag, ...env },
  });
  return res;
}

function trySync(clone, tag, env = {}) {
  try {
    return { code: 0, out: runSync(clone, tag, env) };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  }
}

const lines = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
const count = (arr, v) => arr.filter((x) => x === v).length;

function withTmp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-audit-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}

test('ACCEPTANCE: a dirty merge=union ledger that origin also moved no longer parks the job', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'acc');
    advanceOrigin(root, origin, 'via-acc', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
      fs.writeFileSync(path.join(via, 'scripts.txt'), 'new code from origin\n');
    });
    // Another job's in-flight append, uncommitted — the condition parking the
    // real job today.
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');

    const { code, out } = trySync(clone, 'acc');
    assert.equal(code, 0, `expected the sync to complete, got ${code}:\n${out}`);
    assert.equal(
      git(clone, 'rev-parse', 'HEAD').trim(),
      git(clone, 'rev-parse', 'origin/main').trim(),
      'the checkout must actually be on origin/main — the whole point of the gate',
    );
    assert.equal(
      fs.existsSync(path.join(clone, 'data/audit/sync-refused-acc.json')), false,
      'no sync-refused snapshot may be written for a run that recovered',
    );

    const after = lines(path.join(clone, LEDGER));
    assert.equal(count(after, 'local-only'), 1, "the other job's append survived, exactly once");
    assert.equal(count(after, 'origin-only'), 1, "origin's committed append survived, exactly once");
    assert.ok(
      after.indexOf('origin-only') < after.indexOf('local-only'),
      'origin rows first: both ledgers rotate by trimming the FRONT, so local rows must sit at the end',
    );
    assert.equal(
      fs.readFileSync(path.join(clone, 'scripts.txt'), 'utf8'), 'new code from origin\n',
      'the code the job was about to run on is now fresh',
    );
  });
});

test('ACCEPTANCE (BRO-3212): a DIVERGED checkout whose only blocker is a union-safe ledger no longer refuses forever', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'div');
    // The checkout is genuinely diverged: a local commit origin does not
    // have, unrelated to the ledger (mirrors an interrupted prior recovery,
    // or any local-only commit made between launchd ticks).
    fs.writeFileSync(path.join(clone, 'local-note.txt'), 'local-only commit\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'local: unrelated commit');

    advanceOrigin(root, origin, 'via-div', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    // The ONLY thing dirty (uncommitted) is the union ledger.
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');

    const { code, out } = trySync(clone, 'div');
    assert.equal(code, 0, `expected recovery via commit+rebase, got ${code}:\n${out}`);
    assert.equal(
      fs.existsSync(path.join(clone, 'data/audit/sync-refused-div.json')), false,
      'no sync-refused snapshot may be written for a run that recovered',
    );
    assert.equal(
      git(clone, 'merge-base', 'origin/main', 'HEAD').trim(),
      git(clone, 'rev-parse', 'origin/main').trim(),
      'origin/main must be an ancestor of HEAD — the rebase actually landed',
    );
    assert.equal(
      git(clone, 'status', '--porcelain').trim(), '',
      'the ledger append was committed, not left dirty',
    );
    const after = lines(path.join(clone, LEDGER));
    assert.equal(count(after, 'local-only'), 1, "the local job's append survived, exactly once");
    assert.equal(count(after, 'origin-only'), 1, "origin's committed append survived, exactly once");
    assert.equal(
      fs.readFileSync(path.join(clone, 'local-note.txt'), 'utf8'), 'local-only commit\n',
      "the unrelated local commit's content survived the rebase",
    );
  });
});

test('BRO-3441: a ledger MISSING from the worktree of a diverged checkout refuses and is never committed as a deletion', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'gone');
    fs.writeFileSync(path.join(clone, 'local-note.txt'), 'local-only commit\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'local: unrelated commit');
    advanceOrigin(root, origin, 'via-gone', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    // The ledger vanished from disk (a job rotated/removed it mid-tick). It
    // is tracked, *.jsonl and merge=union, so before BRO-3441 it was routed
    // to commit-and-rebase: `git add` staged the deletion, the commit landed,
    // the rebase hit modify/delete and aborted, and the deletion commit was
    // stranded locally for every later tick to trip over.
    fs.rmSync(path.join(clone, LEDGER));
    const headBefore = git(clone, 'rev-parse', 'HEAD').trim();

    const { code, out } = trySync(clone, 'gone');
    assert.equal(code, 1, `a missing ledger must refuse, not recover:\n${out}`);
    assert.equal(git(clone, 'rev-parse', 'HEAD').trim(), headBefore, 'no commit may be made');
    assert.equal(
      git(clone, 'log', '--diff-filter=D', '--format=%h', 'origin/main..HEAD', '--', LEDGER).trim(), '',
      'the ledger deletion must never be committed',
    );
    assert.equal(git(clone, 'diff', '--cached', '--name-only').trim(), '', 'nothing left staged');
  });
});

// ── BRO-3405: push after a successful recovery ──────────────────────────────
// PUSH_OK runs the script's own default push (the validated sha, non-force)
// against the fixture origin; PUSH_FAIL stands in for a failed push.
const PUSH_OK = {};
const PUSH_FAIL = { SYNC_AUDIT_PUSH_CMD: 'exit 1' };
const aheadOfOrigin = (clone) => {
  git(clone, 'fetch', '-q', 'origin', 'main');
  return Number(git(clone, 'rev-list', '--count', 'origin/main..HEAD').trim());
};

// A stranded "chore: sync audit ledgers" commit (ahead) + a fresh dirty append
// on a ledger origin also moved: the commit-and-rebase recovery's own shape.
function strandedLedgerCommit(root, name) {
  const { origin, clone } = setupPair(root, name);
  fs.appendFileSync(path.join(clone, LEDGER), 'stranded\n');
  git(clone, 'add', '--', LEDGER);
  git(clone, 'commit', '-q', '-m', 'chore: sync audit ledgers [skip ci]');
  advanceOrigin(root, origin, `via-${name}`, (via) => {
    fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
  });
  fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');
  return { origin, clone };
}

test('BRO-3405 ACCEPTANCE: commit-and-rebase recovery pushes, leaving the checkout NOT ahead of origin/main', () => {
  withTmp((root) => {
    const { origin, clone } = strandedLedgerCommit(root, 'pushok');
    const { code, out } = trySync(clone, 'pushok', PUSH_OK);
    assert.equal(code, 0, out);
    assert.match(out, /pushed the recovered ledger commit/);
    assert.equal(aheadOfOrigin(clone), 0, 'nothing may be left local-only');
    const originLedger = git(clone, 'show', 'origin/main:' + LEDGER).split('\n').filter(Boolean);
    for (const row of ['origin-only', 'stranded', 'local-only']) {
      assert.equal(count(originLedger, row), 1, `${row} reached origin exactly once`);
    }
    assert.equal(git(origin, 'rev-parse', 'main').trim(), git(clone, 'rev-parse', 'HEAD').trim());
  });
});

test('BRO-3405 ACCEPTANCE: a failed push still exits 0 and keeps the recovered commits local', () => {
  withTmp((root) => {
    const { clone } = strandedLedgerCommit(root, 'pushfail');
    const { code, out } = trySync(clone, 'pushfail', PUSH_FAIL);
    assert.equal(code, 0, `a push failure must not fail the gate:\n${out}`);
    assert.match(out, /::warning::.*push of the recovered ledger commit\(s\) failed/);
    assert.ok(aheadOfOrigin(clone) > 0, 'the recovered commits are still there for a later push');
    assert.equal(git(clone, 'status', '--porcelain').trim(), '');
  });
});

test('BRO-3405: merge-origin recovery pushes when the only local commit is a ledger commit', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'mergepush');
    fs.appendFileSync(path.join(clone, LEDGER), 'stranded\n');
    git(clone, 'add', '--', LEDGER);
    git(clone, 'commit', '-q', '-m', 'chore: sync audit ledgers [skip ci]');
    advanceOrigin(root, origin, 'via-mergepush', (via) => {
      fs.writeFileSync(path.join(via, 'scripts.txt'), 'new code from origin\n');
    });
    const { code, out } = trySync(clone, 'mergepush', PUSH_OK);
    assert.equal(code, 0, out);
    assert.match(out, /merged origin\/main/);
    assert.equal(aheadOfOrigin(clone), 0);
    assert.match(git(origin, 'log', '-1', '--format=%s', 'main'), /\[skip ci\]/, 'the recovery merge must not trigger CI');
  });
});

test('BRO-3405: a non-ledger local commit is never pushed by the recovery', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'nopush');
    fs.writeFileSync(path.join(clone, 'local-note.txt'), 'a session\'s unpushed work\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'local: unrelated commit');
    advanceOrigin(root, origin, 'via-nopush', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');
    const originBefore = git(origin, 'rev-parse', 'main').trim();

    const { code, out } = trySync(clone, 'nopush', PUSH_OK);
    assert.equal(code, 0, out);
    assert.match(out, /not pushing them from here/);
    assert.equal(git(origin, 'rev-parse', 'main').trim(), originBefore, 'origin must be untouched');
  });
});

test('an unrelated file already STAGED by another writer is never swept into the ledger commit (BRO-3212 review finding)', () => {
  withTmp((root) => {
    // push_mutex_acquire fails OPEN on timeout (documented in this file's own
    // header), so a concurrent session sharing this checkout really can have
    // something else staged when the commit-and-rebase recovery fires. A bare
    // `git commit` with no pathspec commits the WHOLE index, not just what
    // this recovery staged — this must not happen.
    const { origin, clone } = setupPair(root, 'sweep');
    fs.writeFileSync(path.join(clone, 'local-note.txt'), 'local-only commit\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'local: unrelated commit');

    advanceOrigin(root, origin, 'via-sweep', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');
    // Simulate another writer's in-flight staged change, unrelated to the ledger.
    fs.writeFileSync(path.join(clone, 'other.txt'), 'someone else is mid-edit\n');
    git(clone, 'add', '--', 'other.txt');

    const { code, out } = trySync(clone, 'sweep');
    assert.equal(code, 0, `expected recovery via commit+rebase, got ${code}:\n${out}`);
    // --autostash restores a stashed change as unstaged (standard git
    // behavior, not something this script controls) — the invariant that
    // matters is the CONTENT survives uncommitted, not the exact index bit.
    assert.equal(
      fs.readFileSync(path.join(clone, 'other.txt'), 'utf8'), 'someone else is mid-edit\n',
      "the concurrent writer's uncommitted change must survive untouched",
    );
    assert.notEqual(
      git(clone, 'status', '--porcelain', '--', 'other.txt').trim(), '',
      'other.txt must still show as uncommitted, never silently folded into the ledger commit',
    );
    const ledgerCommitFiles = git(clone, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n');
    assert.deepEqual(ledgerCommitFiles, [LEDGER], 'the ledger commit must contain ONLY the ledger, never other.txt');
  });
});

test('ACCEPTANCE (BRO-2364): a NEWLY-ADDED staged data/audit snapshot no longer wedges the merge', () => {
  withTmp((root) => {
    // The bug: `git checkout HEAD -- <path>` only works for a path HEAD
    // already has. A crashed job that ran `git add` on a brand-new,
    // never-committed snapshot leaves a path `git diff --cached` reports as
    // dirty but HEAD does not contain — checkout HEAD errors ("did not match
    // any file(s) known to git"), that error was swallowed by `xargs`, and
    // the file stayed staged forever. This only actually BLOCKS ff-only (as
    // opposed to being merely along for the ride) when origin ALSO commits
    // that same never-before-tracked path with different content — git then
    // refuses with "Your local changes ... would be overwritten by merge",
    // which is exactly what step 2's reset exists to clear.
    const { origin, clone } = setupPair(root, 'newstaged');
    const NEW_SNAPSHOT = 'data/audit/crashed-job-snapshot.json';
    advanceOrigin(root, origin, 'via-newstaged', (via) => {
      fs.mkdirSync(path.join(via, 'data', 'audit'), { recursive: true });
      fs.writeFileSync(path.join(via, NEW_SNAPSHOT), '{"ok":true}\n');
    });
    fs.writeFileSync(path.join(clone, NEW_SNAPSHOT), '{"truncated":');
    git(clone, 'add', '--', NEW_SNAPSHOT); // staged, never committed — collides with origin's addition

    const { code, out } = trySync(clone, 'newstaged');
    assert.equal(code, 0, `expected the sync to complete, got ${code}:\n${out}`);
    assert.equal(
      git(clone, 'rev-parse', 'HEAD').trim(),
      git(clone, 'rev-parse', 'origin/main').trim(),
      'the checkout must actually be on origin/main — the whole point of the gate',
    );
    assert.equal(
      git(clone, 'status', '--porcelain', '--', NEW_SNAPSHOT).trim(), '',
      'the newly-added snapshot must be fully cleared from both the index and the working tree',
    );
    assert.equal(
      fs.readFileSync(path.join(clone, NEW_SNAPSHOT), 'utf8'), '{"ok":true}\n',
      "origin's committed version landed, not left staged as the crashed job's truncated content",
    );
  });
});

test('a staged rename FROM a .jsonl ledger onto a non-jsonl path is refused, not silently deleted (ship-check finding, BRO-2364)', () => {
  withTmp((root) => {
    // Without this guard, the rename destination looks exactly like a
    // newly-added regenerable snapshot (not in HEAD, not *.jsonl) and the
    // BRO-2364 fix above would `git reset` + `rm -f` it — destroying real
    // ledger rows that happen to sit under a renamed, non-.jsonl path. Origin
    // must ALSO add a file at the destination path for this to actually
    // BLOCK ff-only (a rename that doesn't collide with anything origin
    // moved never enters the reset step at all — same reasoning as the
    // BRO-2364 acceptance test above).
    const { origin, clone } = setupPair(root, 'renamedledger');
    const RENAMED = 'data/audit/fixture-union-ledger.json'; // was .jsonl
    advanceOrigin(root, origin, 'via-renamedledger', (via) => {
      fs.mkdirSync(path.join(via, 'data', 'audit'), { recursive: true });
      fs.writeFileSync(path.join(via, RENAMED), '{"origin":true}\n');
    });
    git(clone, 'mv', LEDGER, RENAMED);

    const { code, out } = trySync(clone, 'renamedledger');
    assert.equal(code, 1, `a rename-from-ledger must refuse, not silently recover:\n${out}`);
    assert.match(out, /staged as deleted\/renamed/, 'the refusal must say why');
    assert.equal(fs.existsSync(path.join(clone, RENAMED)), true, 'the renamed ledger content must survive on disk');
    assert.equal(
      fs.readFileSync(path.join(clone, RENAMED), 'utf8'), 'a\nb\nc\n',
      'the ledger rows must be intact, not truncated or deleted, and not overwritten by origin\'s version either',
    );
  });
});

test('a staged rename FROM a .jsonl ledger ONTO a path that already exists at HEAD is refused, not silently overwritten (ship-check finding, BRO-2364)', () => {
  withTmp((root) => {
    // The ordering bug this closes: if the rename-guard check ran AFTER the
    // "does HEAD have this path" branch, a destination that already existed
    // at HEAD would hit `git checkout HEAD -- "$f"` FIRST and silently
    // discard the renamed ledger's real content in favor of HEAD's stale
    // snapshot — no refusal, no error, just quiet data loss. The guard must
    // run before either branch.
    const EXISTING = 'data/audit/fixture-existing-snapshot.json';
    const { origin, clone } = setupPair(root, 'renameonhead');
    fs.writeFileSync(path.join(clone, EXISTING), 'orig-head-content\n');
    git(clone, 'add', '--', EXISTING);
    git(clone, 'commit', '-q', '-m', 'add existing snapshot');
    git(clone, 'push', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-renameonhead', (via) => {
      fs.mkdirSync(path.join(via, 'data', 'audit'), { recursive: true });
      fs.writeFileSync(path.join(via, EXISTING), 'new-origin-content\n');
    });
    // Locally, rename the ledger ONTO the existing tracked path.
    git(clone, 'mv', '-f', LEDGER, EXISTING);

    const { code, out } = trySync(clone, 'renameonhead');
    assert.equal(code, 1, `must refuse rather than silently resolve the collision:\n${out}`);
    assert.match(out, /staged as deleted\/renamed/, 'the refusal must say why');
    assert.equal(
      fs.readFileSync(path.join(clone, EXISTING), 'utf8'), 'a\nb\nc\n',
      'the renamed ledger content must survive — neither reset to old HEAD content nor overwritten by origin\'s',
    );
  });
});

test('a rebase left mid-flight by an interrupted run is self-healed, not stuck forever (BRO-3212 review finding)', () => {
  withTmp((root) => {
    // Simulate a run killed between "git commit" succeeding and "git rebase
    // --abort" completing: force a REAL conflicting rebase on a non-ledger
    // file (git rebase, not the script) and leave it unresolved — the same
    // git state a SIGKILL mid-rebase would leave behind.
    const { origin, clone } = setupPair(root, 'stuck');
    fs.writeFileSync(path.join(clone, 'other.txt'), 'local conflicting edit\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'local: conflicting edit');
    advanceOrigin(root, origin, 'via-stuck', (via) => {
      fs.writeFileSync(path.join(via, 'other.txt'), 'origin conflicting edit\n');
    });
    git(clone, 'fetch', 'origin', 'main');
    let rebaseThrew = false;
    try {
      git(clone, 'rebase', 'origin/main');
    } catch {
      rebaseThrew = true; // expected: rebase stopped with a real conflict, .git/rebase-merge left on disk
    }
    assert.ok(rebaseThrew, 'precondition: the rebase must actually conflict and stop mid-flight');
    const rebaseMergeDir = path.join(clone, '.git', 'rebase-merge');
    assert.equal(fs.existsSync(rebaseMergeDir), true, 'precondition: rebase really is stuck mid-flight');

    const { code, out } = trySync(clone, 'stuck');
    assert.match(out, /rebase left mid-flight/, 'the self-heal must announce what it is doing');
    assert.equal(fs.existsSync(rebaseMergeDir), false, 'the stuck rebase state must be cleared');
    // The underlying divergence on a non-union file is still genuinely
    // unresolvable by this gate — it must refuse cleanly, not crash or loop.
    assert.equal(code, 1, `expected a clean refusal (real conflict), got ${code}:\n${out}`);
    const dirtyAfter = git(clone, 'status', '--porcelain')
      .split('\n').filter((l) => l && !l.includes('sync-refused-stuck.json')).join('\n');
    assert.equal(
      dirtyAfter, '',
      'self-heal must leave a clean working tree (the local commit survives, nothing left dirty besides the refusal snapshot itself, which is real-repo-gitignored)',
    );
    const snap = JSON.parse(fs.readFileSync(path.join(clone, 'data/audit/sync-refused-stuck.json'), 'utf8'));
    assert.equal(snap.reason, 'diverged');
  });
});

test('a locally ROTATED ring-buffer ledger still recovers, losing no live row', () => {
  withTmp((root) => {
    // scraper-spend-ledger.jsonl is a ring buffer (provider-telemetry.js:69
    // keeps the newest tail), so the local copy is NOT an append-superset of
    // HEAD — it has dropped HEAD's oldest rows. A prefix-based union would
    // have refused here.
    const { origin, clone } = setupPair(root, 'rot', { ledgerLines: ['a', 'b', 'c', 'd'] });
    advanceOrigin(root, origin, 'via-rot', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\nd\norigin-only\n');
    });
    fs.writeFileSync(path.join(clone, LEDGER), 'c\nd\nlocal-new\n'); // rotated: a,b dropped

    const { code, out } = trySync(clone, 'rot');
    assert.equal(code, 0, `expected recovery, got ${code}:\n${out}`);
    const after = lines(path.join(clone, LEDGER));
    for (const l of ['c', 'd', 'local-new', 'origin-only']) {
      assert.equal(count(after, l), 1, `${l} present exactly once`);
    }
  });
});

test('BRO-3917: unionLedgerLines reports the distinct saved-row count, and a saved ledger with duplicate rows is not "shrunk"', () => {
  const { merged, stats } = unionLedgerLines(['a', 'b'], ['a', 'x', 'x', 'x', 'y']);
  assert.equal(stats.extraUnique, 3, 'a, x, y');
  assert.equal(merged.length, 4);
  // Raw saved count (5) > merged (4) used to trip the guard on pure dedup.
  assert.equal(unionIsSafe({ mergedCount: merged.length, baseCount: 2, extraCount: 5 }), false);
  assert.equal(unionIsSafe({ mergedCount: merged.length, baseCount: 2, extraCount: stats.extraUnique }), true);
});

test('ACCEPTANCE (BRO-3917): a dirty ledger holding duplicate rows still recovers instead of refusing "would shrink"', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'dup');
    // Origin rotated its ledger SHORT (front-trimmed) while the local copy
    // carries more rows, including internal duplicates, as the real
    // scraper-spend-ledger does (243 dup rows on 2026-10-04).
    advanceOrigin(root, origin, 'via-dup', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'c\norigin-only\n');
    });
    fs.writeFileSync(path.join(clone, LEDGER), 'a\nb\nc\ndup\ndup\ndup\nlocal-only\n');

    const { code, out } = trySync(clone, 'dup');
    assert.equal(code, 0, `expected recovery, got ${code}:\n${out}`);
    assert.doesNotMatch(out, /would shrink/);
    assert.equal(
      git(clone, 'rev-parse', 'HEAD').trim(),
      git(clone, 'rev-parse', 'origin/main').trim(),
    );
    const after = lines(path.join(clone, LEDGER));
    for (const row of ['c', 'dup', 'local-only', 'origin-only']) {
      assert.equal(count(after, row), 1, `${row} kept exactly once`);
    }
    // BRO-7713: a and b were on the old HEAD and origin rotated them out.
    // Putting them back is how stage-latency.jsonl grew to 196 MB locally.
    for (const row of ['a', 'b']) {
      assert.equal(count(after, row), 0, `${row} (rotated away by origin) not resurrected`);
    }
  });
});

test('an identical row appended on BOTH sides is kept exactly once', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'dup');
    advanceOrigin(root, origin, 'via-dup', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\nboth\n');
    });
    fs.writeFileSync(path.join(clone, LEDGER), 'a\nb\nc\nboth\nlocal\n');
    const { code, out } = trySync(clone, 'dup');
    assert.equal(code, 0, out);
    const after = lines(path.join(clone, LEDGER));
    assert.equal(count(after, 'both'), 1);
    assert.equal(count(after, 'local'), 1);
  });
});

test('a ledger with no trailing newline is not glued into one corrupt row', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'nl');
    advanceOrigin(root, origin, 'via-nl', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), '{"a":1}\n{"o":2}'); // no trailing \n
    });
    fs.writeFileSync(path.join(clone, LEDGER), '{"a":1}\n{"l":3}'); // no trailing \n
    const { code, out } = trySync(clone, 'nl');
    assert.equal(code, 0, out);
    const raw = fs.readFileSync(path.join(clone, LEDGER), 'utf8');
    assert.ok(raw.endsWith('\n'), 'restored ledger ends with a newline');
    for (const l of raw.split('\n').filter(Boolean)) {
      assert.doesNotThrow(() => JSON.parse(l), `row "${l}" is still valid JSON`);
    }
  });
});

test('the refusal snapshot names the file that actually blocked ff-only', () => {
  withTmp((root) => {
    // A dirty NON-union ledger blocks; an unrelated untracked file origin
    // never adds does not. The old classifier reported the latter.
    const { origin, clone } = setupPair(root, 'reason');
    fs.writeFileSync(path.join(clone, PLAIN_LEDGER), '{"ts":1}\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'add score-history');
    git(clone, 'push', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-reason', (via) => {
      fs.writeFileSync(path.join(via, PLAIN_LEDGER), '{"ts":1}\n{"ts":2}\n');
    });
    fs.writeFileSync(path.join(clone, PLAIN_LEDGER), '{"ts":1}\n{"ts":"local"}\n');
    fs.writeFileSync(path.join(clone, 'unrelated-job-output.log'), 'noise\n');

    const { code } = trySync(clone, 'reason');
    assert.equal(code, 1, 'a non-union dirty ledger must still refuse');
    const snap = JSON.parse(fs.readFileSync(path.join(clone, 'data/audit/sync-refused-reason.json'), 'utf8'));
    assert.equal(snap.reason, 'dirty-jsonl-ledger', `misclassified as ${snap.reason}`);
    assert.deepEqual(snap.blockingFiles, [PLAIN_LEDGER]);
    assert.ok(
      snap.dirtyFiles.includes('unrelated-job-output.log'),
      'the full dirty list is still reported, it just no longer drives the reason',
    );
    assert.equal(
      fs.readFileSync(path.join(clone, PLAIN_LEDGER), 'utf8'),
      '{"ts":1}\n{"ts":"local"}\n',
      'the refused ledger is never touched',
    );
  });
});

test('a dirty union ledger origin did NOT move never enters the recovery stage', () => {
  withTmp((root) => {
    // The dangerous path (briefly cleaning a live ledger) must only be reached
    // when it is genuinely the thing blocking the merge.
    const { origin, clone } = setupPair(root, 'notouch');
    advanceOrigin(root, origin, 'via-notouch', (via) => {
      fs.writeFileSync(path.join(via, 'other.txt'), 'v2\n');
    });
    fs.writeFileSync(path.join(clone, LEDGER), 'a\nb\nc\nlocal-only\n');
    const { code, out } = trySync(clone, 'notouch');
    assert.equal(code, 0, out);
    assert.ok(!/recovering/.test(out), `plain ff-only should have handled this:\n${out}`);
    assert.equal(
      fs.readFileSync(path.join(clone, LEDGER), 'utf8'), 'a\nb\nc\nlocal-only\n',
      'the ledger was carried across untouched',
    );
  });
});

test('an orphaned backup from a killed run is drained back into the ledger', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'orphan');
    // Simulate a run killed between "clean the ledger" and "union it back":
    // the local rows exist only in the backup. PID 999999 is not running, so
    // the backup counts as orphaned.
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const flat = LEDGER.replaceAll('/', '%');
    fs.writeFileSync(path.join(backupDir, `${flat}.999999.bak`), 'a\nb\nc\nrescued-row\n');

    const { code, out } = trySync(clone, 'orphan');
    assert.equal(code, 0, out);
    const after = lines(path.join(clone, LEDGER));
    assert.equal(count(after, 'rescued-row'), 1, 'the killed run\'s row came back');
    assert.equal(
      fs.readdirSync(backupDir).filter((f) => f.endsWith('.bak')).length, 0,
      'a drained backup is removed so it is not re-applied forever',
    );
  });
});

test('a backup owned by a LIVE process is left alone (concurrent instances)', () => {
  withTmp((root) => {
    // push_mutex_acquire fails open, so two gate instances really can overlap.
    // Draining a running instance's backup would delete the only copy of its
    // local rows while it is still mid-merge.
    const { clone } = setupPair(root, 'live');
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const flat = LEDGER.replaceAll('/', '%');
    const bak = path.join(backupDir, `${flat}.${process.pid}.bak`);
    fs.writeFileSync(bak, 'a\nb\nc\nnot-mine\n');

    const { code, out } = trySync(clone, 'live');
    assert.equal(code, 0, out);
    assert.ok(fs.existsSync(bak), "a live owner's backup must survive");
    assert.equal(
      count(lines(path.join(clone, LEDGER)), 'not-mine'), 0,
      "and must not be merged into the ledger behind the owner's back",
    );
  });
});

// ── hardening added after the pre-ship adversarial review ────────────────────

test('a backup naming an UNTRACKED path is never written (filename is untrusted input)', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'evil');
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    // A stale or hand-dropped .bak can name any repo-relative path; the drain
    // must not turn that into a write.
    fs.writeFileSync(path.join(backupDir, `${'other-untracked.txt'.replaceAll('/', '%')}.999999.bak`), 'pwned\n');

    const { code, out } = trySync(clone, 'evil');
    assert.equal(code, 0, out);
    assert.equal(fs.existsSync(path.join(clone, 'other-untracked.txt')), false, 'no file created');
    assert.match(out, /untracked path/, 'and it says why it refused');
  });
});

test('a backup whose path lost its merge=union attribute is not unioned', () => {
  withTmp((root) => {
    // score-history.jsonl is tracked here but has no union attribute, so
    // concatenating both sides is no longer a sanctioned resolution for it.
    const { clone } = setupPair(root, 'noattr');
    fs.writeFileSync(path.join(clone, PLAIN_LEDGER), '{"ts":1}\n');
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'add score-history');
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, `${PLAIN_LEDGER.replaceAll('/', '%')}.999999.bak`),
      '{"ts":1}\n{"ts":"injected"}\n',
    );

    const { code, out } = trySync(clone, 'noattr');
    assert.equal(code, 0, out);
    assert.equal(
      fs.readFileSync(path.join(clone, PLAIN_LEDGER), 'utf8'), '{"ts":1}\n',
      'the non-union ledger was left exactly as it was',
    );
    assert.match(out, /no longer merge=union/);
  });
});

test('PID reuse cannot strand a backup forever (age fallback)', () => {
  withTmp((root) => {
    // A recovery lasts seconds. A backup older than an hour whose PID now
    // resolves to some unrelated long-lived process must still be drained.
    const { clone } = setupPair(root, 'pidreuse');
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const bak = path.join(backupDir, `${LEDGER.replaceAll('/', '%')}.${process.pid}.bak`);
    fs.writeFileSync(bak, 'a\nb\nc\nstranded-row\n');
    const twoHoursAgo = new Date(realNowMs() - 2 * 60 * 60 * 1000);
    fs.utimesSync(bak, twoHoursAgo, twoHoursAgo);

    const { code, out } = trySync(clone, 'pidreuse');
    assert.equal(code, 0, out);
    assert.equal(count(lines(path.join(clone, LEDGER)), 'stranded-row'), 1, 'the row came back');
  });
});

test('a STAGED ledger is still staged after recovery (checkout HEAD -- clears the index)', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'staged');
    advanceOrigin(root, origin, 'via-staged', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');
    git(clone, 'add', '--', LEDGER); // another session staged it

    const { code, out } = trySync(clone, 'staged');
    assert.equal(code, 0, out);
    assert.notEqual(
      git(clone, 'diff', '--cached', '--name-only').trim(), '',
      "the gate must not silently unstage another session's staged ledger",
    );
    assert.equal(count(lines(path.join(clone, LEDGER)), 'local-only'), 1);
  });
});

test('merge=union alone is not enough — a non-jsonl union path is never recovered', () => {
  withTmp((root) => {
    // .gitattributes marks tests/unit-test-manifest.txt merge=union too, and
    // unioning a manifest RESURRECTS a line origin deliberately deleted. Only
    // append-only *.jsonl ledgers belong in the recovery stage.
    const MANIFEST = 'unit-test-manifest.txt';
    const { origin, clone } = setupPair(root, 'manifest', {
      attributes: `${LEDGER} merge=union\n${MANIFEST} merge=union\n`,
    });
    fs.writeFileSync(path.join(clone, MANIFEST), 'keep-a\ndelete-me\n');
    git(clone, 'add', '-A'); git(clone, 'commit', '-q', '-m', 'add manifest');
    git(clone, 'push', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-manifest', (via) => {
      fs.writeFileSync(path.join(via, MANIFEST), 'keep-a\n'); // origin DELETED a line
    });
    fs.writeFileSync(path.join(clone, MANIFEST), 'keep-a\ndelete-me\nlocal\n');

    const { code } = trySync(clone, 'manifest');
    assert.equal(code, 1, 'a non-jsonl union file must refuse, not be unioned');
    assert.equal(
      fs.readFileSync(path.join(clone, MANIFEST), 'utf8'), 'keep-a\ndelete-me\nlocal\n',
      'and it is left untouched — no resurrection of the deleted line',
    );
  });
});

test('a day-old backup is parked, not replayed into a rotating ledger', () => {
  withTmp((root) => {
    // Rotation keeps the newest tail; appending day-old rows would make rows
    // rotation already discarded the "newest" and displace genuinely newer ones.
    const { clone } = setupPair(root, 'stale');
    const backupDir = path.join(clone, '.git', 'sync-ledger-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const bak = path.join(backupDir, `${LEDGER.replaceAll('/', '%')}.999999.bak`);
    fs.writeFileSync(bak, 'a\nb\nc\nancient-row\n');
    const twoDaysAgo = new Date(realNowMs() - 48 * 60 * 60 * 1000);
    fs.utimesSync(bak, twoDaysAgo, twoDaysAgo);

    const { code, out } = trySync(clone, 'stale');
    assert.equal(code, 0, out);
    assert.equal(count(lines(path.join(clone, LEDGER)), 'ancient-row'), 0, 'not replayed');
    assert.equal(fs.existsSync(`${bak}.stale`), true, 'parked, not destroyed');
    assert.equal(fs.existsSync(bak), false, 'and not re-tried every run');
  });
});

test('if the recovery stage cannot even start, the ledger is never truncated', () => {
  withTmp((root) => {
    // Force BACKUP_OK=0 by making the backup directory un-creatable (a plain
    // file sits where the dir must go). This is the rollback/refuse branch:
    // the promise is that no ledger is left cleaned-but-unrestored.
    const { origin, clone } = setupPair(root, 'nobackup');
    advanceOrigin(root, origin, 'via-nobackup', (via) => {
      fs.writeFileSync(path.join(via, LEDGER), 'a\nb\nc\norigin-only\n');
    });
    fs.appendFileSync(path.join(clone, LEDGER), 'local-only\n');
    fs.writeFileSync(path.join(clone, '.git', 'sync-ledger-backups'), 'not a directory\n');

    const { code } = trySync(clone, 'nobackup');
    assert.equal(code, 1, 'must refuse rather than proceed without a backup');
    assert.equal(
      fs.readFileSync(path.join(clone, LEDGER), 'utf8'), 'a\nb\nc\nlocal-only\n',
      'the ledger is exactly as it was — never cleaned, never truncated',
    );
  });
});

test("the recovery label 'dirty-union-ledger' can never reach a refusal snapshot", () => {
  // classifyBlock only ever pairs that reason with the union-recover action,
  // and the shell forces REASON=dirty-unresolved on both exits of the recovery
  // block — so the digest can never render a reason nobody has copy for.
  const paths = ['data/audit/stage-latency.jsonl'];
  const d = classifyBlock({ blockingPaths: paths, aheadCount: 0, unionMergePaths: paths });
  assert.equal(d.reason, 'dirty-union-ledger');
  assert.equal(d.action, 'union-recover', 'that reason is a RECOVERY label, never a refusal');
  for (const ahead of [1, 2]) {
    assert.notEqual(
      classifyBlock({ blockingPaths: paths, aheadCount: ahead, unionMergePaths: paths }).reason,
      'dirty-union-ledger',
    );
  }
});

test("the recovery label 'diverged-union-ledger' can never reach a refusal snapshot either", () => {
  // Same contract, for the diverged recovery path added by BRO-3212: the
  // shell forces REASON=dirty-unresolved if commit-and-rebase fails, so this
  // label is a RECOVERY marker only, never something the digest renders.
  const paths = ['data/audit/stage-latency.jsonl'];
  const d = classifyBlock({ blockingPaths: paths, aheadCount: 1, unionMergePaths: paths });
  assert.equal(d.reason, 'diverged-union-ledger');
  assert.equal(d.action, 'commit-and-rebase');
});

// BRO-5085: the EXIT trap runs scripts/checkout-sync-post.js only for
// SYNC_TAG=checkout-sync, only when the sync succeeded, and never changes the
// exit code even when the post step fails.
function addPostScript(clone, body) {
  fs.mkdirSync(path.join(clone, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(clone, 'scripts', 'checkout-sync-post.js'), body);
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'post script');
  git(clone, 'push', '-q', 'origin', 'main');
}
const MARK_POST = "require('fs').writeFileSync('post-ran.marker', 'x'); process.exit(0);\n";

test('BRO-5085: checkout-sync runs the post step after a successful sync', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'post-ok');
    addPostScript(clone, MARK_POST);
    const r = trySync(clone, 'checkout-sync');
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.existsSync(path.join(clone, 'post-ran.marker')), 'post step ran');
  });
});

test('BRO-5085: other SYNC_TAG callers never run the post step', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'post-other');
    addPostScript(clone, MARK_POST);
    const r = trySync(clone, 'digest');
    assert.equal(r.code, 0, r.out);
    assert.ok(!fs.existsSync(path.join(clone, 'post-ran.marker')), 'post step must not run for other tags');
  });
});

test('BRO-5085: a failing post step does not turn a good sync into a refusal', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'post-fail');
    addPostScript(clone, "process.exit(7);\n");
    const r = trySync(clone, 'checkout-sync');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /checkout-sync-post\.js failed or timed out \(non-fatal\)/);
  });
});

test('BRO-5085: a refused sync does not run the post step and keeps exit 1', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'post-refuse');
    addPostScript(clone, MARK_POST);
    git(clone, 'checkout', '-q', '-b', 'feature');
    const r = trySync(clone, 'checkout-sync');
    assert.equal(r.code, 1, r.out);
    assert.ok(!fs.existsSync(path.join(clone, 'post-ran.marker')));
  });
});

// ── BRO-8758: CI-single-writer aggregates reset instead of refusing ─────────
{
  const { ciAggregateResetPaths } = require(path.join(HERE, 'sync-audit-decision.js'));
  const { CI_SINGLE_WRITER_AGGREGATES, EXEMPT_LEDGERS } = require(path.join(HERE, 'audit-ledger-merge-attrs.js'));
  const { CORE_DATA_MERGE_REGISTRY } = require(path.join(HERE, 'core-data-merge-registry.js'));
  const SPEND = 'data/audit/provider-spend-daily.jsonl';
  const AGG = 'data/audit/scraper-spend-daily-agg.jsonl';

  test('BRO-8758: both check-provider-spend.js aggregates are flagged', () => {
    assert.deepEqual([...CI_SINGLE_WRITER_AGGREGATES].sort(), [SPEND, AGG].sort());
  });

  test('BRO-8758: every flagged aggregate is a non-union, CI single-writer data/audit .jsonl', () => {
    const exempt = new Set(EXEMPT_LEDGERS.map((e) => e.file));
    for (const f of CI_SINGLE_WRITER_AGGREGATES) {
      assert.ok(f.startsWith('data/audit/') && f.endsWith('.jsonl'), f);
      assert.ok(exempt.has(f), `${f} must be in EXEMPT_LEDGERS (not merge=union)`);
      const reg = CORE_DATA_MERGE_REGISTRY.find((r) => `data/${r.file}` === f);
      assert.ok(reg && reg.status === 'single-writer', `${f} must be single-writer in core-data-merge-registry.js`);
    }
  });

  test('BRO-8758: dirty + tracked + origin-moved aggregate is reset', () => {
    assert.deepEqual(ciAggregateResetPaths({
      dirtyPaths: [SPEND, 'data/audit/score-history.jsonl'],
      originChangedPaths: [SPEND, 'data/audit/score-history.jsonl'],
      aggregatePaths: CI_SINGLE_WRITER_AGGREGATES,
    }), [SPEND]);
  });

  test('BRO-8758: an aggregate origin did not move, or an untracked one, is left alone', () => {
    assert.deepEqual(ciAggregateResetPaths({
      dirtyPaths: [SPEND, AGG], untrackedPaths: [AGG], originChangedPaths: [AGG],
      aggregatePaths: CI_SINGLE_WRITER_AGGREGATES,
    }), []);
    assert.deepEqual(ciAggregateResetPaths({ dirtyPaths: [SPEND], originChangedPaths: [SPEND] }), []);
  });
}

// ── BRO-8760: concurrent-fetch ref-lock race ─────────────────────────────────
// Another job fetching the same repo holds refs/remotes/origin/main.lock for a
// moment. We simulate it by creating that lock file and removing it ~2s later
// from a background subshell while the REAL script runs. Before the fix the
// one-shot fetch died with "cannot lock ref" and wrote a fetch-failed refusal.

// The lock is released only once the script has LOGGED its first lock-race
// retry (or never, for releaseOn: null), so the test proves contention was hit
// rather than relying on wall-clock timing.
function syncWithHeldLock(clone, tag, { releaseOnRetry = true, env = {} } = {}) {
  const lock = path.join(clone, '.git', 'refs', 'remotes', 'origin', 'main.lock');
  const outFile = path.join(path.dirname(clone), `${tag}-sync.out`);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const pattern = releaseOnRetry ? 'ref-lock race' : 'NEVER-MATCHES';
  const script = '( for i in $(seq 1 300); do grep -q "$5" "$4" 2>/dev/null && break; sleep 0.1; done; rm -f "$1" ) >/dev/null 2>&1 & bg=$!; '
    + 'bash "$2" "$3" >"$4" 2>&1; rc=$?; kill "$bg" 2>/dev/null; cat "$4"; exit $rc';
  try {
    const out = execFileSync('bash', ['-c', script, '_', lock, LIB, clone, outFile, pattern], {
      encoding: 'utf8',
      env: { ...process.env, SYNC_TAG: tag, SYNC_FETCH_LOCK_SLEEP_MIN: '1', SYNC_FETCH_LOCK_SLEEP_MAX: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` };
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

test('ACCEPTANCE (BRO-8760): a fetch that loses a ref-lock race to a concurrent fetch retries and syncs', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'lockrace');
    // Seed refs/remotes/origin/main so the lock path is a real loose ref.
    git(clone, 'fetch', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-lockrace', (via) => {
      fs.writeFileSync(path.join(via, 'other.txt'), 'moved by ci\n');
    });
    const r = syncWithHeldLock(clone, 'lockrace');
    assert.equal(r.code, 0, `expected the sync to survive the lock race, got ${r.code}:\n${r.out}`);
    assert.match(r.out, /ref-lock race/, 'the retry must be logged');
    assert.equal(
      git(clone, 'rev-parse', 'HEAD').trim(),
      git(origin, 'rev-parse', 'main').trim(),
      'checkout must end on the new origin/main',
    );
    assert.equal(fs.existsSync(path.join(clone, 'data/audit/sync-refused-lockrace.json')), false,
      'a recovered lock race must not leave a refusal snapshot');
  });
});

test('BRO-8760: a lock that never clears still exhausts the retries and refuses fetch-failed', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'lockstuck');
    git(clone, 'fetch', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-lockstuck', (via) => {
      fs.writeFileSync(path.join(via, 'other.txt'), 'moved by ci\n');
    });
    const r = syncWithHeldLock(clone, 'lockstuck', {
      releaseOnRetry: false,
      env: { SYNC_FETCH_LOCK_TRIES: '2', SYNC_FETCH_LOCK_SLEEP_MIN: '0', SYNC_FETCH_LOCK_SLEEP_MAX: '0' },
    });
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /git fetch origin main failed/);
    assert.equal((r.out.match(/ref-lock race/g) || []).length, 1, 'exactly one retry before giving up');
    assert.match(r.out, /try 1\/2\)/);
  });
});

test('BRO-8760: a non-lock fetch failure is NOT retried', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'nolock');
    git(clone, 'remote', 'set-url', 'origin', path.join(root, 'does-not-exist'));
    const r = trySync(clone, 'nolock', { SYNC_FETCH_LOCK_SLEEP_MIN: '0', SYNC_FETCH_LOCK_SLEEP_MAX: '0' });
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /git fetch origin main failed/);
    assert.doesNotMatch(r.out, /ref-lock race/);
  });
});

test('BRO-8760: a non-numeric retry cap falls back to the default instead of retrying forever', () => {
  withTmp((root) => {
    const { origin, clone } = setupPair(root, 'lockbadcap');
    git(clone, 'fetch', '-q', 'origin', 'main');
    advanceOrigin(root, origin, 'via-lockbadcap', (via) => {
      fs.writeFileSync(path.join(via, 'other.txt'), 'moved by ci\n');
    });
    const r = syncWithHeldLock(clone, 'lockbadcap', {
      releaseOnRetry: false,
      env: { SYNC_FETCH_LOCK_TRIES: '3.0', SYNC_FETCH_LOCK_SLEEP_MIN: '0', SYNC_FETCH_LOCK_SLEEP_MAX: '0' },
    });
    assert.notEqual(r.code, 0, r.out);
    assert.equal((r.out.match(/ref-lock race/g) || []).length, 2, `default cap of 3 tries = 2 retries:\n${r.out}`);
  });
});

test('BRO-8760: a fetch killed by the per-try deadline is NOT retried and refuses fetch-failed promptly', () => {
  withTmp((root) => {
    const { clone } = setupPair(root, 'deadline');
    // A remote whose transport hangs: the perl alarm must kill it.
    git(clone, 'config', 'protocol.ext.allow', 'always');
    git(clone, 'remote', 'set-url', 'origin', 'ext::sh -c sleep% 30');
    const t0 = realNowMs();
    const r = trySync(clone, 'deadline', {
      SYNC_FETCH_DEADLINE_SEC: '2', SYNC_FETCH_LOCK_SLEEP_MIN: '0', SYNC_FETCH_LOCK_SLEEP_MAX: '0',
    });
    const elapsed = realNowMs() - t0;
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /git fetch origin main failed/);
    assert.doesNotMatch(r.out, /ref-lock race/);
    assert.ok(elapsed < 8000, `a 2s deadline must not be stretched or retried (took ${elapsed}ms)`);
    assert.ok(fs.existsSync(path.join(clone, 'data/audit/sync-refused-deadline.json')), 'refusal snapshot written');
  });
});
