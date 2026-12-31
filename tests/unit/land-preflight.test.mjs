// BRO-4593: land preflight (scripts/lib/land-preflight.mjs + push-command.mjs
// + .claude/hooks/pre-push-land-preflight.sh). Temp git repos only; every
// rebase verdict is cross-checked against the real scripts/lib/land-rebase.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePushCommand, landPushTargets } from '../../scripts/lib/push-command.mjs';
import { previewRebase, checkTestRegistration, runHook, blockMessage } from '../../scripts/lib/land-preflight.mjs';
import collection from '../../scripts/lib/unit-test-collection.js';
import { MIN_EXPECTED_WORKFLOWS } from '../../scripts/lib/workflow-glob-guard.js';
import { spawnSyncStdinFile } from '../helpers/spawn-stdin-file.mjs';
import { copyPendingPlanChecks } from '../helpers/pending-plan-checks.mjs';
const HEADER = collection.RETIRED_HEADER.join('\n') + '\n';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = path.join(ROOT, '.claude', 'hooks', 'pre-push-land-preflight.sh');
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
};
const tmps = [];
test.after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

function sh(cwd, cmd) {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env: ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
  return r.stdout.trim();
}
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'land-preflight-'));
  tmps.push(d);
  return d;
}
function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}
/** repo with main: f.txt (5 lines) and g.txt; returns dir. */
function baseRepo() {
  const d = tmp();
  sh(d, 'git init -q -b main . && git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false');
  write(d, 'f.txt', 'a\nb\nc\nd\ne\n');
  write(d, 'g.txt', 'one\n');
  sh(d, 'git add -A && git commit -qm init');
  return d;
}
/** What the real land step does: plain `git rebase main` via land-rebase.sh in a throwaway clone. */
function realLandRebase(dir, tip) {
  const c = tmp();
  const sha = sh(dir, `git rev-parse ${tip}`).trim();
  sh(c, `git clone -q "${dir}" . && git checkout -q --detach ${sha}`);
  const r = spawnSync('bash', [path.join(ROOT, 'scripts/lib/land-rebase.sh'), 'origin/main', 'test'], { cwd: c, env: ENV, encoding: 'utf8' });
  return r.status === 0 ? 'clean' : 'conflict';
}
function assertParity(dir, tip) {
  const p = previewRebase({ base: 'main', tip, cwd: dir });
  assert.equal(p.status, realLandRebase(dir, tip), `preview ${JSON.stringify(p)} disagrees with land-rebase.sh`);
  return p;
}

// ── push command parsing ───────────────────────────────────────────────────
test('parser: land push forms are recognised with their source', () => {
  const cases = [
    ['git push origin HEAD:refs/heads/land/x', 'HEAD', 'land/x'],
    ['git push origin HEAD:land/x', 'HEAD', 'land/x'],
    ['git push -u origin land/x', 'land/x', 'land/x'],
    ['git push -q -o ci.skip origin "HEAD:refs/heads/land/x" 2>&1 | tail -3', 'HEAD', 'land/x'],
    ['/usr/bin/git push origin abc123:land/x', 'abc123', 'land/x'],
    ['git push origin +HEAD:land/x', 'HEAD', 'land/x'],
  ];
  for (const [cmd, src, dst] of cases) {
    const t = landPushTargets(cmd);
    assert.equal(t.length, 1, cmd);
    assert.equal(t[0].src, src, cmd);
    assert.equal(t[0].dst, dst, cmd);
    assert.equal(t[0].push.remote, 'origin', cmd);
  }
});

test('parser: mentions of a land push are not pushes; deletes and non-land pushes are ignored', () => {
  for (const cmd of [
    'git commit -m "then git push origin HEAD:refs/heads/land/x"',
    'echo git push origin HEAD:land/x',
    "grep -n 'git push origin HEAD:refs/heads/land/' .claude/CLOUD.md",
    'cat > f <<EOF\ngit push origin HEAD:land/x\nEOF',
    'ls # git push origin HEAD:land/x',
    'git push origin --delete land/x',
    'git push origin :refs/heads/land/x',
    'git push origin HEAD:refs/heads/feature',
    'git push -u origin worktree-foo',
    'git log --oneline',
  ]) {
    assert.deepEqual(landPushTargets(cmd), [], cmd);
  }
});

test('parser: directory context, multiple refspecs and earlier HEAD moves', () => {
  const [p1] = parsePushCommand('cd /w/one && git push origin HEAD:land/a');
  assert.equal(p1.cdDir, '/w/one');
  const [p2] = parsePushCommand('git -C ../wt -c push.default=simple push origin HEAD:land/a');
  assert.deepEqual(p2.gitC, ['../wt']);
  assert.equal(landPushTargets('git push origin HEAD:land/a main:land/b').length, 2);
  assert.equal(parsePushCommand('git add -A && git commit -qm x && git push origin HEAD:land/a')[0].headMovedBefore, true);
  assert.equal(parsePushCommand('git status && git push origin HEAD:land/a')[0].headMovedBefore, false);
  // BRO-7150: tipMovedBefore = an earlier command creates the commit being pushed.
  for (const c of ['git commit -qm x && git push origin HEAD:land/a', 'git merge --no-edit origin/main && git push origin HEAD:land/a',
    'git -C wt cherry-pick abc; git push origin HEAD:land/a', 'git rebase origin/main && git push origin HEAD:land/a', 'git revert --no-edit abc && git push origin HEAD:land/a']) {
    assert.equal(parsePushCommand(c)[0].tipMovedBefore, true, c);
  }
  for (const c of ['git stash list && git push origin HEAD:land/a', 'git checkout -- f.txt && git push origin HEAD:land/a', 'git pull && git push origin HEAD:land/a',
    'git switch feat && git push origin HEAD:land/a', 'git reset --hard origin/x && git push origin HEAD:land/a', 'git merge --abort; git push origin HEAD:land/a',
    'git push origin HEAD:land/a && git commit -qm x']) {
    assert.equal(parsePushCommand(c)[0].tipMovedBefore, false, c);
  }
});

// ── rebase preview, each verdict checked against the real land-rebase.sh ───
test('preview: a linear branch rebases clean', () => {
  const d = baseRepo();
  sh(d, 'git checkout -qb feat && echo two >> g.txt && git commit -qam feat && git checkout -q main && echo z > h.txt && git add h.txt && git commit -qm main2');
  assert.equal(assertParity(d, 'feat').status, 'clean');
});

test('preview: a conflict resolved inside a merge of main comes back (the BRO-4558 refusal)', () => {
  const d = baseRepo();
  sh(d, 'git checkout -qb feat && perl -pi -e "s/^c$/FEAT/" f.txt && git commit -qam feat-edit');
  sh(d, 'git checkout -q main && perl -pi -e "s/^c$/MAIN/" f.txt && git commit -qam main-edit');
  sh(d, 'git checkout -q feat && (git merge -q main || true) && printf "a\\nb\\nBOTH\\nd\\ne\\n" > f.txt && git add f.txt && git commit -qm "merge main, resolved"');
  const p = assertParity(d, 'feat');
  assert.equal(p.status, 'conflict');
  assert.match(p.commit, /feat-edit/);
  assert.deepEqual(p.files, ['f.txt']);
  assert.match(blockMessage({ target: 'land/feat', rebase: p, base: 'origin/main' }), /conflicts at commit ".*feat-edit" in f\.txt[\s\S]*reset --soft origin\/main[\s\S]*not a land refusal/);
  // The squash rewrites history: when the old ref already exists, the message must route it to a NEW ref (force-push is refused).
  assert.match(blockMessage({ target: 'land/feat', rebase: p, base: 'origin/main' }), /already exists on origin[\s\S]*NEW ref such as land\/feat-2[\s\S]*never force-push/);
});

test('preview: a clean merge of main (no false positive)', () => {
  const d = baseRepo();
  sh(d, 'git checkout -qb feat && echo two >> g.txt && git commit -qam feat');
  sh(d, 'git checkout -q main && perl -pi -e "s/^c$/MAIN/" f.txt && git commit -qam main-edit');
  sh(d, 'git checkout -q feat && git merge -q --no-edit main && echo three >> g.txt && git commit -qam after-merge');
  assert.equal(assertParity(d, 'feat').status, 'clean');
});

test('preview: commits already on main are dropped, not replayed; tip == main is clean', () => {
  const d = baseRepo();
  sh(d, 'git checkout -qb feat && perl -pi -e "s/^c$/X/" f.txt && git commit -qam dup && echo n >> g.txt && git commit -qam own');
  sh(d, 'git checkout -q main && git cherry-pick feat~1 >/dev/null && perl -pi -e "s/^X$/Y/" f.txt && git commit -qam later');
  assert.equal(assertParity(d, 'feat').status, 'clean');
  assert.equal(previewRebase({ base: 'main', tip: 'main', cwd: d }).status, 'clean');
});

test('preview: no shared history (shallow boundary) is a skip, never a block', () => {
  const d = baseRepo();
  sh(d, 'git checkout -q --orphan other && git rm -rqf . && echo x > x.txt && git add x.txt && git commit -qm other');
  const p = previewRebase({ base: 'main', tip: 'other', cwd: d });
  assert.equal(p.status, 'skip');
  assert.match(p.reason, /merge-base/);
  assert.equal(previewRebase({ base: 'main', tip: 'nope', cwd: d }).status, 'skip');
});

// ── test registration (branch-scoped) ──────────────────────────────────────
function auditRepo({ collector = false } = {}) {
  const d = baseRepo();
  // BRO-2483: a tree carrying the collector reads its node batch from it.
  if (collector) write(d, 'scripts/lib/unit-test-collection.js', fs.readFileSync(path.join(ROOT, 'scripts/lib/unit-test-collection.js'), 'utf8'));
  // ci-test-coverage.js + bash-integration-test-list.js: the audit's coverage rule (BRO-2778).
  for (const f of ['scripts/audit-orphan-tests.js', 'scripts/lib/orphan-test-gate.js', 'scripts/lib/recheck-probe-guard.js', 'scripts/lib/test-manifest.js', 'scripts/lib/ci-test-coverage.js', 'scripts/lib/bash-integration-test-list.js', 'scripts/lib/workflow-glob-guard.js', 'scripts/lib/scan-alert-ledger-gaps.js']) {
    write(d, f, fs.readFileSync(path.join(ROOT, f), 'utf8'));
  }
  write(d, '.github/workflows/test.yml', 'name: t\n');
  // Keep the real audit and its dependency chain in this isolated repo. Inert
  // workflows satisfy its inventory floor without registering any tests.
  for (let i = 1; i < MIN_EXPECTED_WORKFLOWS; i++) {
    write(d, `.github/workflows/padding-${i}.yml`, 'jobs: {}\n');
  }
  write(d, '.gitattributes', 'tests/unit-test-manifest.txt merge=union\n'); // as in the real repo
  write(d, 'scripts/tests/.gitkeep', ''); // the audit scans this dir unconditionally
  write(d, 'tests/unit/old.test.mjs', '');
  write(d, 'tests/unit/gone.test.mjs', '');
  // A collector tree carries the RETIRED header (BRO-2483); its list lines are ignored.
  write(d, 'tests/unit-test-manifest.txt', `${collector ? HEADER : ''}tests/unit/gone.test.mjs\ntests/unit/old.test.mjs\n`);
  write(d, 'tests/unit/preexisting-orphan.test.mjs', ''); // someone else's red, already on main
  sh(d, 'git add -A && git commit -qm tests && git checkout -qb feat');
  return d;
}

