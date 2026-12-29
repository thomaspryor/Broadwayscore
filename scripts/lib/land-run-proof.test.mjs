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

// RULE21 BRO-9138 (class came back 2026-12-27): libs and workflow files were never judged, and the warning reached no session.
const wide = {
  index,
  libIndex: new Map([['scripts/lib/dep.js', ['nightly.yml']]]),
  libScripts: new Map([['scripts/lib/dep.js', ['scripts/x.js']]]),
  workflows: true,
};

test('BRO-9138: node flags with a separate value are still a real run', () => {
  assert.equal(commandRunsFile('node --import tsx --require /lab/harness.cjs scripts/x.js --dry-run', 'scripts/x.js'), true);
  assert.equal(commandRunsFile('node --import tsx --check scripts/x.js', 'scripts/x.js'), false);
  assert.equal(commandRunsFile('node other.js scripts/x.js', 'scripts/x.js'), false);
});

test('BRO-9138: libs and workflow files are judged only when asked (land.yml verdict unchanged)', () => {
  const c = [commit('a1', 'fix\n', ['scripts/lib/dep.js', '.github/workflows/nightly.yml'])];
  assert.equal(judgeRunProof({ commits: c, index }).status, 'none');
  assert.deepEqual(verdicts(judgeRunProof({ commits: c, ...wide })), { 'scripts/lib/dep.js': 'missing', '.github/workflows/nightly.yml': 'missing' });
  const run = [commit('a1', 'fix\n\nEXECUTED: node scripts/x.js --dry-run — ok\n', ['scripts/lib/dep.js', '.github/workflows/nightly.yml'])];
  assert.deepEqual(verdicts(judgeRunProof({ commits: run, ...wide })), { 'scripts/lib/dep.js': 'run', '.github/workflows/nightly.yml': 'missing' });
  const bare = [commit('a1', 'NO-LIVE-RUN: it would email every subscriber\n', ['.github/workflows/nightly.yml'])];
  assert.equal(judgeRunProof({ commits: bare, ...wide }).status, 'missing', 'a bare bypass never covers a workflow');
  const scoped = [commit('a1', 'NO-LIVE-RUN: .github/workflows/nightly.yml: it would email every subscriber\n', ['.github/workflows/nightly.yml'])];
  assert.equal(judgeRunProof({ commits: scoped, ...wide }).status, 'ok');
});

test('BRO-9138: sessionWarning names each kind with something that can be done; quiet when nothing is open', async () => {
  const { sessionWarning } = await import('./land-run-proof.mjs');
  const r = judgeRunProof({ commits: [commit('a1', 'fix\n', ['scripts/x.js', 'scripts/lib/dep.js', '.github/workflows/nightly.yml', '.github/workflows/land.yml'])], ...wide });
  const text = sessionWarning(r, wide);
  assert.match(text, /^run proof \(BRO-9138, advisory\): this land changes 3 file/);
  assert.match(text, /scripts\/x\.js: run it now/);
  assert.match(text, /scripts\/lib\/dep\.js: run a script that loads it, e\.g\. scripts\/x\.js/);
  assert.match(text, /nightly\.yml: after it lands, dispatch it/);
  assert.doesNotMatch(text, /land\.yml:/, 'the land runs land.yml itself');
  const libOnly = judgeRunProof({ commits: [commit('a1', 'fix\n', ['scripts/lib/dep.js'])], ...wide });
  assert.equal(sessionWarning(libOnly, { hasOwnTest: () => true }), null, 'the audit runs that lib\'s test itself');
  const wf = judgeRunProof({ commits: [commit('a1', 'fix\n', ['.github/workflows/nightly.yml'])], ...wide });
  assert.equal(sessionWarning(wf, { commentOnly: () => true }), null);
});

test('BRO-9138: only a money or email reason mutes the audit card; any other excuse does not', async () => {
  const { landBypasses } = await import('./land-run-proof.mjs');
  const muted = (line) => landBypasses([{ sha: 'a', body: `${line}\n`, files: ['scripts/x.js'] }], wide).size === 1;
  for (const why of ['no time to run it today', 'covered well enough by unit tests', 'too slow, see scripts/send-digest.js for why']) {
    assert.equal(muted(`NO-LIVE-RUN: scripts/x.js: ${why}`), false, why);
    assert.equal(muted(`NO-LIVE-RUN: ${why}`), false, `bare: ${why}`);
  }
  assert.equal(muted('NO-LIVE-RUN: scripts/x.js: calls a paid model on live data'), true);
  assert.equal(muted('NO-LIVE-RUN: it would email every subscriber'), true);
  assert.equal(muted('NO-LIVE-RUN: scripts/x.js: calls the live API and emails the owner'), true, 'emails, not only email');
});

test('BRO-9138: landBypasses honours NO-LIVE-RUN across one session, never EXECUTED:, never another session', async () => {
  const { landBypasses } = await import('./land-run-proof.mjs');
  const S1 = 'Claude-Session: https://claude.ai/code/session_1\n';
  const by = landBypasses([
    { sha: 'a', body: `fix\n\n${S1}`, files: ['scripts/x.js'] },
    { sha: 'other', body: 'fix\n', files: ['scripts/x.js'] },
    { sha: 'b', body: `NO-LIVE-RUN: scripts/x.js: it emails every subscriber\n${S1}`, files: ['scripts/x.js', 'scripts/y.js'] },
    { sha: 'both', body: 'EXECUTED: node --test scripts/y.test.mjs — ok\nNO-LIVE-RUN: scripts/y.js: it emails every subscriber\n', files: ['scripts/y.js'] },
    { sha: 'ran', body: 'EXECUTED: node scripts/y.js --dry-run — ok\n', files: ['scripts/y.js'] },
  ], wide);
  assert.deepEqual([...by].map(([sha, f]) => [sha, [...f]]), [['a', ['scripts/x.js']], ['b', ['scripts/x.js']], ['both', ['scripts/y.js']]]);
});
