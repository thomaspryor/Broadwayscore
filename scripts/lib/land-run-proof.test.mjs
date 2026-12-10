// BRO-9138: land-time run proof (advisory). Pins judgeRunProof / evidenceIn / commandRunsFile on the real exports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeRunProof, evidenceIn, commandRunsFile, formatRunProof, executedCommand } from './land-run-proof.mjs';
import { workflowScriptIndex } from './landed-change-proof.mjs';

// The real index builder over a tiny workflow set: x.js and y.js run by nightly.yml; z.js only by test.yml (excluded).
const index = workflowScriptIndex({
  'nightly.yml': 'jobs:\n  a:\n    steps:\n      - run: node scripts/x.js --live\n      - run: node scripts/y.js\n',
  'test.yml': 'jobs:\n  t:\n    steps:\n      - run: node scripts/z.js\n',
});
const commit = (sha, body, files) => ({ sha, body, files: files.map((f) => (typeof f === 'string' ? { status: 'M', path: f } : f)) });
const verdicts = (r) => Object.fromEntries(r.files.map((f) => [f.file, f.verdict]));

test('an edited runnable script with no run record is missing', () => {
  const r = judgeRunProof({ commits: [commit('a1', 'fix: x\n', ['scripts/x.js'])], index });
  assert.equal(r.status, 'missing');
  assert.deepEqual(verdicts(r), { 'scripts/x.js': 'missing' });
});

test('EXECUTED: a real run of the script in the editing commit proves it', () => {
  const r = judgeRunProof({ commits: [commit('a1', 'fix: x\n\nEXECUTED: node scripts/x.js --dry-run — 12 rows, 0 errors\n', ['scripts/x.js'])], index });
  assert.equal(r.status, 'ok');
  assert.deepEqual(verdicts(r), { 'scripts/x.js': 'run' });
});

test('a run recorded before the last edit does not count; one after it does', () => {
  const early = commit('a1', 'EXECUTED: node scripts/x.js --dry-run — ok\n', ['scripts/x.js']);
  const edit = commit('a2', 'fix again\n', ['scripts/x.js']);
  assert.equal(judgeRunProof({ commits: [early, edit], index }).status, 'missing');
  const later = commit('a3', 'docs\n\nEXECUTED: timeout 300 node ./scripts/x.js --dry-run — ok\n', ['README.md']);
  assert.equal(judgeRunProof({ commits: [early, edit, later], index }).status, 'ok');
});

test('--help, --version, node --check and a mere mention are not runs', () => {
  for (const cmd of ['node scripts/x.js --help', 'node scripts/x.js --version', 'node --check scripts/x.js', 'grep -n foo scripts/x.js', 'echo scripts/x.js']) {
    assert.equal(commandRunsFile(cmd, 'scripts/x.js'), false, cmd);
  }
  assert.equal(commandRunsFile('FOO=1 node scripts/x.js --dry-run', 'scripts/x.js'), true);
  assert.equal(commandRunsFile('node scripts/x.js.bak', 'scripts/x.js'), false);
});

test('the script\'s own unit test under node --test is a run (the audit\'s safe-run proof)', () => {
  assert.equal(commandRunsFile('node --test scripts/x.test.mjs', 'scripts/x.js'), true);
  assert.equal(commandRunsFile('node --test scripts/tests/x.test.mjs', 'scripts/x.js'), true);
  assert.equal(commandRunsFile('node --test scripts/other.test.mjs', 'scripts/x.js'), false);
});

test('NO-LIVE-RUN: scoped money/email reason covers its file; a schedule-only reason does not', () => {
  const ok = judgeRunProof({ commits: [commit('a1', 'NO-LIVE-RUN: scripts/x.js: running it emails every subscriber\n', ['scripts/x.js', 'scripts/y.js'])], index });
  assert.deepEqual(verdicts(ok), { 'scripts/x.js': 'bypass', 'scripts/y.js': 'missing' });
  const cron = judgeRunProof({ commits: [commit('a1', 'NO-LIVE-RUN: scripts/x.js: it only runs on the nightly cron\n', ['scripts/x.js'])], index });
  assert.equal(cron.status, 'missing');
});

test('a bare NO-LIVE-RUN covers a single runnable script, never two', () => {
  const one = judgeRunProof({ commits: [commit('a1', 'NO-LIVE-RUN: it would spend paid scraper credits\n', ['scripts/x.js'])], index });
  assert.equal(one.status, 'ok');
  const two = judgeRunProof({ commits: [commit('a1', 'NO-LIVE-RUN: it would spend paid scraper credits\n', ['scripts/x.js', 'scripts/y.js'])], index });
  assert.equal(two.status, 'missing');
});

test('tests, libs, data, docs, deleted scripts and test.yml-only scripts are not judged', () => {
  const r = judgeRunProof({ commits: [commit('a1', 'chore\n', ['scripts/x.test.mjs', 'scripts/lib/foo.js', 'data/shows.json', 'docs/a.md', 'scripts/z.js', { status: 'D', path: 'scripts/y.js' }])], index });
  assert.equal(r.status, 'none');
  assert.equal(r.judged, 0);
});

test('evidence parsing: bold markdown, backticks and the em-dash split', () => {
  assert.equal(executedCommand('`node scripts/x.js --dry-run` — proved it'), 'node scripts/x.js --dry-run');
  const e = evidenceIn('**EXECUTED:** node scripts/x.js --dry-run -- fine\nNO-LIVE-RUN: short\n');
  assert.deepEqual(e.commands, ['node scripts/x.js --dry-run']);
  assert.deepEqual(e.bypass, []);
});

test('formatRunProof warns once per missing file with the fix', () => {
  const r = judgeRunProof({ commits: [commit('abcdef123456', 'x\n', ['scripts/x.js', 'scripts/y.js'])], index });
  const warns = formatRunProof(r).filter((l) => l.startsWith('::warning'));
  assert.equal(warns.length, 2);
  assert.match(warns[0], /EXECUTED: node scripts\/x\.js/);
  assert.match(warns[0], /nightly\.yml/);
});

test('land-local-check prints the run-proof report and never throws (advisory)', async () => {
  const { createRequire } = await import('node:module');
  const { printRunProof } = createRequire(import.meta.url)('./land-local-check.js');
  const logs = [];
  const orig = console.log;
  console.log = (m) => logs.push(String(m));
  try {
    printRunProof('b', 'h', () => ({ code: 0, stdout: 'land-run-proof: missing (1 ...)\n::warning title=BRO-9138 no run record (advisory)::scripts/x.js was edited' }));
    printRunProof('b', 'h', () => { throw new Error('spawn failed'); });
    printRunProof('b', 'h', () => ({ code: 1, stdout: '', stderr: 'timed out' }));
  } finally { console.log = orig; }
  assert.match(logs[0], /land-local-check: WARNING \(advisory, land\.yml shows the same\) scripts\/x\.js was edited/);
  assert.match(logs[1], /could not run \(spawn failed\); advisory/);
  assert.match(logs[2], /printed nothing \(exit 1: timed out\)/);
});

test('a scoped NO-LIVE-RUN with a too-short reason is refused, never downgraded to a bare bypass (ship-check finding)', () => {
  const short = judgeRunProof({ commits: [commit('a1', 'NO-LIVE-RUN: scripts/x.js: sends email\n', ['scripts/x.js'])], index });
  assert.equal(short.status, 'missing');
  const other = evidenceIn('NO-LIVE-RUN: scripts/x.js: sends email\n');
  assert.deepEqual(other.bypass, []);
});
