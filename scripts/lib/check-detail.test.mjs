// BRO-5939: a failed check's REASON names the failing test, not a passing
// test's warning. Uses the real node --test output shape (child stderr is
// folded into `#` lines on stdout), never a synthetic stderr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { tapDetail, defaultDetail, runSafeChecks } = require('./autonomous-checks.js');

// An outer `node --test` sets NODE_TEST_CONTEXT, which makes a nested run
// report nothing; strip it so the inner run behaves as a top-level one.
const cleanEnv = () => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; };

function runNodeTest(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-detail-'));
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), body);
  try {
    execFileSync('node', ['--test', '--test-reporter=tap', ...Object.keys(files)], { cwd: dir, encoding: 'utf8', stdio: 'pipe', env: cleanEnv() });
    throw new Error('expected failure');
  } catch (err) {
    if (!err.status) throw err;
    return { dir, err };
  }
}
const noisy = `import { test } from 'node:test';
test('passes but warns', () => { console.error('[review-write-guard] showId mismatch noise'); });
test('the real failure', () => { throw new Error('boom-assertion'); });
`;

test('detail: noisy passing test does not mask the failing test', () => {
  const { err } = runNodeTest({ 'a.test.mjs': noisy });
  assert.match(String(err.stdout).slice(0, 400), /review-write-guard/, 'precondition: the head of stdout is the noise');
  const d = tapDetail(err);
  assert.match(d, /^not ok: the real failure \| first failure: boom-assertion/);
  assert.doesNotMatch(d, /review-write-guard/);
  assert.match(defaultDetail(err), /review-write-guard/, 'defaultDetail is the head, which is why colocated-tests needs tapDetail');
});

test('detail: file-level crash carries its cause', () => {
  const { err } = runNodeTest({ 'b.test.mjs': 'const x = ;\n' });
  assert.match(tapDetail(err), /^not ok: .*b\.test\.mjs/);
  assert.match(tapDetail(err), /SyntaxError|Unexpected token/);
});

test('detail: assertion failures show their message, not a YAML block marker', () => {
  const { err } = runNodeTest({ 'd.test.mjs': `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('eq fails', () => { assert.equal(1, 2); });
test('custom fails', () => { assert.ok(false, 'custom message here'); });
` });
  const d = tapDetail(err);
  // Every failing name, then the FIRST failure's assertion message (BRO-5937).
  assert.match(d, /^not ok: eq fails; custom fails \| first failure: Expected values to be strictly equal/);
  assert.doesNotMatch(d, /\| first failure: [|>]-?(\s|$)/);
});

test('detail: falls back to the output head when there is no TAP failure', () => {
  assert.equal(tapDetail({ stderr: 'spawn blew up', stdout: '' }), 'spawn blew up');
  assert.equal(tapDetail({ message: 'x'.repeat(500) }).length, 400);
});

test('detail: runSafeChecks colocated-tests names the failing test end to end', () => {
  const { dir } = runNodeTest({ 'c.test.mjs': noisy });
  const res = runSafeChecks({
    cwd: dir, repo: dir, changedFiles: ['c.test.mjs'], checkableDone: null,
    isSafeCheckCommand: () => false, tier: 3, buildCheck: false,
  });
  const r = res.find(x => x.name === 'colocated-tests');
  assert.ok(r && r.pass === false, JSON.stringify(res));
  assert.match(r.detail, /^not ok: the real failure/);
  assert.doesNotMatch(r.detail, /review-write-guard/);
});

test('detail: many long-named failures still name tests inside land.yml\'s 300-char REASON (BRO-5937)', () => {
  const long = n => `probe ${n} asserts the scheduled recheck saw ${'x'.repeat(70)}`;
  const body = `import { test } from 'node:test';
import assert from 'node:assert/strict';
${[1, 2, 3, 4, 5, 6].map(n => `test(${JSON.stringify(long(n))}, () => { assert.ok(false, 'first-assertion-${n}'); });`).join('\n')}
`;
  const { err } = runNodeTest({ 'e.test.mjs': body });
  const d = tapDetail(err);
  assert.ok(d.length <= 300, `detail is ${d.length} chars`);
  assert.match(d, /^not ok: probe 1 asserts/);
  assert.match(d, /\(\+\d+ more\)/);
  assert.match(d, /first failure: first-assertion-1/);
  // The same cut land.yml applies keeps the name and the message.
  assert.equal(d.replace(/\r?\n/g, ' ').slice(0, 300), d);
});

test('tapDetail names the NEW-since-main failures, not the pre-existing ones (BRO-5937)', () => {
  const stdout = [
    'not ok 1 - old failure that already fails on main',
    '  ---', '  error: old cause', '  ...',
    '✗ post-merge test floor: NEW since origin/main — this merge introduced or exposed these, BLOCKING:',
    '   1 failure(s):',
    '    - scripts/x.test.mjs::brand new failure',
  ].join('\n');
  const d = tapDetail({ stdout });
  assert.match(d, /brand new failure/);
  assert.doesNotMatch(d, /old failure/);
});

