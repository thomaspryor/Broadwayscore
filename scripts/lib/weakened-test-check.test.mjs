// BRO-8771: weakened-test-check.mjs. Requires the real module (rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isTestFile, analyzeDiff, findReason, evaluate, testWeakeningWarning } from './weakened-test-check.mjs';

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}
const rm = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
const T = 'scripts/lib/foo.test.mjs';
const patch = (file, removed, added) => ['diff --git a/' + file + ' b/' + file, '--- a/' + file, '+++ b/' + file, '@@ -1,2 +1,2 @@',
  ...removed.map((l) => '-' + l), ...added.map((l) => '+' + l)].join('\n');

test('isTestFile: test files yes, source no', () => {
  for (const f of [T, 'a/b.spec.ts', 'tests/unit/x.mjs', 'scripts/test-foo.js', 'src/__tests__/a.tsx']) assert.ok(isTestFile(f), f);
  for (const f of ['scripts/lib/foo.mjs', 'src/a.tsx', 'scripts/testing-notes.md']) assert.ok(!isTestFile(f), f);
});

test('removed assertion with no replacement is flagged; adding one is not', () => {
  const removed = analyzeDiff(patch(T, ['  assert.equal(a, 1);', '  assert.equal(b, 2);'], ['  assert.equal(a, 1);']));
  assert.deepEqual(removed.map((x) => x.kind), ['assertions-removed']);
  assert.equal(analyzeDiff(patch(T, ['  assert.equal(a, 1);'], ['  assert.equal(a, 1);', '  assert.equal(b, 2);'])).length, 0);
});

test('assertion inside a loop or one-liner counts; a helper definition does not', () => {
  const loop = analyzeDiff(patch(T, ['  for (const f of fs) assert.ok(isGuidance(f), f);'], ['']));
  assert.deepEqual(loop.map((x) => x.kind), ['assertions-removed']);
  assert.equal(analyzeDiff(patch(T, ['function assert(x) { return x; }'], [''])).length, 0);
  assert.equal(analyzeDiff(patch(T, ['  const assertion = 1;'], [''])).length, 0);
});

test('review findings: negated matcher, hunk-local net, skip option, generic stem', () => {
  assert.deepEqual(analyzeDiff(patch(T, ['  assert.strictEqual(a, b);'], ['  assert.notStrictEqual(a, b);'])).map((x) => x.kind), ['assertion-loosened']);
  assert.deepEqual(analyzeDiff(patch(T, ['  expect(x).toBe(1);'], ['  expect(x).not.toBe(1);'])).map((x) => x.kind), ['assertion-loosened']);
  assert.equal(analyzeDiff(patch(T, ['  expect(x).not.toBe(1);'], ['  expect(x).not.toBe(2);'])).length, 0, 'negated matcher is not strict, no expected-value flag');
  assert.deepEqual(analyzeDiff(patch(T, ['  expect(x).toBe(1);'], ['  expect(x).toBeTruthy();'])).map((x) => x.kind), ['assertion-loosened']);
  const two = ['diff --git a/' + T + ' b/' + T, '--- a/' + T, '+++ b/' + T, '@@ -1 +1 @@', '-assert.ok(a);', '@@ -9 +9 @@', '+assert.ok(b);'].join('\n');
  assert.deepEqual(analyzeDiff(two).map((x) => x.kind), ['assertions-removed']);
  assert.equal(analyzeDiff(patch(T, ['const o = {};'], ['const o = { skip: 5 }; arr.skip(2);'])).length, 0);
  const idx = 'diff --git a/tests/index.test.js b/tests/index.test.js\ndeleted file mode 100644\n--- a/tests/index.test.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\ndiff --git a/lib/index.js b/lib/index.js\ndeleted file mode 100644\n--- a/lib/index.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-y';
  assert.deepEqual(analyzeDiff(idx).map((x) => x.kind), ['deleted-test-file']);
});

test('non-assertion edits and source-file edits never flag', () => {
  assert.equal(analyzeDiff(patch(T, ['  const x = 1;'], ['  const x = 2;'])).length, 0);
  assert.equal(analyzeDiff(patch('scripts/lib/foo.mjs', ['  assert.equal(a, 1);'], [''])).length, 0);
});

