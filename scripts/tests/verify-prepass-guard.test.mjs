// BRO-8525 class guard: an acceptance check must be able to fail before the work.
// Requires the real functions (CLAUDE.md §15). Each block fails with its fix reverted:
//   filing refusal  -> createLinearIssue stops throwing GENERIC_VERIFY / PREPASSED_VERIFY
//   Done gate       -> checkLinearDoneTransition allows a close on a marked VERIFY
//   nightly recheck -> decideAutoClose closes on a marked / whole-suite command
//   sweep           -> buildReport loses the generic and prepassed counts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
{
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-ledger-'));
  process.env.INTAKE_LEDGER_PATH = path.join(dir, 'intake-ledger.jsonl');
  // The Done gate reads the live recurrence snapshot unless pointed elsewhere: keep this file off live data (land live-data-lane).
  fs.writeFileSync(path.join(dir, 'recurrence-classes.json'), '{}');
  process.env.RECURRENCE_CLASSES_PATH = path.join(dir, 'recurrence-classes.json');
  test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
}
// Done gate / filing code may read data/shows.json: point it at a fixture (land live-data-lane).
process.on('exit', require('../lib/shows-json-fixture.js').useShowsFixture([]));
const guard = require('../lib/verify-prepass-guard.js');
// The oracle needs a checkout with node_modules (its own, or the main checkout's); a bare CI tip has neither, where it correctly reports unverifiable.
function hasNodeModules() {
  const fs = require('node:fs'); const path = require('node:path');
  const repo = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  if (fs.existsSync(path.join(repo, 'node_modules'))) return true;
  const r = require('node:child_process').spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, encoding: 'utf8' });
  return r.status === 0 && fs.existsSync(path.join(path.dirname(r.stdout.trim()), 'node_modules'));
}
const { createLinearIssue } = require('../lib/linear-issue-create.js');
const { checkLinearDoneTransition } = require('../lib/linear-done-gate.js');
const { decideAutoClose, isStrongAutoCloseCommand } = require('../lib/autonomous-recheck-core.js');
const { buildReport } = require('../sweep-open-backlog-acceptance.js');

const body = (cmd) => `## Problem\nx\n\n## Acceptance criteria\n\nVERIFY: ${cmd}\n`;
const SPECIFIC = 'node --test scripts/lib/review-guards.test.mjs';

test('isGenericVerify: project-wide checks are generic, file-specific checks are not', () => {
  for (const c of ['node scripts/validate-data.js', 'npx tsc --noEmit', 'npm run lint', 'npx next lint', 'npm test', 'node --test', 'node --test scripts/']) {
    assert.equal(guard.isGenericVerify(c), true, c);
  }
  for (const c of [SPECIFIC, 'node --test a.test.mjs b.test.mjs', 'node scripts/check-health-row-absent.js --row=x']) {
    assert.equal(guard.isGenericVerify(c), false, c);
  }
});

test('marker round trip, and it matches only the same command', () => {
  const m = guard.buildPrepassMarker({ sha: 'abc1234', cmd: SPECIFIC, reason: 'sweep found it passing' });
  assert.deepEqual(guard.parsePrepassMarkers(['intro\n' + m]).map((x) => x.cmd), [SPECIFIC]);
  assert.equal(guard.isPrepassed(SPECIFIC, [m]), true);
  assert.equal(guard.isPrepassed('node --test scripts/lib/other.test.mjs', [m]), false);
  assert.equal(guard.isPrepassed(SPECIFIC, ['no marker here']), false);
});

test('filingVerifyFinding: generic needs no run; pass refuses; fail and unknown fail open', () => {
  assert.equal(guard.filingVerifyFinding(body('node scripts/validate-data.js')).kind, 'generic');
  const pass = guard.filingVerifyFinding(body(SPECIFIC), { run: () => ({ status: 'pass', sha: 'abc' }) });
  assert.equal(pass.kind, 'prepassed');
  assert.equal(pass.sha, 'abc');
  assert.equal(guard.filingVerifyFinding(body(SPECIFIC), { run: () => ({ status: 'fail' }) }), null);
  assert.equal(guard.filingVerifyFinding(body(SPECIFIC), { run: () => ({ status: 'unverifiable' }) }), null);
  assert.equal(guard.filingVerifyFinding(body(SPECIFIC), {}), null, 'no runner: cannot tell, fail open');
  assert.equal(guard.filingVerifyFinding('no acceptance section'), null);
});

const never = () => { throw new Error('no Linear call expected'); };