test('tests: a new unregistered test and a deleted-but-listed test block; a pre-existing orphan does not', () => {
  const d = auditRepo();
  write(d, 'tests/unit/new.test.mjs', '');
  sh(d, 'git rm -q tests/unit/gone.test.mjs && git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'fail');
  assert.equal(r.problems.length, 2, r.problems.join('\n'));
  assert.match(r.problems.join('\n'), /tests\/unit\/new\.test\.mjs runs in no CI job/);
  assert.match(r.problems.join('\n'), /still lists tests\/unit\/gone\.test\.mjs/);
  assert.doesNotMatch(r.problems.join('\n'), /preexisting-orphan/);
});

test('tests: registering both fixes it; a branch with no test changes is clean', () => {
  const d = auditRepo();
  write(d, 'tests/unit/new.test.mjs', '');
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/new.test.mjs\ntests/unit/old.test.mjs\n');
  sh(d, 'git rm -q tests/unit/gone.test.mjs && git add -A && git commit -qm feat');
  assert.equal(checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d }).status, 'clean');
  const e = auditRepo();
  sh(e, 'echo x >> g.txt && git commit -qam feat');
  assert.equal(checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: e }).status, 'clean');
});

// ── BRO-2483: collector tree — no registration step, manifest edits only warn ──
test('tests (collector tree): a new tests/unit file needs no registration; a tombstone line for a deleted file is not a problem', () => {
  const d = auditRepo({ collector: true });
  write(d, 'tests/unit/new.test.mjs', '');
  sh(d, 'git rm -q tests/unit/gone.test.mjs && git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'clean', (r.problems || []).join('\n'));
});

test('tests (collector tree): a default-excluded scripts/verify-* probe with no run: step or exemption still blocks', () => {
  const d = auditRepo({ collector: true });
  write(d, 'scripts/verify-something-live.test.mjs', '');
  sh(d, 'git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'fail');
  assert.match(r.problems.join('\n'), /verify-something-live\.test\.mjs runs in no CI job: scripts\/lib\/unit-test-collection\.js does not collect it/);
});

test('collector tree: any edit to the retired manifest only WARNS ("ignored: nothing reads this file"), never blocks', async () => {
  const { judgeLand, retiredManifestWarnings } = await import('../../scripts/lib/land-preflight.mjs');
  const d = auditRepo({ collector: true });
  // The old habit: register a new test with an (unsorted) list line.
  write(d, 'tests/unit-test-manifest.txt', `${HEADER}tests/unit/gone.test.mjs\ntests/unit/old.test.mjs\ntests/unit/aaa-new.test.mjs\n`);
  write(d, 'tests/unit/aaa-new.test.mjs', '');
  sh(d, 'git add -A && git commit -qm "old habit: register in the manifest"');
  const w = retiredManifestWarnings({ base: 'main', src: 'HEAD', cwd: d });
  assert.equal(w.length, 1);
  assert.match(w[0], /tests\/unit-test-manifest\.txt is retired \(BRO-2483\): this edit is ignored: nothing reads this file; new tests need no registration/);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false });
  assert.equal(v.decision, 'allow', v.message);
  assert.deepEqual(v.warnings, w);
  assert.equal(v.detail.tests.status, 'clean', JSON.stringify(v.detail.tests));
  assert.equal(v.detail.manifests.status, 'pass', JSON.stringify(v.detail.manifests));
  // The CLI prints the warning and still exits 0.
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts/lib/land-preflight.mjs'), '--tip', 'HEAD', '--base', 'main', '--no-fetch', '--cwd', d], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stderr, /land preflight warning: tests\/unit-test-manifest\.txt is retired/);
  // Without the collector (a pre-BRO-2483 tree) the same edit warns nothing.
  const e = auditRepo();
  write(e, 'tests/unit-test-manifest.txt', 'tests/unit/gone.test.mjs\ntests/unit/new.test.mjs\ntests/unit/old.test.mjs\n');
  write(e, 'tests/unit/new.test.mjs', '');
  sh(e, 'git add -A && git commit -qm feat');
  assert.deepEqual(retiredManifestWarnings({ base: 'main', src: 'HEAD', cwd: e }), []);
});

// A branch cut BEFORE BRO-2483, judged after main gained the collector: the
// advice must describe the tree that will land, never "edit the manifest".
function predatingBranch() {
  const d = auditRepo(); // pre-BRO-2483 tree, on branch feat
  sh(d, 'git checkout -q main');
  write(d, 'scripts/lib/unit-test-collection.js', fs.readFileSync(path.join(ROOT, 'scripts/lib/unit-test-collection.js'), 'utf8'));
  write(d, 'tests/unit-test-manifest.txt', `${HEADER}tests/unit/gone.test.mjs\ntests/unit/old.test.mjs\n`); // header prepended, list frozen
  sh(d, 'git add -A && git commit -qm "BRO-2483 lands on main" && git checkout -q feat');
  return d;
}

test('predating branch: a new test with no manifest edit is clean, with "merge origin/main first" advice, never "edit the manifest"', async () => {
  const { judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const d = predatingBranch();
  write(d, 'tests/unit/new.test.mjs', '');
  sh(d, 'git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'clean', JSON.stringify(r));
  assert.match(r.warnings.join('\n'), /this branch predates BRO-2483: merge origin\/main first|this branch predates BRO-2483 \(main collects/);
  assert.match(r.warnings.join('\n'), /do not edit it; new tests need no registration/);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false });
  assert.equal(v.decision, 'allow', v.message);
  assert.doesNotMatch(JSON.stringify(v), /add it to tests\/unit-test-manifest/);
});

test('predating branch: editing the old manifest only warns; the land rebase is clean and keeps the header on top', async () => {
  const { judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const d = predatingBranch();
  write(d, 'tests/unit/new.test.mjs', '');
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/gone.test.mjs\ntests/unit/new.test.mjs\ntests/unit/old.test.mjs\n');
  sh(d, 'git add -A && git commit -qm "register the old way"');
  const p = previewRebase({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(p.status, 'clean', JSON.stringify(p));
  const merged = sh(d, `git show ${p.tip}:tests/unit-test-manifest.txt`);
  assert.ok(collection.hasRetiredHeader(merged), 'the union merge keeps the RETIRED header on top');
  assert.match(merged, /tests\/unit\/new\.test\.mjs/, 'the in-flight line merges into the ignored list');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d, landedTip: p.tip });
  assert.equal(r.status, 'clean', JSON.stringify(r));
  assert.match(r.warnings.join('\n'), /this branch predates BRO-2483/);
  assert.match(r.warnings.join('\n'), /edit to tests\/unit-test-manifest\.txt is ignored: nothing reads that file/);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false });
  assert.equal(v.decision, 'allow', v.message);
  assert.equal(v.detail.manifests.status, 'pass', JSON.stringify(v.detail.manifests));
  assert.doesNotMatch(JSON.stringify(v), /add it to tests\/unit-test-manifest/);
});

test('predating branch: the landed tree is still judged — a deleted file left in its tsx manifest blocks', () => {
  const d = auditRepo();
  sh(d, 'git checkout -q main');
  write(d, 'scripts/lib/unit-test-collection.js', fs.readFileSync(path.join(ROOT, 'scripts/lib/unit-test-collection.js'), 'utf8'));
  write(d, 'tests/unit-test-manifest.txt', `${HEADER}tests/unit/gone.test.mjs\ntests/unit/old.test.mjs\n`);
  write(d, 'tests/unit-test-manifest-tsx.txt', 'tests/unit/old.test.mjs\n'); // only main's tree lists it
  sh(d, 'git add -A && git commit -qm "BRO-2483 lands on main" && git checkout -q feat');
  sh(d, 'git rm -q tests/unit/old.test.mjs && git commit -qm "drop old"');
  const p = previewRebase({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(p.status, 'clean');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d, landedTip: p.tip });
  assert.equal(r.status, 'fail', JSON.stringify(r));
  assert.match(r.problems.join('\n'), /tests\/unit-test-manifest-tsx\.txt still lists tests\/unit\/old\.test\.mjs/);
  assert.match(r.warnings.join('\n'), /this branch predates BRO-2483/);
});

test('collector tree: deleting a file still named in EXCLUDED blocks (stale-list check against the deleted set)', () => {
  const d = auditRepo({ collector: true });
  const excludedRel = 'tests/unit/dmarc-deliverability.test.mjs'; // a real EXCLUDED entry
  sh(d, 'git checkout -q main');
  write(d, excludedRel, '');
  sh(d, 'git add -A && git commit -qm "add excluded test" && git checkout -q feat && git merge -q main');
  sh(d, `git rm -q ${excludedRel} && git commit -qm "delete it"`);
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'fail', JSON.stringify(r));
  assert.match(r.problems.join('\n'), /unit-test-collection\.js EXCLUDED still lists tests\/unit\/dmarc-deliverability\.test\.mjs, which this branch deletes/);
});

test('collector edit: tests it newly drops from the node batch block unless EXCLUDED with a reason or run by a workflow step', () => {
  const COL = 'scripts/lib/unit-test-collection.js';
  const d = auditRepo({ collector: true });
  const src = fs.readFileSync(path.join(d, COL), 'utf8');
  assert.ok(src.includes("const NODE_TEST_DIRS = ['tests/unit', "));
  write(d, COL, src.replace("const NODE_TEST_DIRS = ['tests/unit', ", 'const NODE_TEST_DIRS = ['));
  write(d, 'scripts/kept.test.mjs', ''); // keeps the collection non-empty (an empty one is a COLLECTOR FAILURE)
  sh(d, 'git add -A && git commit -qm "stop collecting tests/unit"');
  let r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'fail', JSON.stringify(r));
  const text = r.problems.join('\n');
  assert.match(text, /tests\/unit\/old\.test\.mjs no longer runs in the node batch after this edit/);
  // The audit judges the newly excluded files too, even though the push never touched them.
  assert.match(text, /tests\/unit\/old\.test\.mjs runs in no CI job/);

  // Excluding ONE file with a reason and giving it a run: step is fine.
  const e = auditRepo({ collector: true });
  const esrc = fs.readFileSync(path.join(e, COL), 'utf8');
  write(e, COL, esrc.replace('const EXCLUDED = new Map([\n', "const EXCLUDED = new Map([\n  ['tests/unit/old.test.mjs', 'runs at its own step'],\n"));
  write(e, '.github/workflows/test.yml', 'name: t\njobs:\n  t:\n    steps:\n      - name: old\n        run: node --test tests/unit/old.test.mjs\n');
  sh(e, 'git commit -qam "exclude old, run it at its own step"');
  r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: e });
  assert.equal(r.status, 'clean', JSON.stringify(r));
  // ...but without the run: step it runs nowhere, and the scoped audit blocks it.
  write(e, '.github/workflows/test.yml', 'name: t\n');
  sh(e, 'git commit -qam "lose the step"');
  r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: e });
  assert.equal(r.status, 'fail', JSON.stringify(r));
  assert.match(r.problems.join('\n'), /tests\/unit\/old\.test\.mjs runs in no CI job/);
});

