// BRO-9895: 21 started cards sat with nobody on them because automatic closers and the reclaim
// sweep each left them to the other. These pin the ways out.
import { realNowMs } from '../helpers/clock-shift.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'fixture-show', title: 'Fixture Show', category: 'broadway', status: 'open' }]));
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { rootCauseCloseCheck } = require('../../scripts/lib/linear-done-gate.js');
const closer = require('../../scripts/lib/stuck-card-closer.js');
const { buildAutoCloseComment } = require('../../scripts/lib/autonomous-recheck-core.js');
const { recoveredComment } = require('../../scripts/lib/board-closer.js');
const { isMachineComment } = require('../../scripts/lib/cloud-worker-pick.js');
const R = require('../../scripts/lib/linear-reclaim-abandoned.js');

const NOW = Date.parse('2026-12-25T00:00:00Z');
const candidate = { id: 'BRO-1', cmd: 'node --test a.test.mjs', testPath: 'a.test.mjs' };
const CHECK_CLOSES = {
  audit: closer.buildClosureComment({ candidate, sha: 'abcdef1234567', auditGeneratedAt: '2026-12-24' }),
  sweep: closer.buildSweepClosureComment(),
  backlog: closer.buildBacklogClosureComment({ candidate, sha: 'abcdef1234567', sweepGeneratedAt: '2026-12-24', checkoutSha: 'abcdef1' }),
  recheck: buildAutoCloseComment({ cmd: candidate.cmd, sha: 'abcdef1', runUrl: null, now: new Date(NOW) }),
  recovered: recoveredComment('Some row', null),
};
const gate = (commentText) => rootCauseCloseCheck({ identifier: 'BRO-1', title: 'Fix: the thing breaks', commentText, nowMs: NOW });

for (const [name, comment] of Object.entries(CHECK_CLOSES)) {
  test(`the ${name} closer is warned, never refused, for root-cause lines only the fixer could write`, () => {
    const r = gate(comment);
    if (r) assert.equal(r.blocking, false);
  });
}

test('a person, a session and the Codex runner still owe the lines', () => {
  for (const c of ['Done, all good.', '## Codex runner: landed\n\nreport', `Note\n${CHECK_CLOSES.sweep}`]) assert.equal(gate(c).blocking, true, c);
});

test('the closer\'s own notes never read as a person\'s answer', () => {
  for (const b of [closer.buildBounceComment({ candidate, priorBounces: 0, auditGeneratedAt: 'x' }), closer.buildSweepBounceComment({ priorBounces: 0 }),
    closer.buildSweepRefusedComment(), CHECK_CLOSES.audit]) assert.equal(isMachineComment(b), true, b.slice(0, 60));
  assert.equal(isMachineComment('This was BOUNCED by stuck-card-closer, please leave it'), false);
});

test('a ref whose tip failed its Land run holds the card for the resume window only', () => {
  const H = 3600e3;
  const run = { status: 'completed', conclusion: 'failure', head_sha: 'aaa' };
  assert.equal(R.tipRunFailed({ tip: 'aaa', latestRun: run }), true);
  assert.equal(R.tipRunFailed({ tip: 'aaa', latestRun: { ...run, conclusion: 'cancelled' } }), true, 'an evicted tip is dropped by the resume picker after the same week');
  for (const [tip, latestRun] of [['bbb', run], ['aaa', { ...run, conclusion: 'success' }], ['aaa', { ...run, status: 'in_progress' }], ['aaa', null]]) {
    assert.equal(R.tipRunFailed({ tip, latestRun }), false);
  }
  const issue = { identifier: 'BRO-1', title: 'x', description: '', priority: 2, updatedAt: new Date(NOW - 20 * 24 * H).toISOString(), state: { name: 'In Progress', type: 'started' }, labels: { nodes: [] } };
  const at = (ageMs, failedRunForTip) => R.reclaimDecision({ issue, comments: [], nowMs: NOW,
    landRefs: [{ ref: 'land/codex-bro-1', lastActivityAt: new Date(NOW - ageMs).toISOString(), failedRunForTip }] });
  assert.equal(at(R.FAILED_RUN_LIVE_MS - H, true).reason, 'live-land-ref');
  assert.equal(at(R.FAILED_RUN_LIVE_MS + H, false).reason, 'live-land-ref');
  const d = at(R.FAILED_RUN_LIVE_MS + H, true);
  assert.equal(d.action, 'todo');
  assert.match(R.buildReclaimComment(d, NOW), /resume from that branch/);
  // The worker is offered the branch for exactly this long, so the hold never ends before the offer does.
  assert.ok(R.FAILED_RUN_LIVE_MS >= require('../../scripts/lib/cloud-worker-pick.js').RESUME_WINDOW_MS);
});