test('createLinearIssue refuses a session card with a generic VERIFY (GENERIC_VERIFY)', async () => {
  await assert.rejects(
    () => createLinearIssue({ title: 'BRO-8525 fixture generic', dispatch: true, source: 'session', description: body('node scripts/validate-data.js'), client: { getTeam: never }, runPrepass: () => ({ status: 'fail' }) }),
    (err) => { assert.equal(err.code, 'GENERIC_VERIFY'); assert.match(err.message, /Nothing was filed/); return true; },
  );
});

test('createLinearIssue refuses a session card whose VERIFY already passes (PREPASSED_VERIFY)', async () => {
  await assert.rejects(
    () => createLinearIssue({ title: 'BRO-8525 fixture prepass', dispatch: true, source: 'session', description: body(SPECIFIC), client: { getTeam: never }, runPrepass: () => ({ status: 'pass', sha: 'abc' }) }),
    (err) => { assert.equal(err.code, 'PREPASSED_VERIFY'); assert.match(err.message, /verify-already-passes/); return true; },
  );
});

const STATES = [{ id: 'todo-1', name: 'Todo', type: 'unstarted' }, { id: 'backlog-1', name: 'Backlog', type: 'backlog' }];
function withTeam(fn) {
  const linearClient = require('../lib/linear-client.js');
  const real = linearClient.getTeam;
  linearClient.getTeam = async () => ({ id: 'team-1', states: { nodes: STATES } });
  return fn().finally(() => { linearClient.getTeam = real; });
}
function fakeBoard() {
  const board = { created: [] };
  board.client = {
    findOpenIssueByTitle: async () => null,
    listOpenIssueTitles: async () => [],
    listRecentIssues: async () => [],
    addComment: async () => {},
    createIssue: async (input) => {
      const issue = { id: 'new-1', identifier: 'BRO-N1', title: input.title, description: input.description, state: { name: 'Todo', type: 'unstarted' } };
      board.created.push(issue);
      return issue;
    },
  };
  return board;
}

test('createLinearIssue: a check that fails before the work files normally, with no marker', () => withTeam(async () => {
  const board = fakeBoard();
  await createLinearIssue({ title: 'BRO-8525 fixture red-first', dispatch: true, source: 'session', description: body(SPECIFIC), client: board.client, runPrepass: () => ({ status: 'fail' }) });
  assert.equal(board.created.length, 1);
  assert.equal(guard.parsePrepassMarkers([board.created[0].description]).length, 0);
}));

test('createLinearIssue: the override files the card and writes a VERIFY-PREPASSED marker into its description', () => withTeam(async () => {
  const board = fakeBoard();
  await createLinearIssue({
    title: 'BRO-8525 fixture override', dispatch: true, source: 'session', description: body(SPECIFIC), client: board.client,
    verifyAlreadyPasses: 'delayed-effect probe, kept on purpose', runPrepass: () => ({ status: 'pass', sha: 'cafe123' }),
  });
  assert.equal(board.created.length, 1);
  assert.equal(guard.isPrepassed(SPECIFIC, [board.created[0].description]), true);
  assert.match(board.created[0].description, /VERIFY-PREPASSED: cafe123/);
}));

test('createLinearIssue: a too-short override reason does not override', async () => {
  await assert.rejects(
    () => createLinearIssue({ title: 'BRO-8525 fixture short', dispatch: true, source: 'session', description: body(SPECIFIC), client: { getTeam: never }, verifyAlreadyPasses: 'ok', runPrepass: () => ({ status: 'pass' }) }),
    (err) => err.code === 'PREPASSED_VERIFY',
  );
});

test('createLinearIssue: a generic VERIFY has no override', async () => {
  await assert.rejects(
    () => createLinearIssue({ title: 'BRO-8525 fixture generic override', dispatch: true, source: 'session', description: body('npx tsc --noEmit'), client: { getTeam: never }, verifyAlreadyPasses: 'a long enough reason here', runPrepass: () => ({ status: 'pass' }) }),
    (err) => err.code === 'GENERIC_VERIFY',
  );
});

test('createLinearIssue: automated sources are never refused (the alert router drops an alert whose create throws)', async () => {
  await assert.rejects(
    () => createLinearIssue({ title: 'BRO-8525 fixture automated', dispatch: true, source: 'workflow:digest', description: body('node scripts/validate-data.js'), client: { getTeam: never }, runPrepass: () => ({ status: 'pass' }) }),
    (err) => { assert.notEqual(err.code, 'GENERIC_VERIFY'); assert.notEqual(err.code, 'PREPASSED_VERIFY'); return true; },
  );
});

const MARK = guard.buildPrepassMarker({ sha: 'abc1234', cmd: SPECIFIC, reason: 'filed passing' });
const okExec = { allowed: true, verdict: 'verify-cmd-passed' };