// ── hook, end to end, pushing from a git worktree like a real session ──────
function landFixture() {
  const origin = tmp();
  // receive-pack runs auto-maintenance in the bare origin; global config is nulled here (BRO-4749).
  sh(origin, 'git init -q --bare -b main . && git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false && git config receive.autogc false');
  const d = baseRepo();
  sh(d, `git remote add origin "${origin}" && git push -q origin main`);
  const wt = path.join(d, '.claude', 'worktrees', 'w');
  sh(d, `git worktree add -q -b feat "${wt}" main`);
  sh(wt, 'perl -pi -e "s/^c$/FEAT/" f.txt && git commit -qam feat-edit');
  sh(d, 'perl -pi -e "s/^c$/MAIN/" f.txt && git commit -qam main-edit && git push -q origin main');
  sh(wt, 'git fetch -q origin && (git merge -q origin/main || true) && printf "a\\nb\\nBOTH\\nd\\ne\\n" > f.txt && git add f.txt && git commit -qm resolved');
  return { d, wt };
}
function hook(command, cwd, extraEnv = {}) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  return spawnSyncStdinFile('bash', [HOOK], { input, cwd, env: { ...ENV, ...extraEnv }, encoding: 'utf8' });
}

test('hook: blocks a conflicting land push from a worktree, allows others, honours the bypass, logs', () => {
  const { d, wt } = landFixture();
  const blocked = hook('git push origin HEAD:refs/heads/land/feat', wt);
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stderr, /LAND PREFLIGHT[\s\S]*feat-edit[\s\S]*f\.txt/);
  assert.equal(hook('git push -u origin feat', wt).status, 0);
  assert.equal(hook('git commit -m "x" && git push origin HEAD:land/feat', wt).status, 2, 'a commit first: refused before it runs (BRO-7150)');
  assert.equal(hook('git pull && git push origin HEAD:land/feat', wt).status, 0, 'HEAD moves to an existing commit first: skip');
  assert.equal(hook('git push origin HEAD:land/feat  # NO-LAND-PREFLIGHT: verified by hand, rebase is fine', wt).status, 0);
  assert.equal(hook('git push origin HEAD:land/feat', wt, { LAND_PREFLIGHT_DISABLE: '1' }).status, 0);
  // cwd elsewhere, push dir via cd: still judged against the worktree
  assert.equal(hook(`cd "${wt}" && git push origin HEAD:land/feat`, os.tmpdir()).status, 2);
  const log = fs.readFileSync(path.join(d, '.claude', 'land-preflight.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(log.some((e) => e.event === 'block' && e.target === 'land/feat'));
  assert.ok(log.some((e) => e.event === 'bypass'));
  assert.ok(log.some((e) => e.event === 'skip'));
});

test('hook: a squashed branch passes; a non-repo cwd and garbage input fail open', () => {
  const { wt } = landFixture();
  sh(wt, 'git reset -q --soft origin/main && git commit -qm squashed');
  const r = hook('git push origin HEAD:refs/heads/land/feat', wt);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(hook('git push origin HEAD:land/x', os.tmpdir()).status, 0);
  const g = spawnSyncStdinFile('bash', [HOOK], { input: 'not json push land/', env: ENV, encoding: 'utf8' });
  assert.equal(g.status, 0);
  assert.equal(runHook({ command: 'git status', cwd: wt }).decision, 'skip');
});

// These assert the skip-ci parser alone, so the BRO-7150 commit-first refusal is switched off for them.
const ADVISORY = { ...process.env, LAND_PREFLIGHT_HEAD_MOVED_ADVISORY: '1' };
test('hook: a CI-skip-marked tip blocks (land.yml would never start); the CLI the Mac lander uses does not (BRO-7353)', () => {
  const { wt } = landFixture();
  sh(wt, 'git reset -q --soft origin/main && git commit -qm "data: cost row [skip ci]"');
  const marked = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt });
  assert.equal(marked.decision, 'block', JSON.stringify(marked));
  assert.match(marked.message, /CI-skip marker/);
  assert.match(marked.message, /--allow-empty/);
  // The Mac lander runs the CLI on the raw tip and adds its own trigger commit afterwards: must not exit 3.
  const cli = spawnSync('node', [path.join(ROOT, 'scripts/lib/land-preflight.mjs'), '--cwd', wt, '--tip', 'HEAD', '--base', 'origin/main', '--target', 'land/feat', '--no-fetch', '--no-tests'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  // The documented fix clears it.
  sh(wt, 'git commit -q --allow-empty -m "chore(land): trigger land.yml"');
  const fixed = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt });
  assert.equal(fixed.results[0].detail.skipCi.status, 'pass');
  // Same-command commit with a marker, which the HEAD-moves skip would otherwise wave through.
  const same = runHook({ command: 'git commit -qm "audit: refresh [ci skip]" && git push origin HEAD:land/feat', cwd: wt });
  assert.equal(same.decision, 'block');
  assert.match(same.message, /the commit this command makes/);
  assert.doesNotMatch(same.message, /run the same push again/, 'same-command advice must not loop');
  assert.equal(runHook({ command: `git commit -qm "x [skip actions]" && git -C "${wt}" push origin HEAD:land/feat`, cwd: wt }).decision, 'block', 'git -C push');
  // Fails with a bare /git\s+push/ split: the -C push is not found, so the marker after it was read as the commit's.
  assert.equal(runHook({ command: `git commit -qm "plain" && git -C "${wt}" push origin HEAD:land/feat && echo "[skip ci]"`, cwd: wt, env: ADVISORY }).decision, 'skip', 'git -C push, marker after');
  assert.equal(runHook({ command: `git commit -qm "plain" && git -C '${wt}' push origin HEAD:land/feat && echo "[skip ci]"`, cwd: wt, env: ADVISORY }).decision, 'skip', 'quoted -C path');
  assert.equal(runHook({ command: 'git commit -qm "plain" && git push origin HEAD:land/feat && echo "[skip ci]"', cwd: wt, env: ADVISORY }).decision, 'skip', 'marker after the push is not the commit');
  // Non-HEAD source ref with a marked tip is judged on that ref.
  sh(wt, 'git branch -f marked HEAD && git checkout -q marked && git commit -q --allow-empty -m "y [no ci]" && git checkout -q feat');
  assert.equal(runHook({ command: 'git push origin marked:refs/heads/land/feat', cwd: wt }).decision, 'block');
  assert.equal(runHook({ command: 'git commit -qm "plain" && git push origin HEAD:land/feat', cwd: wt, env: ADVISORY }).decision, 'skip');
  assert.notEqual(runHook({ command: 'git commit -qm "x [skip ci]" && git push origin HEAD:land/feat  # NO-LAND-PREFLIGHT: verified marker is intended here', cwd: wt }).decision, 'block');
});

