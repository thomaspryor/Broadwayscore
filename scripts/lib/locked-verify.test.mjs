// BRO-9010: a card's VERIFY is locked at filing; changing it needs VERIFY-CHANGE. Requires the REAL modules (rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const lv = require('./locked-verify.js');
const { checkLinearDoneTransition } = require('./linear-done-gate.js');
const { createLinearIssue } = require('./linear-issue-create.js');
const { analyzeDiff, lockedVerifyWeakeningWarning } = await import('./weakened-test-check.mjs');

const CMD = 'node --test scripts/lib/a-thing.test.mjs';
const OTHER = 'node --test scripts/lib/other.test.mjs';
const lock = lv.buildLockComment(CMD);
const desc = `## Acceptance criteria\n\nVERIFY: ${CMD}\n`;
const AFTER = Date.parse('2027-01-20T00:00:00Z');
const BEFORE = Date.parse('2026-12-10T00:00:00Z');
const gate = (o) => checkLinearDoneTransition({ targetStateType: 'completed', description: desc, existingComments: [lock], nowMs: AFTER, verifyEvidence: () => ({ verified: false, reason: 'none' }), verifyCmdEvidence: () => ({ allowed: true, verdict: 'pass', reason: 'ok' }), ...o });

test('lock comment is a line the VERIFY reader ignores, and round-trips', () => {
  assert.deepEqual(lv.parseLocks([lock]), [CMD]);
  const { evaluateVerifiability } = require('./verify-gate.js');
  assert.equal(evaluateVerifiability('plain text', [lock]).cmd, null);
});

test('unchanged VERIFY: no finding', () => {
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock], nowMs: AFTER }), null);
});

test('no lock (older card): fails open', () => {
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [], nowMs: AFTER }), null);
});

test('VERIFY changed by a later correction comment, no reason: blocking after arm date, advisory before', () => {
  const comments = [lock, `VERIFY (correction): ${OTHER}`];
  const a = lv.lockedVerifyCloseCheck({ description: desc, existingComments: comments, nowMs: AFTER });
  assert.equal(a.blocking, true);
  assert.equal(a.status, 'changed');
  const b = lv.lockedVerifyCloseCheck({ description: desc, existingComments: comments, nowMs: BEFORE });
  assert.equal(b.blocking, false);
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: comments, nowMs: AFTER, env: { LOCKED_VERIFY_GATE: 'advisory' } }).blocking, false);
});

test('VERIFY retracted or swapped for owner-judgment counts as removed (no one-line bypass)', () => {
  const r = lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock, 'VERIFY: retracted'], nowMs: AFTER });
  assert.equal(r.status, 'removed');
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock, 'VERIFY: owner-judgment'], nowMs: AFTER }).status, 'removed');
});

test('a VERIFY-CHANGE posted BEFORE the lock, or only in the description, does not pre-approve a later change', () => {
  const ch = `VERIFY (correction): ${OTHER}`;
  const reason = 'VERIFY-CHANGE: an old unrelated reason line';
  assert.ok(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [reason, lock, ch], nowMs: AFTER }));
  assert.ok(lv.lockedVerifyCloseCheck({ description: `${desc}\n${reason}`, existingComments: [lock, ch], nowMs: AFTER }));
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock, ch], commentText: reason, nowMs: AFTER }), null);
});

test('lock comments are ignored as the latest update by the board closer and freshness notice', () => {
  const { landBranchFromComments } = require('./board-closer.js');
  const land = { body: 'Landing: land/bro-1-x refused', createdAt: '2026-12-08T10:00:00Z' };
  assert.equal(landBranchFromComments([{ body: lock, createdAt: '2026-12-08T10:00:01Z' }, land]), landBranchFromComments([land]));
});

test('VERIFY-CHANGE with 15+ char reason clears it; a short one does not', () => {
  const ch = `VERIFY (correction): ${OTHER}`;
  assert.equal(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock, ch, 'VERIFY-CHANGE: the old test file was renamed in review'], nowMs: AFTER }), null);
  assert.ok(lv.lockedVerifyCloseCheck({ description: desc, existingComments: [lock, ch, 'VERIFY-CHANGE: fixed'], nowMs: AFTER }));
});

test('automated closers are exempt', () => {
  const marker = require('./red-cause-tag.js');
  assert.equal(typeof marker.isAutomatedClose, 'function');
});

test('RED THEN GREEN through the real Done gate: edited VERIFY refused, with reason accepted', () => {
  const edited = [lock, `VERIFY (correction): ${OTHER}`];
  const refused = gate({ existingComments: edited });
  assert.equal(refused.allowed, false);
  assert.equal(refused.verdict, 'locked-verify-changed');
  assert.match(refused.reason, /VERIFY-CHANGE/);
  assert.doesNotMatch(refused.reason, /--force/);
  const ok = gate({ existingComments: [...edited, 'VERIFY-CHANGE: the first check named a file that was renamed'] });
  assert.notEqual(ok.verdict, 'locked-verify-changed');
  assert.equal(gate({}).verdict === 'locked-verify-changed', false);
});