test('Done gate: a close riding on a VERIFY-PREPASSED command is refused', () => {
  const r = checkLinearDoneTransition({ targetStateType: 'completed', description: `${body(SPECIFIC)}\n${MARK}`, verifyCmdEvidence: () => okExec });
  assert.equal(r.allowed, false);
  assert.equal(r.verdict, 'verify-prepassed');
});

test('Done gate: the same card without the marker still closes on its green VERIFY', () => {
  const r = checkLinearDoneTransition({ targetStateType: 'completed', description: body(SPECIFIC), verifyCmdEvidence: () => okExec });
  assert.equal(r.allowed, true);
});

test('Done gate: a newer, different VERIFY is accepted even with the marker on file', () => {
  const next = 'node --test scripts/tests/verify-prepass-guard.test.mjs';
  const r = checkLinearDoneTransition({
    targetStateType: 'completed', description: `${body(SPECIFIC)}\n${MARK}`, existingComments: [`VERIFY: ${next}`], verifyCmdEvidence: () => okExec,
  });
  assert.equal(r.allowed, true);
  assert.equal(r.cmd, next);
});

test('Done gate: VERIFY_PREPASS_DONE_GATE=advisory downgrades the refusal to a warning', () => {
  const was = process.env.VERIFY_PREPASS_DONE_GATE;
  process.env.VERIFY_PREPASS_DONE_GATE = 'advisory';
  try {
    const r = checkLinearDoneTransition({ targetStateType: 'completed', description: `${body(SPECIFIC)}\n${MARK}`, verifyCmdEvidence: () => okExec });
    assert.equal(r.allowed, true);
    assert.match(r.warning, /VERIFY-PREPASSED/);
  } finally { if (was === undefined) delete process.env.VERIFY_PREPASS_DONE_GATE; else process.env.VERIFY_PREPASS_DONE_GATE = was; }
});

const NOW = new Date('2026-12-01T00:00:00Z');
const stamp = 'RECHECK-AFTER: 2026-11-20 (measure after a week)';
const card = (notes) => ({ stateType: 'backlog', notes, comments: [stamp] });
const decide = (cmd, notes) => decideAutoClose({ card: card(notes), target: { cardId: 'BRO-1', verifyCmd: cmd, skip: null }, result: { status: 'pass', detail: null }, now: NOW });

test('recheck auto-close: control case closes on a specific passing test', () => {
  assert.equal(decide(SPECIFIC, body(SPECIFIC)).close, true);
});

test('recheck auto-close: refuses a command the card was filed passing on', () => {
  const v = decide(SPECIFIC, `${body(SPECIFIC)}\n${MARK}`);
  assert.equal(v.close, false);
  assert.match(v.reason, /VERIFY-PREPASSED/);
});

test('recheck auto-close: a whole-suite node --test is not a strong command', () => {
  assert.equal(isStrongAutoCloseCommand('node --test'), false);
  assert.equal(isStrongAutoCloseCommand('node --test scripts/'), false);
  assert.equal(isStrongAutoCloseCommand(SPECIFIC), true);
});

test('sweep report counts generic and pre-passing cards', () => {
  const rows = [
    { cardId: 'BRO-1', name: 'a', verifyCmd: 'node scripts/validate-data.js', status: 'pass' },
    { cardId: 'BRO-2', name: 'b', verifyCmd: SPECIFIC, status: 'pass' },
    { cardId: 'BRO-3', name: 'c', verifyCmd: SPECIFIC, status: 'pass' },
    { cardId: 'BRO-4', name: 'd', verifyCmd: 'node --test x.test.mjs', status: 'fail' },
  ];
  const r = buildReport({ generatedAt: 'x', totalCandidates: 4, eligibleCandidates: 4, results: rows, landings: [{ branch: 'land/bro-3-fix', sha: 'deadbeef', ts: 't' }] });
  assert.equal(r.counts.generic, 1);
  assert.deepEqual(r.genericVerify.map((c) => c.id), ['BRO-1']);
  assert.ok(r.prepassed.some((c) => c.id === 'BRO-2'));
  assert.ok(!r.prepassed.some((c) => c.id === 'BRO-1'), 'a generic passing card is counted as generic only, never marked prepassed');
  assert.ok(!r.prepassed.some((c) => c.id === 'BRO-3'), 'a card with a landing naming it is not pre-passing');
});