test('tests: an audit that crashes (exit 1, no JSON) skips instead of blocking with garbage', () => {
  const d = auditRepo();
  write(d, 'scripts/audit-orphan-tests.js', "throw new Error('boom');\n");
  write(d, 'tests/unit/new.test.mjs', '');
  sh(d, 'git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'skip', JSON.stringify(r));
});

test('parser: pushes into a repo the parser cannot locate are marked dirUnknown; -df is a delete; subshell cd is scoped', () => {
  const one = (c) => parsePushCommand(c)[0];
  for (const c of [
    'pushd ../app && git push origin HEAD:land/x',
    'git --git-dir=../app/.git push origin HEAD:land/x',
    'git --work-tree ../app push origin HEAD:land/x',
    'GIT_DIR=../app/.git git push origin HEAD:land/x',
    'cd && git push origin HEAD:land/x',
    'cd ~/app && git push origin HEAD:land/x',
    'cd "$REPO" && git push origin HEAD:land/x',
  ]) assert.equal(one(c).dirUnknown, true, c);
  assert.equal(one('cd /abs/repo && git push origin HEAD:land/x').dirUnknown, false);
  assert.equal(one('cd /abs/repo && git push origin HEAD:land/x').cdDir, '/abs/repo');
  assert.equal(one('(cd /elsewhere && make) && git push origin HEAD:land/x').cdDir, null, 'subshell cd does not leak');
  assert.deepEqual(landPushTargets('git push -df origin land/x'), []);
  assert.deepEqual(landPushTargets('git push -fd origin land/x'), []);
  assert.equal(landPushTargets('git push -f origin HEAD:land/x').length, 1);
});

test('hook: an unknown push dir or a non-origin remote is a skip, never judged against the session cwd', () => {
  const { wt } = landFixture(); // wt conflicts with main, so judging it would block
  assert.equal(runHook({ command: 'pushd /tmp && git push origin HEAD:land/feat', cwd: wt }).decision, 'skip');
  assert.equal(runHook({ command: 'git --git-dir=/tmp/x/.git push origin HEAD:land/feat', cwd: wt }).decision, 'skip');
  assert.equal(runHook({ command: 'git push fork HEAD:land/feat', cwd: wt }).decision, 'skip');
  assert.equal(runHook({ command: 'git push origin HEAD:land/feat', cwd: wt }).decision, 'block', 'control');
});

test('hook: a commit and a land push in one command is refused before it runs (BRO-7150; was a BRO-7349 skip)', async () => {
  const { HEAD_MOVED_WARNING, HEAD_MOVED_BLOCK_MESSAGE } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture(); // wt conflicts with main, so judging it would block
  const v = runHook({ command: 'git commit -qm x && git push origin HEAD:land/feat', cwd: wt });
  assert.equal(v.decision, 'block');
  assert.equal(v.message, HEAD_MOVED_BLOCK_MESSAGE);
  assert.match(HEAD_MOVED_BLOCK_MESSAGE, /own command[\s\S]*NO-LAND-PREFLIGHT/);
  // kill switch restores the old warning-only skip
  const adv = runHook({ command: 'git commit -qm x && git push origin HEAD:land/feat', cwd: wt, env: { ...process.env, LAND_PREFLIGHT_HEAD_MOVED_ADVISORY: '1' } });
  assert.equal(adv.decision, 'skip');
  assert.deepEqual(adv.warnings, [HEAD_MOVED_WARNING]);
  // the bypass comment still works in the compound shape
  assert.equal(runHook({ command: 'git commit -qm x && git push origin HEAD:land/feat  # NO-LAND-PREFLIGHT: rebase verified by hand just now', cwd: wt }).decision, 'allow');
  // HEAD moves to an existing commit: still the advisory skip, never a block
  for (const c of ['git stash list && git push origin HEAD:land/feat', 'git checkout -- f.txt && git push origin HEAD:land/feat', 'git pull && git push origin HEAD:land/feat']) {
    const r = runHook({ command: c, cwd: wt });
    assert.equal(r.decision, 'skip', c);
    assert.deepEqual(r.warnings, [HEAD_MOVED_WARNING], c);
  }
  assert.match(HEAD_MOVED_WARNING, /NOT checked/);
  assert.deepEqual(runHook({ command: 'git status && git push origin HEAD:land/feat', cwd: wt }).warnings.filter((w) => w === HEAD_MOVED_WARNING), [], 'control: no HEAD move, no such warning');
});

test('tests: manifest problems the audit reports (unsorted manifest) block too', () => {
  const d = auditRepo();
  write(d, 'tests/unit/new.test.mjs', '');
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/old.test.mjs\ntests/unit/new.test.mjs\ntests/unit/gone.test.mjs\n');
  sh(d, 'git add -A && git commit -qm feat');
  const r = checkTestRegistration({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(r.status, 'fail', JSON.stringify(r));
  assert.match(r.problems.join('\n'), /unit-test-manifest\.txt: .*test-manifest\.js --fix/);
});

test('cli: a block exits 3 (distinct from a load crash, which exits 1)', () => {
  const { wt } = landFixture();
  const r = spawnSync('node', [path.join(ROOT, 'scripts/lib/land-preflight.mjs'), '--cwd', wt, '--tip', 'HEAD', '--base', 'origin/main', '--no-fetch', '--no-tests'], { env: ENV, encoding: 'utf8' });
  assert.equal(r.status, 3, r.stderr);
  sh(wt, 'git reset -q --soft origin/main && git commit -qm squashed');
  const c = spawnSync('node', [path.join(ROOT, 'scripts/lib/land-preflight.mjs'), '--cwd', wt, '--tip', 'HEAD', '--base', 'origin/main', '--no-fetch', '--no-tests'], { env: ENV, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
});

test('hook wrapper: runs (and still blocks) with no `timeout` on PATH, like stock macOS', () => {
  const { wt } = landFixture();
  const bin = tmp();
  for (const b of ['node', 'git', 'bash', 'cat', 'dirname']) {
    const p = spawnSync('bash', ['-c', `command -v ${b}`], { encoding: 'utf8' }).stdout.trim();
    fs.symlinkSync(p, path.join(bin, b));
  }
  const r = hook('git push origin HEAD:refs/heads/land/feat', wt, { PATH: bin });
  assert.equal(r.status, 2, r.stderr);
});

test('bot-owned rewrite: a squash over a failed merge (reverting main\'s bot data) blocks; a small data edit does not (BRO-4956)', async () => {
  const { checkBotOwnedRewrite, judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  // main gains 12 bot-owned files after the branch point
  sh(d, 'git checkout -qb feat main~0 && git checkout -q main');
  for (let i = 0; i < 12; i++) write(d, `data/audit/a${i}.json`, `{"v":${i}}\n`);
  sh(d, 'git add -A && git commit -qm bots');
  // the broken squash: tree of the old branch point committed on top of main
  sh(d, 'git checkout -q feat && echo fix >> g.txt && git commit -qam fix && git reset -q --soft main && git commit -qm squash');
  const bad = checkBotOwnedRewrite({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(bad.status, 'fail');
  assert.equal(bad.count, 12);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'block');
  // BRO-5086: the stale-tree check names the older main state; it supersedes the bot-owned recipe.
  assert.match(v.message, /reverts 12 of the 13 files it changes to an older main state/);
  // a deliberate edit of one audit file is fine
  sh(d, 'git checkout -qB ok main && echo \'{"v":99}\' > data/audit/a1.json && git commit -qam one');
  assert.equal(checkBotOwnedRewrite({ base: 'main', tip: 'HEAD', cwd: d }).status, 'pass');
});

// BRO-5086: the general stale-tree squash. main gains edits to ordinary files
// after the branch point; `git reset --soft main` without merging first makes
// one commit that reverts them all. Bot-owned paths are not involved, so only
// checkStaleRevert can see it.
function staleSquashRepo() {
  const d = baseRepo();
  for (let i = 0; i < 4; i++) write(d, `src/m${i}.ts`, `export const v = 0;\n`);
  sh(d, 'git add -A && git commit -qm "more files"');
  sh(d, 'git branch feat');
  for (let i = 0; i < 4; i++) write(d, `src/m${i}.ts`, `export const v = ${i + 1};\n`);
  write(d, 'src/new.ts', 'export {};\n');
  sh(d, 'git add -A && git commit -qm "main moves on"');
  return d;
}

test('stale-tree squash: reverting main\'s newer edits to ordinary files blocks (BRO-5086)', async () => {
  const { judgeLand, checkStaleRevert } = await import('../../scripts/lib/land-preflight.mjs');
  const d = staleSquashRepo();
  sh(d, 'git checkout -q feat && echo fix >> g.txt && git commit -qam fix && git reset -q --soft main && git commit -qm squash');
  const s = checkStaleRevert({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(s.status, 'fail', JSON.stringify(s));
  assert.equal(s.count, 5); // 4 edits + 1 add reverted; g.txt is the branch's own change
  assert.equal(s.of, 6);
  assert.match(s.matches, /more files/);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'block');
  assert.match(v.message, /reverts 5 of the 6 files/);
  assert.match(v.message, /merging origin\/main/);
});

test('stale-tree check passes a correct squash, a branch merely behind main, and a branch deleting old files (BRO-5086)', async () => {
  const { judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const d = staleSquashRepo();
  // behind main, unmerged: land rebases it, so nothing is reverted
  sh(d, 'git checkout -q feat && echo fix >> g.txt && git commit -qam fix');
  let v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'allow', v.message);
  assert.equal(v.detail.staleRevert.status, 'pass');
  // the right squash: merge main first
  sh(d, 'git merge -q --no-edit main && git reset -q --soft main && git commit -qm squash');
  v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'allow', v.message);
  // deleting files that have existed for a while is not a revert
  sh(d, 'git checkout -qB del main && git rm -q src/m0.ts src/m1.ts src/m2.ts src/m3.ts f.txt && git commit -qm "delete old files"');
  v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'allow', v.message);
});

// BRO-7078: the same checks run server-side in land.yml (advisory), because a
// session without the pre-push hook pushed a 112-file stale tree to land/**.
test('ci-stale mode: flags a stale-tree squash, passes an honest branch, never blocks (BRO-7078)', async () => {
  const { ciStaleTreeVerdict } = await import('../../scripts/lib/land-preflight.mjs');
  const d = staleSquashRepo();
  sh(d, 'git checkout -q feat && echo fix >> g.txt && git commit -qam fix');
  const honest = ciStaleTreeVerdict({ base: 'main', tip: 'HEAD', cwd: d });
  assert.equal(honest.status, 'pass', JSON.stringify(honest));
  sh(d, 'git reset -q --soft main && git commit -qm squash');
  // main moves on after the push: the branch is still judged as pushed (merge-base..tip)
  sh(d, 'git checkout -q main && echo later >> f.txt && git commit -qam later && git checkout -q feat');
  const stale = ciStaleTreeVerdict({ base: 'main', tip: 'feat', cwd: d });
  assert.equal(stale.status, 'fail', JSON.stringify(stale));
  assert.match(stale.lines[0], /stale-tree revert: 5 of the 6 files/);
  assert.match(stale.lines[0], /more files/);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts/lib/stale-tree-check.mjs'), '--ci-stale', '--base', 'main', '--tip', 'feat', '--cwd', d], { env: ENV, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^::warning::stale-tree revert/m);
  assert.match(cli.stdout, /^stale_tree=fail$/m);
  // an unrelated tip is a skip, not a crash
  const none = ciStaleTreeVerdict({ base: 'main', tip: 'no-such-ref', cwd: d });
  assert.equal(none.status, 'skip');
});

test('manifest left unsorted on the rebased tree blocks; a sorted one passes (BRO-5086)', async () => {
  const { judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/a.test.mjs\ntests/unit/m.test.mjs\n');
  sh(d, 'git add -A && git commit -qm manifest && git branch feat');
  sh(d, 'echo more >> g.txt && git commit -qam "main moves on"');
  sh(d, 'git checkout -q feat');
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/a.test.mjs\ntests/unit/m.test.mjs\ntests/unit/b.test.mjs\n');
  sh(d, 'git commit -qam "branch appends b"');
  let v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.detail.manifests.status, 'fail', JSON.stringify(v.detail.manifests));
  assert.equal(v.decision, 'block');
  assert.match(v.message, /unit-test-manifest\.txt is not sorted \(first out of place: tests\/unit\/m\.test\.mjs\) after the land rebase/);
  write(d, 'tests/unit-test-manifest.txt', 'tests/unit/a.test.mjs\ntests/unit/b.test.mjs\ntests/unit/m.test.mjs\n');
  sh(d, 'git commit -qam sort');
  v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.detail.manifests.status, 'pass');
  assert.equal(v.decision, 'allow', v.message);
});

// BRO-4909: a push touching .github/workflows runs the workflow lints and the
// DEPENDENCIES.md freshness check on the landing tree; others never pay for it.
test('workflow checks: run only when workflows change, block on exit 1, fail open on anything else (BRO-4909)', async () => {
  const { checkWorkflowChecks, judgeLand, blockMessage, WORKFLOW_CHECKS, WORKFLOW_PATH_RE } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  write(d, 'scripts/lint-workflow-guards.sh', '#!/bin/sh\n');
  write(d, 'scripts/audit-workflow-hygiene.js', '\n');
  write(d, 'scripts/generate-workflow-dependencies.js', '\n');
  write(d, 'scripts/audit-push-retry-budgets.js', '\n');
  write(d, 'tests/unit/audit-push-retry-budgets-residual.test.mjs', '\n');
  // BRO-5120: every listed check's file exists in the fixture, so the batch runs all of them
  for (const c of WORKFLOW_CHECKS) write(d, c.file || c.args[0], '\n');
  write(d, '.github/workflows/a.yml', 'name: a\n');
  sh(d, 'git add -A && git commit -qm wf && git checkout -qb feat');
  const calls = [];
  // The checks run as one concurrent bash batch; the stub plays that batch by
  // writing the <i>.rc / <i>.out files the script names (rc taken per check index).
  const stub = (rcs) => (cmd, args) => {
    calls.push(args[1]);
    const callNo = calls.length;
    const dirs = [...args[1].matchAll(/>"([^"]+)\/(\d+)\.out"/g)];
    for (const [, dir, i] of dirs) {
      fs.writeFileSync(path.join(dir, `${i}.out`), 'DEPENDENCIES.md is stale\n');
      fs.writeFileSync(path.join(dir, `${i}.rc`), `${typeof rcs === 'function' ? rcs(Number(i), callNo) : rcs}\n`);
    }
    return { status: 0 };
  };
  // unrelated change: nothing runs
  write(d, 'g2.txt', 'x\n');
  sh(d, 'git add -A && git commit -qm unrelated');
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(1) }).status, 'clean');
  assert.equal(calls.length, 0);
  // workflow change: all three checks run on the landing tree
  write(d, '.github/workflows/a.yml', 'name: b\n');
  sh(d, 'git commit -qam wfchange');
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(0) }).status, 'clean');
  assert.equal(calls.length, 1);
  for (const c of WORKFLOW_CHECKS) assert.ok(calls[0].includes(c.file || c.args[0]), `batch runs ${c.file || c.args[0]}`);
  // exit 1 blocks and the message names the fix
  // red on the landing tree, green on base: this branch broke it
  calls.length = 0;
  const bad = checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub((i, call) => (call === 1 ? 1 : 0)) });
  assert.equal(bad.status, 'fail');
  assert.equal(calls.length, 2, 'failed checks are re-run on base');
  // red on base too: not this branch's fault, never blocks
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(1) }).status, 'clean');
  // BRO-5833: the job-timeout budget gates are part of the batch
  assert.ok(WORKFLOW_CHECKS.some((c) => c.args.includes('--fail-on-job-timeout')) && WORKFLOW_CHECKS.some((c) => c.file === 'tests/unit/audit-push-retry-budgets-residual.test.mjs'));
  assert.ok(WORKFLOW_PATH_RE.test('scripts/lib/audit-push-retry-budgets.js'));
  assert.ok(WORKFLOW_PATH_RE.test('.github/actions/x/action.yml') && WORKFLOW_PATH_RE.test('scripts/lib/push-with-retry.sh'));
  assert.match(blockMessage({ target: 'land/x', base: 'main', workflows: bad }), /generate-workflow-dependencies\.js --check fails on the landing tree/);
  // BRO-7150: once base's land-rebase.sh regenerates DEPENDENCIES.md, a stale doc alone warns; other checks still block.
  const depsIdx = WORKFLOW_CHECKS.findIndex((c) => c.args[0] === 'scripts/generate-workflow-dependencies.js');
  const onlyDeps = (i, call) => (call === 1 && i === depsIdx ? 1 : 0);
  calls.length = 0;
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(onlyDeps) }).status, 'fail', 'base cannot regenerate yet: still blocks');
  sh(d, 'git checkout -q main');
  write(d, 'scripts/lib/land-rebase.sh', 'refresh_generated_docs() { :; }\n');
  sh(d, 'git add -A && git commit -qm helper && git checkout -q feat');
  calls.length = 0;
  const warned = checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(onlyDeps) });
  assert.equal(warned.status, 'clean');
  assert.match(warned.warnings.join('\n'), /regenerates it during the land/);
  calls.length = 0;
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub((i, call) => (call === 1 ? 1 : 0)) }).status, 'fail', 'the other checks still block');
  // a check that crashes (exit 2) or times out never blocks
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: stub(124) }).status, 'clean');
  assert.equal(checkWorkflowChecks({ base: 'main', tip: 'HEAD', cwd: d, run: () => ({ error: new Error('ETIMEDOUT'), status: null }) }).status, 'clean'); // no rc files written
  // judgeLand wires it in: a failing check blocks the land push
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false, seams: { checkWorkflowChecks: () => bad } });
  assert.equal(v.decision, 'block');
  assert.match(v.message, /Workflow checks \(CI would go red/);
});