test('edited VERIFY is only a warning before the arm date', () => {
  const r = gate({ existingComments: [lock, `VERIFY (correction): ${OTHER}`], nowMs: BEFORE });
  assert.notEqual(r.allowed, false);
});

test('PR-EVIDENCE close path is still checked (evaluateVerifiability, not the done-semantics cmd)', () => {
  const r = gate({ existingComments: [lock, `VERIFY (correction): ${OTHER}`], commentText: 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/abcdef1234567)', verifyEvidence: () => ({ verified: true, reason: 'on main' }) });
  assert.equal(r.verdict, 'locked-verify-changed');
});

const STATES = [
  { id: 'backlog-1', name: 'Backlog', type: 'backlog' },
  { id: 'todo-1', name: 'Todo', type: 'unstarted' },
  { id: 'progress-1', name: 'In Progress', type: 'started' },
];
async function withTeam(fn) {
  const lc = require('./linear-client.js');
  const real = lc.getTeam;
  lc.getTeam = async () => ({ id: 'team-1', states: { nodes: STATES } });
  try { return await fn(); } finally { lc.getTeam = real; }
}
function fakeBoard() {
  const board = { comments: [], created: [] };
  board.client = {
    findOpenIssueByTitle: async () => null,
    listOpenIssueTitles: async () => [],
    listRecentIssues: async () => [],
    addComment: async (id, body) => { board.comments.push({ id, body }); },
    createIssue: async (input) => { const i = { id: 'n1', identifier: 'BRO-N1', title: input.title, description: input.description, priority: input.priority, state: { name: 'Todo', type: 'unstarted' } }; board.created.push(i); return i; },
  };
  return board;
}

test('createLinearIssue posts the lock at filing, only when an armed VERIFY exists', () => withTeam(async () => {
  const fs = require('fs');
  const { LEDGER_PATH } = require('./intake-breaker.js');
  const tag = `bro-9010-lock-test-${process.pid}`;
  try {
    const b = fakeBoard();
    await createLinearIssue({ title: `${tag} with verify`, description: `## Problem\nx\n\nVERIFY: \`${CMD}\``, dispatch: true, priority: 1, client: b.client, reuseTwin: true, source: 'session' });
    assert.equal(b.comments.length, 1);
    assert.deepEqual(lv.parseLocks([b.comments[0].body]), [CMD]);
    const n = fakeBoard();
    await createLinearIssue({ title: `${tag} no verify`, description: '## Problem\nnothing runnable', park: 'needs the owner call on spend', client: n.client, reuseTwin: true, source: 'session' });
    assert.equal(n.comments.length, 0);
    // a client whose addComment throws never fails the filing
    const t = fakeBoard();
    t.client.addComment = async () => { throw new Error('boom'); };
    const r = await createLinearIssue({ title: `${tag} throws`, description: `## Problem\nx\n\nVERIFY: \`${CMD}\``, dispatch: true, priority: 1, client: t.client, reuseTwin: true, source: 'session' });
    assert.equal(r.issue.identifier, 'BRO-N1');
  } finally {
    if (fs.existsSync(LEDGER_PATH)) fs.writeFileSync(LEDGER_PATH, fs.readFileSync(LEDGER_PATH, 'utf8').split('\n').filter((l) => !l.includes('bro-9010-lock-test')).join('\n'));
  }
}));

test('weakened test inside a locked VERIFY is flagged; one outside it is not', () => {
  const findings = [{ kind: 'skip-added', file: 'scripts/lib/a-thing.test.mjs', detail: 'x' }, { kind: 'skip-added', file: 'scripts/lib/zzz.test.mjs', detail: 'y' }];
  const hit = lv.weakenedUnderLock(findings, [CMD]);
  assert.deepEqual(hit.map((f) => f.file), ['scripts/lib/a-thing.test.mjs']);
  assert.equal(lv.weakenedUnderLock([{ kind: 'x', file: 'a-thing.test.mjs' }], [CMD]).length, 0, 'a short path must not match inside a longer one')
  assert.equal(typeof lockedVerifyWeakeningWarning, 'function');
  assert.equal(typeof analyzeDiff, 'function');
});

test('BRO-9018: adding --live to the health-row check is not drift; reverse, other row or other script still is', () => {
  const base = 'node scripts/check-health-row-absent.js --row-b64 QUJD';
  const run = (from, to) => lv.lockedVerifyCloseCheck({ description: `VERIFY: ${from}\n`, existingComments: [lv.buildLockComment(from), `VERIFY (correction): ${to}`], nowMs: AFTER });
  assert.equal(run(base, `${base} --live`), null);
  assert.equal(run(`${base} --live`, base).status, 'changed');
  assert.equal(run(base, 'node scripts/check-health-row-absent.js --row-b64 WFla --live').status, 'changed');
  assert.equal(lv.sameCheck(CMD, `${CMD} --live`), false);
});