test('defaultRunPrepass: really runs the command in an origin/main worktree (never silently unverifiable in a worktree without node_modules)', { skip: !require('node:child_process').spawnSync('git', ['rev-parse', '--verify', '-q', 'origin/main']).stdout?.length || !hasNodeModules() }, () => {
  // The oracle shares the box with ~128 parallel test files in the land check: a loaded run can time out, so judge the best of 3.
  let r = { status: 'unverifiable' };
  for (let i = 0; i < 3 && r.status === 'unverifiable'; i++) r = guard.defaultRunPrepass('node --test scripts/tests/linear-brain-unknown-flags.test.mjs', { timeoutMs: 170000 });
  assert.notEqual(r.status, 'unverifiable', 'the oracle must execute, or the filing guard never fires');
  assert.match(String(r.sha), /^[0-9a-f]{7,40}$/);
  assert.equal(guard.defaultRunPrepass('node --test scripts/tests/does-not-exist-bro8525.test.mjs', {}).status, 'unverifiable', 'a path absent from main fails open');
});

test('classifier: card-specific npm scripts and --import setup files are judged correctly (review findings)', () => {
  assert.equal(guard.isGenericVerify('npm run test:bro8525'), false);
  assert.equal(guard.isGenericVerify('npm run lint:ci'), false);
  assert.equal(guard.isGenericVerify('npm test'), true);
  assert.equal(guard.isGenericVerify('npm run build'), true);
  assert.equal(guard.isWholeSuiteNodeTest('node --test --import ./setup.mjs'), true);
  assert.equal(guard.isWholeSuiteNodeTest('node --test --import ./setup.mjs scripts/a.test.mjs'), false);
});

test('review fixes: quoted paths, --loader/--test-reporter values, unreadable ledger marks nothing, recheck honours the kill switch', () => {
  assert.equal(guard.isWholeSuiteNodeTest('node --test "tests/unit/foo.test.mjs"'), false, 'quoted file is a specific test');
  assert.equal(guard.isWholeSuiteNodeTest('node --test --test-reporter=./custom.js'), true, 'a reporter file is not the test');
  const rows = [{ cardId: 'BRO-1', name: 'x', status: 'pass', verifyCmd: 'node --test scripts/a.test.mjs' }];
  const base = { generatedAt: 'now', totalCandidates: 1, eligibleCandidates: 1, results: rows, fetchTruncated: false, fetchError: null };
  const sweep = require('../sweep-open-backlog-acceptance.js');
  assert.equal(sweep.buildReport({ ...base, landings: null }).counts.prepassed, 0, 'unreadable ledger: no guess');
  assert.equal(sweep.buildReport({ ...base, landings: [] }).counts.prepassed, 1, 'readable and empty: marked');
  const cmd = 'node --test scripts/a.test.mjs';
  const marked = 'VERIFY-PREPASSED: abc `' + cmd + '` | r';
  assert.equal(decide(cmd, marked).close, false, 'marked: refused');
  const prev = process.env.VERIFY_PREPASS_DONE_GATE;
  process.env.VERIFY_PREPASS_DONE_GATE = 'advisory';
  try {
    assert.equal(decide(cmd, marked).close, true, 'advisory kill switch: the recheck stops refusing too');
  } finally { if (prev === undefined) delete process.env.VERIFY_PREPASS_DONE_GATE; else process.env.VERIFY_PREPASS_DONE_GATE = prev; }
});