// BRO-5520: two session plans over the action cap reached land.yml, which
// refused the first about 40 minutes later; the push hook now says so up front.
test('pending plans: a branch adding a pending bro-* plan over the cap blocks; within the cap, applied, numbered, or only on main does not (BRO-5520)', async () => {
  const { checkPendingPlans, judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const { MAX_PLAN_ACTIONS } = (await import('../../scripts/lib/pending-fix-limits.js')).default;
  const planJson = (n, status = 'pending') => JSON.stringify({
    issueNumber: 'bro-1', planId: 'p-1', status,
    plan: { actions: Array.from({ length: n }, () => ({ type: 'data-edit', file: 'shows.json', showId: 's', field: 'closingDate', oldValue: null, newValue: '2026-01-01' })) },
  }, null, 2) + '\n';
  const check = (extra = {}) => checkPendingPlans({ base: 'main', tip: 'HEAD', cwd: d, ...extra });
  const d = baseRepo();
  copyPendingPlanChecks(d);
  sh(d, 'git add scripts data && git commit -qm checker-fixture');
  // Already on main: land judges new failures only, so it is not this branch's to fix.
  write(d, 'data/pending-fixes/bro-0.json', planJson(MAX_PLAN_ACTIONS + 5));
  sh(d, 'git add -A && git commit -qm "plan on main" && git checkout -qb feat && echo two > g.txt && git commit -qam other');
  assert.equal(check().status, 'clean');
  // Numbered plans are the feedback pipeline's, outside the land test's scope.
  write(d, 'data/pending-fixes/925.json', planJson(MAX_PLAN_ACTIONS + 1));
  sh(d, 'git add -A && git commit -qm numbered');
  assert.equal(check().status, 'clean');
  write(d, 'data/pending-fixes/bro-1.json', planJson(MAX_PLAN_ACTIONS));
  sh(d, 'git add -A && git commit -qm plan');
  assert.equal(check().status, 'pass');
  const fits = sh(d, 'git rev-parse HEAD');
  write(d, 'data/pending-fixes/bro-1.json', planJson(MAX_PLAN_ACTIONS + 1));
  sh(d, 'git commit -qam bigger');
  const bad = check();
  assert.equal(bad.status, 'fail');
  assert.deepEqual(bad.problems, [`data/pending-fixes/bro-1.json: ${MAX_PLAN_ACTIONS + 1} actions (max ${MAX_PLAN_ACTIONS}); split it into bro-1-b.json with "afterPlan": "bro-1"`]);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false });
  assert.equal(v.decision, 'block');
  assert.match(v.message, /Pending data plans \(execute-approved-fix\.js refuses these at apply time/);
  assert.match(v.message, /split it into bro-1-b\.json/);
  // The plan is read from the tree land would apply when there is one.
  assert.equal(check({ landedTip: fits }).status, 'pass');
  // Only a CI run finishes a plan, and it commits to main: a branch adding one
  // already applied carries a local executor run, which CI would skip (BRO-5647).
  write(d, 'data/pending-fixes/bro-1.json', planJson(MAX_PLAN_ACTIONS + 1, 'applied'));
  sh(d, 'git commit -qam applied');
  const finished = check();
  assert.equal(finished.status, 'fail');
  assert.match(finished.problems.join('\n'), /bro-1\.json: this branch adds it as "applied"/);
  write(d, 'data/pending-fixes/bro-1.json', planJson(MAX_PLAN_ACTIONS));
  sh(d, 'git commit -qam pending-again');
  assert.equal(check().status, 'pass');
  // A status the executor does not know warns and never blocks (BRO-5015).
  write(d, 'data/pending-fixes/bro-1-b.json', planJson(1, 'approved'));
  sh(d, 'git add -A && git commit -qm typo');
  const typo = check();
  assert.equal(typo.status, 'pass');
  assert.match(typo.warnings.join('\n'), /bro-1-b\.json: status "approved" will not run/);
  // A renamed plan is judged under its new name (--no-renames: delete + add).
  write(d, 'data/pending-fixes/bro-3.json', planJson(MAX_PLAN_ACTIONS + 2));
  sh(d, 'git add -A && git commit -qm three');
  sh(d, 'git mv data/pending-fixes/bro-3.json data/pending-fixes/bro-4.json && git commit -qm rename');
  assert.match(check().problems.join('\n'), /data\/pending-fixes\/bro-4\.json: 27 actions/);
  // A deleted plan has nothing left to apply, even one main carries.
  sh(d, 'git rm -q data/pending-fixes/bro-4.json data/pending-fixes/bro-0.json && git commit -qm gone');
  assert.equal(check().status, 'pass');
  // Plain git diff pairs bro-0's delete with 925.json's add as a rename (similar
  // JSON), and --diff-filter=AM would then drop the add: hence --no-renames.
  assert.match(sh(d, 'git diff --name-status --no-renames main...HEAD -- data/pending-fixes'), /^D\tdata\/pending-fixes\/bro-0\.json$/m);
  // Broken JSON fails the land test's JSON.parse, so it blocks too.
  write(d, 'data/pending-fixes/bro-2.json', '{ "status": "pending", ');
  sh(d, 'git add -A && git commit -qm broken');
  assert.match(check().problems.join('\n'), /bro-2\.json: not valid JSON/);
  // The other checks never depend on the plan checks loading.
  assert.equal(check({ load: () => { throw new Error('boom'); } }).status, 'skip');
});

// BRO-5647: a local preview run of the executor wrote "applied" into a plan that
// then landed, and the CI apply skipped it as done while going green.
test('pending plans: a branch moving a bro-* plan off pending blocks; editing one main already finished does not (BRO-5647)', async () => {
  const { checkPendingPlans } = await import('../../scripts/lib/land-preflight.mjs');
  const planJson = (status, summary = 's') => JSON.stringify({
    issueNumber: 'bro-7', planId: 'p-7', status,
    plan: { summary, actions: [{ type: 'data-edit', file: 'shows.json', showId: 's', field: 'closingDate', oldValue: null, newValue: '2026-01-01' }] },
  }, null, 2) + '\n';
  const check = () => checkPendingPlans({ base: 'main', tip: 'HEAD', cwd: d });
  const d = baseRepo();
  copyPendingPlanChecks(d);
  write(d, 'data/pending-fixes/bro-7.json', planJson('applied'));
  write(d, 'data/pending-fixes/bro-8.json', planJson('pending'));
  sh(d, 'git add -A && git commit -qm "plans on main" && git checkout -qb feat');
  // Main already applied bro-7 in CI: a later wording edit is history.
  write(d, 'data/pending-fixes/bro-7.json', planJson('applied', 'reworded'));
  sh(d, 'git commit -qam reword');
  assert.equal(check().status, 'pass');
  for (const status of ['applied', 'partial', 'rejected', 'validation-failed']) {
    write(d, 'data/pending-fixes/bro-8.json', planJson(status));
    sh(d, `git commit -qam ${status}`);
    const v = check();
    assert.equal(v.status, 'fail', status);
    assert.deepEqual(v.problems.map((p) => p.slice(0, 80)), [`data/pending-fixes/bro-8.json: this branch moves it from "pending" to "${status}", which only`.slice(0, 80)]);
  }
});

// BRO-5657: cloud containers have no pre-push hook, so land.yml was the first to see a
// new top-level script missing from test.yml on.push.paths (one ~45 min land cycle lost).
test('BRO-5657: toplevel push-path check blocks a new uncovered script, names the line, passes once covered', async () => {
  const { checkToplevelPushPaths, judgeLand, TOPLEVEL_PUSH_PATH_RE } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  write(d, 'scripts/audit-toplevel-script-test-yml-coverage.js', '\n');
  write(d, 'README.md', 'x\n');
  sh(d, 'git add -A && git commit -qm base && git checkout -qb feat');
  // unrelated change: the audit never runs
  write(d, 'g.txt', 'x\n');
  sh(d, 'git add -A && git commit -qm unrelated');
  const never = () => { throw new Error('audit must not run'); };
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: never }).status, 'clean');

  write(d, 'scripts/foo-probe.js', '\n');
  sh(d, 'git add -A && git commit -qm probe');
  const gap = { test: 'tests/unit/foo-probe.test.mjs', testCovered: true, source: 'scripts/foo-probe.js', sourceCovered: false, via: 'require' };
  // new gap vs base -> fail with the exact line to add
  const gapsFor = (root) => (fs.existsSync(path.join(root, 'scripts/foo-probe.js')) ? [gap] : []);
  const bad = checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor });
  assert.equal(bad.status, 'fail');
  assert.match(bad.problems[0], /- 'scripts\/foo-probe\.js'/);
  const v = judgeLand({ cwd: d, src: 'HEAD', target: 'land/x', base: 'main', fetch: false, checkTests: false, seams: { checkToplevelPushPaths: () => bad } });
  assert.equal(v.decision, 'block');
  assert.match(v.message, /Top-level script push paths/);
  assert.match(v.message, /- 'scripts\/foo-probe\.js'/);
  // same branch once covered -> clean
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: () => [] }).status, 'clean');
  // a gap already on base is not this branch's fault
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: () => [gap] }).status, 'clean');
  // audit cannot run -> fail open; so does a base audit that cannot run (cannot tell whose gap it is)
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: () => null }).status, 'skip');
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: (root) => (fs.existsSync(path.join(root, 'scripts/foo-probe.js')) ? [gap] : null) }).status, 'skip');
  // same uncovered source reported under a different test (reordered/renamed) is still base's gap
  assert.equal(checkToplevelPushPaths({ base: 'main', tip: 'HEAD', cwd: d, gapsFor: (root) => [{ ...gap, test: fs.existsSync(path.join(root, 'scripts/foo-probe.js')) ? 'tests/unit/a.test.mjs' : 'tests/unit/b.test.mjs' }] }).status, 'clean');
  // a branch touching only a scripts/lib test or the collector helpers still runs the audit
  assert.ok(TOPLEVEL_PUSH_PATH_RE.test('scripts/lib/foo.test.mjs') && TOPLEVEL_PUSH_PATH_RE.test('scripts/lib/unit-test-collection.js'));
  assert.ok(TOPLEVEL_PUSH_PATH_RE.test('scripts/foo-probe.js') && !TOPLEVEL_PUSH_PATH_RE.test('scripts/lib/x.js'));
});