test('skip/only/todo added is flagged', () => {
  for (const l of ["test.skip('a', () => {});", "it.only('a', () => {});", "xit('a', () => {});", "test('a', { skip: 'later' }, () => {});"]) {
    assert.deepEqual(analyzeDiff(patch(T, ["test('a', () => {});"], [l])).map((x) => x.kind), ['skip-added'], l);
  }
});

test('loosened: strict equality -> truthy, and a changed expected number', () => {
  const a = analyzeDiff(patch(T, ['  assert.strictEqual(r.length, 3);'], ['  assert.ok(r.length);']));
  assert.deepEqual(a.map((x) => x.kind), ['assertion-loosened']);
  const b = analyzeDiff(patch(T, ['  assert.strictEqual(r.length, 3);'], ['  assert.strictEqual(r.length, 0);']));
  assert.match(b[0].detail, /3 -> 0/);
  assert.equal(analyzeDiff(patch(T, ['  assert.strictEqual(r, a);'], ['  assert.strictEqual(r, b);'])).length, 0);
});

test('deleted test file is flagged, a rename and a new file are not, a deleted subject exempts it', () => {
  const del = 'diff --git a/' + T + ' b/' + T + '\ndeleted file mode 100644\n--- a/' + T + '\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-assert.ok(1);';
  assert.deepEqual(analyzeDiff(del).map((x) => x.kind), ['deleted-test-file']);
  const ren = 'diff --git a/old.test.mjs b/new.test.mjs\nsimilarity index 100%\nrename from old.test.mjs\nrename to new.test.mjs';
  assert.equal(analyzeDiff(ren).length, 0);
  const add = 'diff --git a/n.test.mjs b/n.test.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/n.test.mjs\n@@ -0,0 +1,1 @@\n+assert.ok(1);';
  assert.equal(analyzeDiff(add).length, 0);
  const subj = 'diff --git a/scripts/lib/foo.mjs b/scripts/lib/foo.mjs\ndeleted file mode 100644\n--- a/scripts/lib/foo.mjs\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-x';
  assert.equal(analyzeDiff(del + '\n' + subj).length, 0);
});

test('findReason: needs TEST-CHANGE: with 15+ chars; evaluate flags until given', () => {
  assert.equal(findReason('fix\n\nTEST-CHANGE: feature removed, test obsolete'), 'feature removed, test obsolete');
  assert.equal(findReason('TEST-CHANGE: short'), null);
  assert.equal(findReason('no reason here'), null);
  const diff = patch(T, ['  assert.equal(a, 1);'], ['']);
  assert.equal(evaluate({ diff, messages: ['wip'] }).flagged, true);
  assert.equal(evaluate({ diff, messages: ['wip', 'TEST-CHANGE: assertion moved to bar.test.mjs'] }).flagged, false);
  assert.equal(evaluate({ diff: patch(T, ['a'], ['b']), messages: [] }).flagged, false);
});

test('testWeakeningWarning on a real repo: warns, clears with the reason line, kill switch, bad base', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-weak-'));
  try {
    git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't');
    fs.mkdirSync(path.join(dir, 'scripts/lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, T), "import assert from 'node:assert';\nassert.equal(a, 1);\nassert.equal(b, 2);\n");
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'work');
    fs.writeFileSync(path.join(dir, T), "import assert from 'node:assert';\nassert.equal(a, 1);\n");
    git(dir, 'commit', '-qam', 'make green');
    const w = testWeakeningWarning({ root: dir, src: 'HEAD', base: 'main' });
    assert.match(w, /weakens existing tests: assertions-removed in scripts\/lib\/foo\.test\.mjs/);
    assert.equal(testWeakeningWarning({ root: dir, base: 'main', env: { TEST_WEAKENING_DISABLE: '1' } }), null);
    assert.equal(testWeakeningWarning({ root: dir, base: 'no-such-ref' }), null);
    git(dir, 'commit', '--allow-empty', '-qm', 'note\n\nTEST-CHANGE: b is asserted in bar.test.mjs now');
    assert.equal(testWeakeningWarning({ root: dir, src: 'HEAD', base: 'main' }), null);
  } finally { rm(dir); }
});