test('Done gate reads past the newest 20 comments: a marker on comment 3 of 25 still refuses the close', async () => {
  const cmd = 'node --test scripts/a.test.mjs';
  const mk = (i) => ({ body: i === 3 ? `VERIFY-PREPASSED: abc \`${cmd}\` | filed passing` : `comment ${i}`, createdAt: new Date(2026, 10, 1, 0, i).toISOString() });
  const all = Array.from({ length: 25 }, (_, i) => mk(i + 1));
  const issue = { identifier: 'BRO-1', comments: { nodes: all.slice(-20).reverse() } };
  assert.equal(issue.comments.nodes.length, 20);
  const newest20 = await guard.gateCommentBodies(issue, null);
  assert.equal(guard.isPrepassed(cmd, newest20), false, 'control: the marker is outside the newest-20 window');
  const full = await guard.gateCommentBodies(issue, async () => all.slice().reverse());
  assert.equal(guard.isPrepassed(cmd, full), true, 'full read finds the marker');
  const failing = await guard.gateCommentBodies(issue, async () => { throw new Error('api down'); });
  assert.equal(failing.length, 20, 'a failed read keeps the newest-20 read');
  const gate = checkLinearDoneTransition({
    targetStateType: 'completed', description: body(cmd), commentText: '', existingComments: full,
    verifyEvidence: () => ({ verified: false, definite: false }),
    verifyCmdEvidence: () => ({ allowed: true, verdict: 'cmd-passed', cmd, cmdExecution: { ran: true } }),
    pathsOnMain: () => true, identifier: 'BRO-1', title: 't', landedFiles: [],
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.verdict, 'verify-prepassed');
});

test('review fixes (ship-check): a glob or a --test-name-pattern value is a whole suite, one named file is not', () => {
  assert.equal(guard.isWholeSuiteNodeTest('node --test scripts/tests/*.test.mjs'), true);
  assert.equal(guard.isWholeSuiteNodeTest('node --test --test-name-pattern=foo.js'), true);
  assert.equal(guard.isWholeSuiteNodeTest('node --test scripts/tests/a.test.mjs'), false);
});

test('sweep markPrepassed reads past the newest 20 comments: an old marker is not duplicated', async () => {
  const { markPrepassed } = require('../sweep-open-backlog-acceptance.js');
  const cmd = 'node --test scripts/a.test.mjs';
  const old = { body: `VERIFY-PREPASSED: abc \`${cmd}\` | earlier`, createdAt: new Date(2026, 10, 1).toISOString() };
  const newest = Array.from({ length: 20 }, (_, i) => ({ body: `c${i}`, createdAt: new Date(2026, 10, 2, 0, i).toISOString() }));
  const posted = [];
  const client = {
    getIssue: async () => ({ id: 'u1', identifier: 'BRO-1', description: 'd', comments: { nodes: newest.slice().reverse() } }),
    listIssueComments: async () => new Map([['BRO-1', [old, ...newest].reverse()]]),
    createComment: async (id, text) => { posted.push(text); },
  };
  const marked = await markPrepassed({ prepassed: [{ id: 'BRO-1', verifyCmd: cmd }], checkoutSha: 'abc' }, { client });
  assert.deepEqual(marked, []);
  assert.equal(posted.length, 0, 'no duplicate marker comment');
});

test('linear-session report reads the Done-gate comments through gateCommentBodies (class guard: both close paths see an old marker)', async () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(new URL('../linear-session.js', import.meta.url), 'utf8');
  assert.match(src, /gateCommentBodies\(/, 'cmdReport must use the full comment read');
  assert.doesNotMatch(src, /const existingComments = sortedCommentBodies\(issue\)/, 'bare newest-20 read must not come back');
});

// ---- Takeover additions (BRO-8525): compound VERIFY, claim happy path, report refusal path ----

test('isGenericVerify judges the LAST real command of a compound VERIFY (cd and VAR= prefixes dropped)', () => {
  for (const c of ['cd x && npm test', 'FOO=1 npm test', 'cd x; FOO=1 BAR=2 npx tsc --noEmit', 'cd a && cd b && node --test', 'cd "my dir" && npm test', 'FOO="a b" npm test', 'npm test; echo done', 'npm test && echo ok', 'cd x && node --test']) {
    assert.equal(guard.isGenericVerify(c), true, c);
  }
  for (const c of ['cd x && node --test scripts/tests/foo.test.mjs', 'FOO=1 node scripts/check-health-row-absent.js --row=x', 'npm test && node scripts/check-health-row-absent.js --row=x']) {
    assert.equal(guard.isGenericVerify(c), false, c);
  }
  const armed = (cmd) => ({ armed: true, cmd });
  assert.equal(guard.filingVerifyFinding(body('x'), { evaluate: () => armed('cd x && npm test') }).kind, 'generic');
  assert.equal(guard.filingVerifyFinding(body('x'), { evaluate: () => armed('cd x && node --test scripts/tests/foo.test.mjs') }), null);
});

test('claim happy path: a VERIFY that really fails, or cannot be run, files with no prepassed marker', () => withTeam(async () => {
  for (const status of ['fail', 'unverifiable']) {
    const board = fakeBoard();
    await createLinearIssue({ title: `BRO-8525 fixture happy ${status}`, dispatch: true, source: 'session', description: body(SPECIFIC), client: board.client, runPrepass: () => ({ status }) });
    assert.equal(board.created.length, 1, status);
    assert.equal(guard.parsePrepassMarkers([board.created[0].description]).length, 0, status);
    assert.equal(guard.isPrepassed(SPECIFIC, [board.created[0].description]), false, status);
  }
}));

test('report refusal path: a close whose own VERIFY failed is refused as own-verify-failed', () => {
  const r = checkLinearDoneTransition({
    targetStateType: 'completed', description: body(SPECIFIC),
    verifyCmdEvidence: () => ({ allowed: false, verdict: 'own-verify-failed', reason: 'VERIFY exited 1' }),
  });
  assert.equal(r.allowed, false);
  assert.equal(r.verdict, 'own-verify-failed');
});