test('coordinator warning reaches the session as additionalContext on a non-blocking land push (BRO-6083)', () => {
  const origin = tmp();
  sh(origin, 'git init -q --bare -b main . && git config gc.auto 0 && git config receive.autogc false');
  const d = baseRepo();
  sh(d, `git remote add origin "${origin}" && git push -q origin main`);
  // Stand-in for scripts/coordinator-check.js: the hook runs the pushed repo's own copy.
  write(d, 'scripts/coordinator-check.js', 'console.log(JSON.stringify({ status: "warn", message: "COORDINATOR CHECK (advisory): coordinated on BRO-5955" }));\n');
  sh(d, 'git checkout -qb feat && git add -A && git commit -qm coord && git fetch -q origin');
  const r = hook('git push origin HEAD:refs/heads/land/feat', d);
  assert.equal(r.status, 0, r.stderr);
  const ctx = JSON.parse(r.stdout.trim()).hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'PreToolUse');
  assert.match(ctx.additionalContext, /land preflight warning: COORDINATOR CHECK \(advisory\): coordinated on BRO-5955/);
});

test('coordinatorWarnings: seam result is used, a crashing check is silent', async () => {
  const { runHook, coordinatorWarnings } = await import('../../scripts/lib/land-preflight.mjs');
  assert.deepEqual(coordinatorWarnings({ root: '/nonexistent', src: 'HEAD', target: 'land/x' }), []);
  assert.deepEqual(coordinatorWarnings({ root: '/x', src: 'HEAD', target: 'land/x', seams: { coordinator: () => { throw new Error('boom'); } } }), []);
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && echo z >> g.txt && git commit -qam ok');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { coordinator: () => ['COORDINATOR CHECK: BRO-5955'] } });
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.includes('COORDINATOR CHECK: BRO-5955'), JSON.stringify(v.warnings));
});

// BRO-7370: a big written-guidance change with no recorded trial session is surfaced as an advisory warning.
test('runHook surfaces the rule-trial warning (advisory, never a block)', async () => {
  const { runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && echo z >> g.txt && git commit -qam ok');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { ruleTrialWarning: () => 'RULE TRIAL: none recorded' } });
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.includes('RULE TRIAL: none recorded'), JSON.stringify(v.warnings));
});

// BRO-8771: a weakened test with no TEST-CHANGE reason is surfaced as an advisory warning.
test('runHook surfaces the test-weakening warning (advisory, never a block)', async () => {
  const { runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && echo z >> g.txt && git commit -qam ok');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { testWeakeningWarning: () => 'TEST WEAKENING: none stated' } });
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.includes('TEST WEAKENING: none stated'), JSON.stringify(v.warnings));
});

// RULE21 BRO-9138: the run-proof warning must reach the session at push time, not only land.yml's log.
test('runHook surfaces the run-proof warning (advisory, never a block); the real CLI feeds it and it fails open', async () => {
  const { runHook, runProofWarning } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && echo z >> g.txt && git commit -qam ok');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { runProofWarning: () => 'run proof (BRO-9138): none' } });
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.includes('run proof (BRO-9138): none'), JSON.stringify(v.warnings));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const ran = (stdout, status = 0) => () => ({ status, stdout });
  assert.equal(runProofWarning({ root, env: {}, run: ran('run proof (BRO-9138, advisory): x\n') }), 'run proof (BRO-9138, advisory): x');
  assert.equal(runProofWarning({ root, env: {}, run: ran('land-run-proof: missing') }), null, 'an older CLI\'s log is not shown');
  assert.equal(runProofWarning({ root, env: {}, run: () => { throw new Error('boom'); } }), null);
  assert.equal(runProofWarning({ root, env: { LAND_RUN_PROOF_DISABLED: 'true' }, run: ran('run proof (x') }), null);
  assert.equal(runProofWarning({ root, env: {}, budgetMs: 1000, run: () => { throw new Error('must not start'); } }), null, 'no time left in the hook: skipped');
  // The real CLI over a throwaway repo's history (GIT_DIR): warns for an edited workflow-run script, silent once recorded.
  fs.mkdirSync(path.join(wt, 'scripts'), { recursive: true });
  sh(wt, 'echo x >> scripts/validate-data.js && git add -A && git commit -qm edit');
  const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: wt, encoding: 'utf8' }).stdout.trim();
  const real = (bin, args, o) => spawnSync(bin, args, { ...o, env: { ...process.env, GIT_DIR: gitDir } });
  assert.match(runProofWarning({ root, env: {}, base: 'HEAD~1', run: real }) || '', /^run proof \(.*\n- scripts\/validate-data\.js: run it now/); // shallow-ok: GIT_DIR is the throwaway repo
  assert.equal(runProofWarning({ root, env: {}, base: 'HEAD', run: real }), null, 'nothing for an empty range');
  sh(wt, 'git commit -q --amend -m "edit" -m "EXECUTED: node scripts/validate-data.js — 0 errors"');
  assert.equal(runProofWarning({ root, env: {}, base: 'HEAD~1', run: real }), null, 'nothing once the run is recorded'); // shallow-ok: GIT_DIR is the throwaway repo
});

// BRO-5730: land-local-check records its verdict per tip; the land push hook warns (never blocks)
// when a code-changing tip has no clean verdict, and logs the status beside the push verdict.
test('land-local-check-log: records per HEAD in the shared checkout log, newest wins, tree match, exit 2 not recorded', async () => {
  const { createRequire } = await import('node:module');
  const lib = createRequire(import.meta.url)('../../scripts/lib/land-local-check-log.js');
  const { d, wt } = landFixture();
  const file = lib.logPath(wt);
  assert.equal(file, path.join(fs.realpathSync(d), '.claude', 'land-local-check.jsonl'), 'a worktree writes to the main checkout log');
  assert.equal(lib.recordVerdict(wt, 2), null, 'bad usage is not a check');
  lib.recordVerdict(wt, 1);
  const head = sh(wt, 'git rev-parse HEAD').trim();
  const tree = sh(wt, 'git rev-parse HEAD^{tree}').trim();
  assert.equal(lib.latestVerdict({ sha: head, tree, file }).verdict, 'new-failures');
  lib.recordVerdict(wt, 0);
  assert.equal(lib.latestVerdict({ sha: head, tree, file }).verdict, 'clean');
  assert.equal(lib.latestVerdict({ sha: 'f'.repeat(40), tree, file }).verdict, 'clean', 'same tree under another commit (an amend)');
  assert.equal(lib.latestVerdict({ sha: 'f'.repeat(40), tree: 'e'.repeat(40), file }), null);
  assert.equal(lib.latestVerdict({ sha: head, tree, file: path.join(d, 'missing.jsonl') }), null);
  // A commit made while the check ran was not tested: the verdict belongs to the head the check judged.
  sh(wt, 'echo more > later.txt && git add -A && git commit -qm later');
  const later = sh(wt, 'git rev-parse HEAD').trim();
  lib.recordVerdict(wt, 0, { head });
  assert.equal(lib.latestVerdict({ sha: later, tree: 'd'.repeat(40), file }), null, 'the untested tip gets no verdict');
});

test('localCheckWarning: none/new-failures/not-ready warn on a code change; clean, docs-only and an old tree stay quiet', async () => {
  const { localCheckWarning, runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && mkdir -p scripts/lib && echo "module.exports = 1;" > scripts/lib/x.js && git add -A && git commit -qm code');
  const at = (verdict) => ({ latestVerdict: () => (verdict ? { verdict } : null) });
  assert.equal(localCheckWarning({ root: wt, src: 'HEAD' }).status, 'unknown', 'a tree without land-local-check-log.js is skipped');
  assert.equal(localCheckWarning({ root: wt, src: 'HEAD', seams: at('clean') }).warning, null);
  for (const [v, re] of [[null, /no land-local-check verdict/], ['new-failures', /NEW failures/], ['not-ready', /setup-local-data/], ['skipped', /mutex/]]) {
    const r = localCheckWarning({ root: wt, src: 'HEAD', seams: at(v) });
    assert.equal(r.status, v || 'none');
    assert.match(r.warning, re);
  }
  assert.equal(localCheckWarning({ root: wt, src: 'HEAD', seams: { ...at(null), changedFiles: ['docs/a.md', 'data/x.json'] } }).status, 'no-code');
  // End to end: the pushed tree's own lib, a real recorded verdict, the warning on the hook verdict.
  fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/lib/land-local-check-log.js'), path.join(wt, 'scripts/lib/land-local-check-log.js'));
  sh(wt, 'git add -A && git commit -qm lib');
  const push = (seams) => runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { coordinator: () => [], ...seams } });
  let v = push();
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.some((w) => /no land-local-check verdict/.test(w)), JSON.stringify(v.warnings));
  const { createRequire } = await import('node:module');
  createRequire(import.meta.url)(path.join(wt, 'scripts/lib/land-local-check-log.js')).recordVerdict(wt, 0);
  v = push();
  assert.ok(!v.warnings.some((w) => /land-local-check/.test(w)), JSON.stringify(v.warnings));
});

// BRO-7150: the land.yml unit tests for the diff run on the rebased tip before the push; a new
// failure blocks, anything inconclusive (timeout, crash, an older tree) only skips.
test('fastTestsCheck: blocks new failures on the rebased tip; skips, advisory and kill switch never block', async () => {
  const { fastTestsCheck, runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && mkdir -p scripts/lib && echo "module.exports = 1;" > scripts/lib/x.js && git add -A && git commit -qm code');
  const tip = sh(wt, 'git rev-parse HEAD').trim();
  const rebase = { status: 'clean', tip };
  const failing = { status: 'fail', ran: 27, ms: 61000, newFailures: [{ gate: 'unit-tests-node', file: 'tests/unit/a.test.mjs', name: 'keeps the cap' }] };
  let seen = null;
  const runner = (res, extra = {}) => ({ run: (cmd, args) => { seen = args; return { status: res.status === 'fail' ? 1 : 0, stdout: JSON.stringify(res) }; }, ...extra });
  const r = fastTestsCheck({ root: wt, rebase, env: {}, seams: runner(failing) });
  assert.equal(r.status, 'fail');
  assert.match(r.message, /tests\/unit\/a\.test\.mjs :: keeps the cap/);
  assert.match(r.message, /NO-LAND-PREFLIGHT/);
  assert.equal(seen[seen.indexOf('--tip') + 1], tip, 'judges the rebased tip');
  assert.ok(seen.includes('--worktree'), 'never runs in the session checkout');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: { LAND_FAST_TESTS_ADVISORY: '1' }, seams: runner(failing) }).status, 'clean');
  assert.match(fastTestsCheck({ root: wt, rebase, env: { LAND_FAST_TESTS_ADVISORY: '1' }, seams: runner(failing) }).warning, /advisory/);
  assert.equal(fastTestsCheck({ root: wt, rebase, env: { LAND_FAST_TESTS_DISABLE: '1' }, seams: runner(failing) }).status, 'off');
  assert.equal(fastTestsCheck({ root: wt, rebase: { status: 'conflict' }, env: {}, seams: runner(failing) }).status, 'skip');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: runner({ status: 'skip', reason: 'unit-tests-node timed out' }) }).status, 'skip');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: { run: () => ({ status: null, signal: 'SIGTERM', stdout: '' }) } }).status, 'skip', 'killed: no verdict');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: { run: () => { throw new Error('boom'); } } }).status, 'skip');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: runner(failing, { changedFiles: ['docs/a.md'] }) }).status, 'skip', 'docs-only diff');
  // BRO-9415: a command-only diff is not gated code, but its committed .agents/skills copy is checked by
  // codex-parity in land.yml, so the fast tests must still run (land refused 20 min in otherwise).
  const cmdOnly = runner(failing, { changedFiles: ['.claude/commands/claude-tips-review.md'] });
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: cmdOnly }).status, 'fail', 'mirrored-source diff runs the fast tests');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {}, seams: runner(failing, { changedFiles: ['.claude/skills/x/SKILL.md'] }) }).status, 'fail');
  assert.equal(fastTestsCheck({ root: wt, rebase, env: {} }).status, 'skip', 'a tree without land-fast-tests.js');
  // Through the hook: a clean preflight plus a fast-test failure is a block with the failure in the message.
  const push = (seams) => runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { coordinator: () => [], ...seams } });
  let v = push({ fastTests: runner(failing) });
  assert.equal(v.decision, 'block', JSON.stringify(v.results?.[0]?.detail?.fastTests));
  assert.match(v.message, /land\.yml would refuse this push/);
  v = push({ fastTests: runner({ status: 'clean', ran: 27, ms: 30000, newFailures: [] }) });
  assert.notEqual(v.decision, 'block');
  v = push({ fastTests: runner(failing), localCheck: { latestVerdict: () => ({ verdict: 'clean' }) } });
  assert.notEqual(v.decision, 'block', 'a clean full land-local-check verdict for this tip stands');
});