test('the Codex prompt asks for every line the Done gate wants on a fix card', () => {
  const prompt = fs.readFileSync(path.join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  for (const f of ['ROOT-CAUSE:', 'CLASS-GUARD:', 'RED-THEN-GREEN:', 'COUSINS:', 'EFFECT:', 'NO-EFFECT-CHECK:']) assert.ok(prompt.includes(`\`${f}`), f);
});

test('clock shift: files move with the clock, for this process and for children on the real clock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockshift-'));
  try {
    const f = path.join(dir, 'x.mjs');
    fs.writeFileSync(f, `import fs, { statSync } from 'node:fs'; import { execFileSync } from 'node:child_process';
const t = ${JSON.stringify(path.join(dir, 't'))}; fs.writeFileSync(t, '');
const fresh = Math.abs(Date.now() - statSync(t).mtimeMs) < 60000 && Math.abs(Date.now() - (await fs.promises.stat(t)).mtimeMs) < 60000;
const h = new Date(Date.now() - 2 * 3600e3); fs.utimesSync(t, h, h);
const old = execFileSync('find', [t, '-mmin', '+110', '-mmin', '-130'], { encoding: 'utf8' }).trim() === t;
console.log(JSON.stringify({ fresh, old }));`);
    const r = spawnSync(process.execPath, ['--import', path.join(ROOT, 'tests/helpers/clock-shift.mjs'), f], { encoding: 'utf8', env: { ...process.env, BSC_CLOCK_SHIFT_DAYS: '30', BSC_CLOCK_SHIFT_FILES: '1' } });
    assert.deepEqual(JSON.parse(r.stdout), { fresh: true, old: true }, r.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('time-bomb audit: a finding needs both shifted runs to fail, and an unusable second run drops nothing', () => {
  const { keepConfirmed } = require('../../scripts/audit-time-bomb-tests.js');
  const cands = [{ key: 'a::real', name: 'real' }, { key: 'a::file times only', name: 'file times only' }];
  const run = { sawTap: true, status: 1, totals: { tests: 2 }, failures: new Map([['a::real', {}]]) };
  assert.deepEqual(keepConfirmed(cands, run).map((c) => c.name), ['real']);
  assert.equal(keepConfirmed(cands, { ...run, status: null }).length, 2);
  assert.equal(keepConfirmed(cands, { ...run, sawTap: false }).length, 2);
  assert.equal(keepConfirmed(cands, { ...run, totals: {} }).length, 2);
});

test('time-bomb audit: the confirming run puts a node child on the same clock as its test', () => {
  const { runSuite } = require('../../scripts/audit-time-bomb-tests.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockchild-'));
  try {
    const f = path.join(dir, 'child.test.mjs');
    fs.writeFileSync(f, `import { test } from 'node:test'; import assert from 'node:assert/strict'; import { execFileSync } from 'node:child_process';
test('child agrees', () => { assert.ok(Math.abs(Date.now() - Number(execFileSync('node', ['-e', 'console.log(Date.now())']))) < 60000); });`);
    assert.equal(runSuite(process.execPath, [], [f], 45).totals.fail, 1, 'the plain shifted run flags it');
    assert.equal(runSuite(process.execPath, [], [f], 45, { fileTimes: true }).totals.fail, 0, 'the confirming run clears it');
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('time-bomb audit: the confirming run dates a commit the test makes on the test\'s own clock, and still catches a fixed date (BRO-10489)', () => {
  const { runSuite } = require('../../scripts/audit-time-bomb-tests.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clockgit-'));
  try {
    const f = path.join(dir, 'git.test.mjs');
    fs.writeFileSync(f, `import { test } from 'node:test'; import assert from 'node:assert/strict'; import { execFileSync } from 'node:child_process';
const git = (...a) => execFileSync('git', ['-C', ${JSON.stringify(dir)}, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' });
test('a commit made now is recent', () => { git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'x'); assert.ok(Number(git('log', '-1', '--format=%ct')) * 1000 > Date.now() - 3600000); });
test('a fixed stamp goes stale', () => { assert.ok(Date.now() - ${realNowMs()} < 30 * 86400000); });`);
    const failed = (opts) => [...runSuite(process.execPath, [], [f], 45, opts).failures.values()].map((x) => x.name).sort();
    assert.deepEqual(failed({}), ['a commit made now is recent', 'a fixed stamp goes stale']);
    assert.deepEqual(failed({ fileTimes: true }), ['a fixed stamp goes stale']);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