// BRO-7138: a failed `npx tsc --noEmit` printed its TS2307 on stdout and only
// npm's update notice on stderr; the detail used to be the notice alone.
test('defaultDetail: npm chatter on stderr does not hide the real error on stdout', () => {
  const err = {
    stderr: 'npm notice\nnpm notice New major version of npm available! 10.9.9 -> 12.2.2\nnpm warn exec x\n',
    stdout: "src/lib/cast.ts(3,22): error TS2307: Cannot find module '../../data/cast-manifest.json'",
  };
  assert.match(defaultDetail(err), /^src\/lib\/cast\.ts.*TS2307/);
  assert.equal(defaultDetail({ stderr: 'real stderr error', stdout: 'out' }), 'real stderr error');
  assert.equal(defaultDetail({ stderr: 'npm notice only' }), 'npm notice only');
});

// BRO-8394: validate-data style output, 50 warnings then the real error.
test('defaultDetail surfaces an ERROR line that falls outside the 400-char head', () => {
  const warn = Array.from({ length: 50 }, (_, i) => `⚠️  WARNING: something minor ${i}`).join('\n');
  const err = { stderr: `${warn}\n❌ ERROR: show foo-2026 missing venue\n`, stdout: '' };
  const d = defaultDetail(err);
  assert.match(d, /^❌ ERROR: show foo-2026 missing venue \| ⚠️  WARNING: something minor 0/);
  // unchanged when there is no error line, or it is already in the head
  const quiet = { stderr: warn, stdout: '' };
  assert.equal(defaultDetail(quiet), warn.slice(0, 400));
  const early = { stderr: '❌ ERROR: early\n' + warn, stdout: '' };
  assert.equal(defaultDetail(early), early.stderr.slice(0, 400));
});

test('defaultDetail keeps the whole 400-char head and ignores the unchosen stream (BRO-8394 review)', () => {
  const stderr = 'x'.repeat(400) + `\n${'❌ ERROR: '.padEnd(150, 'e')}\n❌ ERROR: b\n❌ ERROR: c\n❌ ERROR: d`;
  const d = defaultDetail({ stderr, stdout: 'AssertionError: from passing log' });
  assert.ok(d.endsWith(stderr.slice(0, 400)), 'head intact at the end');
  assert.doesNotMatch(d, /AssertionError/);
  assert.ok(d.length <= 400 + 305 + 3);
  assert.equal(d.split(' | ').length, 4, '3 promoted lines + head');
});

test('defaultDetail matches error markers past col 120 and fills slots after an oversized line (BRO-8394 ship-check)', () => {
  const filler = 'w'.repeat(500);
  const long = `${'p'.repeat(150)} ERROR: late marker`;
  const err = { stderr: `${filler}\n${long}\n${long}x\n${long}y\nERROR: short root cause`, stdout: '' };
  const d = defaultDetail(err);
  assert.match(d, /ERROR: short root cause/);
  assert.ok(d.startsWith('pppp'), 'long line with marker past col 120 is promoted');
});

// BRO-9154: the runner's own --allow-* flags make Node warn on stderr for every
// command; that warning hid the real stdout reason (BRO-8711's refusal showed only it).
test("defaultDetail: Node's runner SecurityWarning on stderr does not hide the real output on stdout", () => {
  const err = {
    stderr: '(node:32137) SecurityWarning: The flag --allow-child-process must be used with extreme caution. It could invalidate the permission model.\n(Use `node --trace-warnings ...` to show where the warning was created)\n',
    stdout: 'ok   openRuns: 0 fail\nFAIL roundupExcerpts: 1 fail\n  fail no review-texts at /tmp/x/main/data/review-texts (--require-review-texts)\n',
  };
  const d = defaultDetail(err);
  assert.match(d, /no review-texts at/);
  assert.doesNotMatch(d, /SecurityWarning/);
  const { envCauseOf } = require('./check-env-cause.js');
  assert.equal(envCauseOf(d)?.key, 'private-texts-absent');
  // A real stderr error after the warning is still what the reason shows.
  const real = { stderr: err.stderr + 'TypeError: x is not a function\n', stdout: 'noise' };
  assert.match(defaultDetail(real), /TypeError: x is not a function/);
  // Only noise and no stdout: the exec message, not the warning.
  const quiet = { stderr: err.stderr, stdout: '', message: 'Command failed: node x.js\n' + err.stderr };
  assert.equal(defaultDetail(quiet), 'Command failed: node x.js');
  // The FAIL line past the 400-char head is still promoted into the detail.
  const long = { stderr: err.stderr, stdout: 'ok   x: 0 fail\n'.repeat(40) + '  FAIL no review-texts at /w/data/review-texts (--require-review-texts)\n' };
  assert.equal(envCauseOf(defaultDetail(long))?.key, 'private-texts-absent');
});