// BRO-8562 re-push guard: the files a refused land run named as NEW failures run again before the next push.
test('re-push guard: NEW-failure files of the last refused land run are re-run and a still-red one blocks', async () => {
  const { fastTestsCheck, newFailureFilesFromLog, priorRefusedLandFiles } = await import('../../scripts/lib/land-preflight.mjs');
  const log = [
    '2026-11-30T10:00:01Z ##[error]unit-tests-node: NEW failure on the branch (absent on origin/main): tests/unit/done-evidence-audit.test.mjs::flags a missing proof',
    '2026-11-30T10:00:01Z ##[error]unit-tests-node: NEW failure on the branch (absent on origin/main): tests/unit/done-evidence-audit.test.mjs::second case',
    '2026-11-30T10:00:02Z ##[error]scripts-lib-tests: NEW failure on the branch (absent on origin/main): scripts/lib/card-arming-warning.test.mjs::warns',
    '2026-11-30T10:00:03Z ##[error]lint-workflows: NEW failure on the branch (absent on origin/main): lint-workflows::audit-timeouts',
    '2026-11-30T10:00:04Z unit-tests-node: NEW failure on the branch (absent on origin/main): ../../etc/passwd.test.mjs::x',
  ].join('\n');
  assert.deepEqual(newFailureFilesFromLog(log), ['scripts/lib/card-arming-warning.test.mjs', 'tests/unit/done-evidence-audit.test.mjs']);
  const gh = (args) => {
    const a = args[0];
    if (/workflows\/land\.yml\/runs/.test(a)) return JSON.stringify({ workflow_runs: [{ id: 7, status: 'completed', conclusion: 'failure' }] });
    if (/runs\/7\/jobs/.test(a)) return JSON.stringify({ jobs: [{ id: 70, conclusion: 'failure' }, { id: 71, conclusion: 'success' }] });
    if (/jobs\/70\/logs/.test(a)) return log;
    throw new Error('unexpected ' + a);
  };
  const files = priorRefusedLandFiles({ branch: 'land/x', env: {}, seams: { gh } });
  assert.deepEqual(files, ['scripts/lib/card-arming-warning.test.mjs', 'tests/unit/done-evidence-audit.test.mjs']);
  // Fail open: not a land ref, a passing last run, a gh failure, the kill switch.
  assert.deepEqual(priorRefusedLandFiles({ branch: 'feature/x', env: {}, seams: { gh } }), []);
  assert.deepEqual(priorRefusedLandFiles({ branch: 'land/x', env: {}, seams: { gh: () => JSON.stringify({ workflow_runs: [{ id: 7, conclusion: 'success' }] }) } }), []);
  assert.deepEqual(priorRefusedLandFiles({ branch: 'land/x', env: {}, seams: { gh: () => { throw new Error('rate limited'); } } }), []);
  assert.deepEqual(priorRefusedLandFiles({ branch: 'land/x', env: { LAND_REPUSH_GUARD_DISABLE: '1' }, seams: { gh } }), []);
  // Through fastTestsCheck: the files reach land-fast-tests as --extra-tests, and a still-red one blocks.
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && mkdir -p scripts/lib && echo "module.exports = 1;" > scripts/lib/x.js && git add -A && git commit -qm code');
  const tip = sh(wt, 'git rev-parse HEAD').trim();
  let seen = null;
  const run = (cmd, args) => {
    seen = args;
    const extra = (args[args.indexOf('--extra-tests') + 1] || '').split(',').filter(Boolean);
    const red = extra.includes('tests/unit/done-evidence-audit.test.mjs');
    return { status: red ? 1 : 0, stdout: JSON.stringify(red ? { status: 'fail', ran: 3, ms: 1000, newFailures: [{ gate: 'unit-tests-node', file: 'tests/unit/done-evidence-audit.test.mjs', name: 'flags a missing proof' }] } : { status: 'clean', ran: 3, ms: 1000, newFailures: [] }) };
  };
  const r = fastTestsCheck({ root: wt, rebase: { status: 'clean', tip }, env: {}, branch: 'land/x', seams: { run, priorRefused: () => files } });
  assert.equal(r.status, 'fail');
  assert.equal(seen[seen.indexOf('--extra-tests') + 1], files.join(','));
  const none = fastTestsCheck({ root: wt, rebase: { status: 'clean', tip }, env: {}, branch: 'land/x', seams: { run, priorRefused: () => [] } });
  assert.equal(none.status, 'clean');
  assert.ok(!seen.includes('--extra-tests'));
});

// BRO-7706: a merge commit that carries its own edits is dropped by land.yml's plain rebase. Advisory only.
function mergeRepo({ carry, conflict = false }) {
  const d = baseRepo();
  sh(d, 'git checkout -q -b feat && echo mine >> g.txt && git commit -qam mine && git checkout -q main');
  sh(d, conflict ? 'perl -pi -e "s/^one$/MAINONE/" g.txt && git commit -qam main-g' : 'echo more >> f.txt && git commit -qam main-f');
  sh(d, 'git checkout -q feat');
  sh(d, '(git merge --no-ff -q main -m merge-main || true)');
  if (conflict) sh(d, 'printf "RESOLVED\\nmine\\n" > g.txt && git add g.txt && git commit -qm merge-main');
  if (carry) sh(d, 'echo hand-edit >> f.txt && git commit -qa --amend --no-edit');
  return d;
}
test('mergeCommitWarnings: a plain merge of main is silent; a merge carrying edits or a resolution warns with the remedy', async () => {
  const { mergeCommitWarnings } = await import('../../scripts/lib/land-preflight.mjs');
  const plain = mergeRepo({ carry: false });
  const r0 = mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: plain });
  assert.deepEqual(r0.warnings, []);
  const hand = mergeRepo({ carry: true });
  const r1 = mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: hand });
  assert.equal(r1.carrying.length, 1);
  assert.match(r1.warnings[0], /carry edits of their own[\s\S]*plain `git rebase origin\/main`[\s\S]*cherry-pick/);
  const resolved = mergeRepo({ carry: false, conflict: true });
  assert.equal(mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: resolved }).carrying.length, 1);
});
test('mergeCommitWarnings: linear branch and an unresolvable base fail open (no warning, no throw)', async () => {
  const { mergeCommitWarnings } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  sh(d, 'git checkout -q -b feat && echo x >> g.txt && git commit -qam x');
  assert.deepEqual(mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: d }).warnings, []);
  assert.deepEqual(mergeCommitWarnings({ base: 'no-such-ref', src: 'HEAD', cwd: d }).warnings, []);
});
test('judgeLand: merge warning is advisory (allow stays allow), logged in detail, and not repeated on the conflict path', async () => {
  const { judgeLand } = await import('../../scripts/lib/land-preflight.mjs');
  const hand = mergeRepo({ carry: true });
  const v = judgeLand({ cwd: hand, src: 'HEAD', target: 'land/x', base: 'main', fetch: false });
  assert.notEqual(v.decision, 'block', v.message);
  assert.equal(v.detail.merges.carrying.length, 1);
  assert.ok(v.warnings.some((w) => /carry edits of their own/.test(w)), JSON.stringify(v.warnings));
  const { wt } = landFixture(); // the merge here resolved a conflict, so the rebase conflicts and blockMessage explains it
  const b = judgeLand({ cwd: wt, src: 'HEAD', target: 'land/feat', base: 'origin/main', fetch: false });
  assert.equal(b.decision, 'block');
  assert.equal(b.warnings.some((w) => /carry edits of their own/.test(w)), false);
  assert.equal(b.detail.merges.count, null); // not judged on the conflict path
});
test('runHook surfaces the merge-commit warning via the seam (advisory, never a block)', async () => {
  const { runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'git reset -q --hard origin/main && echo z >> g.txt && git commit -qam ok');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { mergeCommitWarnings: () => ({ count: 1, carrying: ['abc'], warnings: ['MERGE CARRIES EDITS'] }) } });
  assert.notEqual(v.decision, 'block');
  assert.ok(v.warnings.includes('MERGE CARRIES EDITS'), JSON.stringify(v.warnings));
});
test('mergeCommitWarnings: an octopus merge and a flood of merges fail open', async () => {
  const { mergeCommitWarnings } = await import('../../scripts/lib/land-preflight.mjs');
  const d = baseRepo();
  sh(d, 'git checkout -q -b feat && for b in a b c; do git checkout -q -b $b main && echo $b > $b.txt && git add $b.txt && git commit -qm $b; done && git checkout -q feat && git merge -q --no-ff a b c -m octopus');
  assert.deepEqual(mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: d }).warnings, []);
  const many = baseRepo();
  sh(many, 'git checkout -q -b feat && for i in 1 2 3 4 5 6 7 8 9 10 11; do git checkout -q -b s$i main && echo $i > s$i.txt && git add s$i.txt && git commit -qm s$i && git checkout -q feat && git merge -q --no-ff s$i -m m$i && echo hand$i >> g.txt && git commit -qam hand$i && git commit -q --amend --no-edit; done');
  const r = mergeCommitWarnings({ base: 'main', src: 'HEAD', cwd: many });
  assert.ok(r.count > 10);
  assert.deepEqual(r.warnings, []);
});

// BRO-8107: land.yml's live-data-lane refusal is found here, before the land, for direct
// land/ pushes too (3 of 17 refusals on 2026-11-22/23 came from pushes that never ran the
// merge-worktree-to-main.sh floor). Only a named undeclared live test blocks.
test('liveDataLaneCheck: an undeclared live test blocks; anything else never does', async () => {
  const { liveDataLaneCheck, runHook } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  const refused = { status: 1, stdout: 'live-data-lane: 1 changed unit test file(s)\n::error::tests/unit/x.test.mjs reads live data (data/shows.json (untracked core data)) but would run in test.yml\'s blocking batch\nlive-data-lane: 1 undeclared live test(s)\n' };
  let seen = null;
  const runner = (res) => ({ run: (cmd, args, opts) => { seen = { args, opts }; return res; } });
  const r = liveDataLaneCheck({ root: wt, env: {}, seams: runner(refused), budgetMs: 100000 });
  assert.equal(r.status, 'fail');
  assert.match(r.message, /tests\/unit\/x\.test\.mjs reads live data/);
  assert.match(r.message, /useShowsFixture|LIVE-DATA-LANE/);
  assert.match(r.message, /NO-LAND-PREFLIGHT/);
  assert.ok(seen.args.includes('--refuse-undeclared') && seen.args.includes('--base=origin/main'));
  assert.equal(seen.opts.env.LIVE_DATA_LANE_TRACE_TIMEOUT_MS, '50000', 'two runners share the budget');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, seams: runner({ status: 0, stdout: '' }), budgetMs: 100000 }).status, 'clean');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, seams: runner({ status: 1, stdout: 'no error lines' }), budgetMs: 100000 }).status, 'skip', 'exit 1 without a named test');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, seams: runner({ status: null, signal: 'SIGTERM', stdout: '' }), budgetMs: 100000 }).status, 'skip', 'killed');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, seams: { run: () => { throw new Error('boom'); } }, budgetMs: 100000 }).status, 'skip');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, seams: runner(refused), budgetMs: 5000 }).status, 'skip', 'budget exhausted');
  assert.equal(liveDataLaneCheck({ root: wt, env: { LAND_LIVE_DATA_PREFLIGHT_DISABLE: '1' }, seams: runner(refused), budgetMs: 100000 }).status, 'off');
  assert.equal(liveDataLaneCheck({ root: wt, env: {}, budgetMs: 100000 }).status, 'skip', 'a tree without the --refuse-undeclared floor');
  const incomplete = liveDataLaneCheck({ root: wt, env: {}, seams: runner({ status: 0, stdout: '::warning::live-data-lane: a trace run timed out ... NOT VERIFIED locally: land.yml will judge it.\n' }), budgetMs: 100000 });
  assert.equal(incomplete.status, 'skip', 'an incomplete trace is never clean');
  assert.match(incomplete.warning, /not checked/);
  // Through the hook: the refusal blocks the push with the named test.
  sh(wt, 'git reset -q --hard origin/main && mkdir -p scripts/lib && echo "module.exports = 2;" > scripts/lib/y.js && git add -A && git commit -qm code');
  const v = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { coordinator: () => [], fastTests: { run: () => ({ status: 0, stdout: JSON.stringify({ status: 'clean', ran: 1, ms: 1000, newFailures: [] }) }) }, liveDataLane: runner(refused) } });
  assert.equal(v.decision, 'block', JSON.stringify(v.results?.[0]?.detail?.liveDataLane));
  assert.match(v.message, /lint-workflows::live-data-lane/);
  // Uncommitted tracked code would be traced instead of the pushed commit: skip, never judge.
  const v2 = runHook({ command: 'git push origin HEAD:refs/heads/land/feat', cwd: wt, env: ENV, seams: { coordinator: () => [], fastTests: { run: () => ({ status: 0, stdout: JSON.stringify({ status: 'clean', ran: 1, ms: 1000, newFailures: [] }) }) }, liveDataLane: runner(refused), trackedDirty: () => [' M scripts/lib/y.js'] } });
  assert.notEqual(v2.decision, 'block');
  assert.match(v2.results[0].detail.liveDataLane.reason, /uncommitted tracked changes/);
});

test('trackedDirty: uncommitted code counts; a dirty data/ ledger does not (BRO-8107)', async () => {
  const { trackedDirty } = await import('../../scripts/lib/land-preflight.mjs');
  const { wt } = landFixture();
  sh(wt, 'mkdir -p data/audit scripts/lib && echo 1 > data/audit/l.jsonl && echo 1 > scripts/lib/z.js && git add -A && git commit -qm t');
  assert.deepEqual(trackedDirty(wt), []);
  sh(wt, 'echo 2 >> data/audit/l.jsonl');
  assert.deepEqual(trackedDirty(wt), [], 'a ledger written by a test run');
  sh(wt, 'echo 2 >> scripts/lib/z.js');
  assert.deepEqual(trackedDirty(wt), [' M scripts/lib/z.js']);
});

test('nodeModulesCheck (BRO-7788): refuses unresolvable next/cheerio; fails open everywhere else', async () => {
  const { nodeModulesCheck } = await import('../../scripts/lib/land-preflight.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nm-check-'));
  try {
    const code = ['scripts/x.js'];
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {} }).status, 'skip', 'no package.json');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { next: '1', cheerio: '1' } }));
    const notFound = () => { const e = new Error('nf'); e.code = 'MODULE_NOT_FOUND'; throw e; };
    const r = nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: notFound } });
    assert.equal(r.status, 'fail');
    assert.deepEqual(r.missing, ['next', 'cheerio']);
    assert.match(r.message, /npm ci/);
    assert.match(r.message, /NO-LAND-PREFLIGHT/);
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: () => '/x' } }).status, 'clean');
    assert.equal(nodeModulesCheck({ root: dir, files: ['data/shows.json'], env: {}, seams: { resolve: notFound } }).status, 'skip', 'data-only diff');
    const adv = nodeModulesCheck({ root: dir, files: code, env: { LAND_NODE_MODULES_ADVISORY: '1' }, seams: { resolve: notFound } });
    assert.equal(adv.status, 'clean');
    assert.match(adv.warning, /advisory/);
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: { LAND_NODE_MODULES_DISABLE: '1' }, seams: { resolve: notFound } }).status, 'off');
    const other = () => { const e = new Error('perm'); e.code = 'EACCES'; throw e; };
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: other } }).status, 'skip', 'non-MODULE_NOT_FOUND errors fail open');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { left: '1' } }));
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: notFound } }).status, 'skip', 'probe packages undeclared');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { cheerio: '1' } }));
    assert.equal(nodeModulesCheck({ root: dir, files: ['package-lock.json'], env: {}, seams: { resolve: notFound } }).status, 'fail', 'devDependencies and lockfile-only diffs count');
    assert.equal(nodeModulesCheck({ root: dir, files: null, env: {}, seams: { resolve: notFound } }).status, 'fail', 'failed diff is judged as code');
    const noExports = () => { const e = new Error('x'); e.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED'; throw e; };
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: noExports } }).status, 'clean');
    fs.writeFileSync(path.join(dir, 'package.json'), '{not json');
    assert.equal(nodeModulesCheck({ root: dir, files: code, env: {}, seams: { resolve: notFound } }).status, 'skip', 'malformed package.json fails open');
    assert.equal(nodeModulesCheck({ root: dir, files: [], env: {}, seams: { resolve: notFound } }).status, 'skip', 'empty diff');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('BRO-8562 review: re-push guard skips a newer queued/cancelled run and stops at its budget', async () => {
  const { priorRefusedLandFiles } = await import('../../scripts/lib/land-preflight.mjs');
  const log = 'NEW failure on the branch (absent on origin/main): tests/unit/a.test.mjs::boom\n';
  const gh = (args) => {
    const a = args[0];
    if (a.includes('/runs?')) return JSON.stringify({ workflow_runs: [{ id: 9, status: 'in_progress', conclusion: null }, { id: 8, status: 'completed', conclusion: 'cancelled' }, { id: 7, status: 'completed', conclusion: 'failure' }] });
    if (a.endsWith('/jobs?per_page=100')) return JSON.stringify({ jobs: [{ id: 1, conclusion: 'failure' }] });
    return log;
  };
  assert.deepEqual(priorRefusedLandFiles({ branch: 'land/x', env: {}, seams: { gh } }), ['tests/unit/a.test.mjs']);
  assert.deepEqual(priorRefusedLandFiles({ branch: 'land/x', env: {}, seams: { gh, budgetMs: -1 } }), [], 'spent budget fails open');
});

test('BRO-8562 repush: the exact tip the last land run refused is blocked, a new tip and a green run are not', async () => {
  const { identicalTipRefused } = await import('../../scripts/lib/land-preflight.mjs');
  const wfl = (await import('node:module')).createRequire(import.meta.url)('../../scripts/lib/wait-for-land.js');
  const log = 'NEW failure on the branch (absent on origin/main): tests/unit/a.test.mjs::boom\n';
  const mk = (conclusion) => (args) => {
    if (args[0].includes('/runs?')) return JSON.stringify({ workflow_runs: [{ id: 7, status: 'completed', conclusion, head_sha: 'aaaa1111bbbb', html_url: 'https://x/runs/7' }] });
    if (args[0].endsWith('/jobs?per_page=100')) return JSON.stringify({ jobs: [{ id: 1, conclusion: 'failure' }] });
    return log;
  };
  const msg = identicalTipRefused({ branch: 'land/x', srcSha: 'aaaa1111bbbb', env: {}, seams: { gh: mk('failure'), remoteTip: () => 'aaaa1111bbbb' } });
  assert.equal(identicalTipRefused({ branch: 'land/x', srcSha: 'aaaa1111bbbb', env: {}, seams: { gh: mk('failure'), remoteTip: () => '' } }), null, 'ref gone from origin: the push recreates it');
  assert.match(msg, /already refused in https:\/\/x\/runs\/7/);
  assert.match(msg, /a\.test\.mjs/);
  assert.equal(identicalTipRefused({ branch: 'land/x', srcSha: 'cccc2222dddd', env: {}, seams: { gh: mk('failure'), remoteTip: () => 'aaaa1111bbbb' } }), null, 'a new commit is not blocked');
  assert.equal(identicalTipRefused({ branch: 'land/x', srcSha: 'aaaa1111bbbb', env: {}, seams: { gh: mk('success'), remoteTip: () => 'aaaa1111bbbb' } }), null);
  assert.equal(identicalTipRefused({ branch: 'land/x', srcSha: 'aaaa1111bbbb', env: {}, seams: { gh: () => { throw new Error('x'); } } }), null, 'fails open');
  // wait-for-land: "no run for this tip" is told apart from a run in progress
  const why = wfl.landVerdict({ refSha: 'aaaa1111bbbb', run: { id: 7, head_sha: 'old', status: 'completed', conclusion: 'failure' }, nowMs: 1 }).why;
  assert.match(why, /older tip/);
  assert.equal(wfl.noRunTooLong(why, 1000, 1000 + 11 * 60000, 10 * 60000), true);
  assert.equal(wfl.noRunTooLong(why, 1000, 1000 + 5 * 60000, 10 * 60000), false);
  assert.equal(wfl.noRunTooLong('run 7 in_progress', 1000, 1e9, 10 * 60000), false);
});

test('isMirroredSource: reads land-fast-tests MIRRORED_SOURCES; fails open to false', async () => {
  const { isMirroredSource } = await import('../../scripts/lib/land-preflight.mjs');
  assert.equal(isMirroredSource('.claude/commands/wrap-up.md'), true);
  assert.equal(isMirroredSource('.claude/skills/visual-qa/SKILL.md'), true);
  assert.equal(isMirroredSource('docs/a.md'), false);
  assert.equal(isMirroredSource('.claude/commands/x.md', []), false, 'an empty list matches nothing');
});
