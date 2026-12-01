// BRO-8582: two worker stalls. Each test fails with its fix reverted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const g = require('./child-session-wait-guard.js');
const w = require('./wait-for-land.js');
const h = require('./handoff-to-parent.js');

const NOW = Date.parse('2026-11-30T09:12:17Z');
const PROMPT = 'BRO-8544: fix gate\nclaim via linear-session.js\nBUDGET: 6h\nREPORT-BACK: tell parent\n';
const CLOSING = 'Land is still running.\nStill running: the land run.\nKEEP OPEN: waiting on the land run, which wakes this session.';
const bash = (idx, command, extra = {}) => ({ idx, name: 'Bash', input: { command, ...extra }, ok: true, ...extra.meta });
const push = bash(1, 'git push origin HEAD:refs/heads/land/unread-parent-msg');
const base = { firstPrompt: PROMPT, env: {}, closing: CLOSING, now: NOW };

// Part 1 (1): the real BRO-8544 sequences.
test('detached waiter `( cmd & ) ; sleep 1` is not a wake (BRO-8544 worker, 2nd waiter)', () => {
  const cmd = '(node scripts/lib/wait-for-land.js land/x 60 --prod > /tmp/land-drain.out 2>&1 &) ; sleep 1; echo started';
  assert.equal(g.isDetached(cmd), true);
  const t = [push, bash(2, cmd, { run_in_background: true })];
  assert.equal(g.childWaitDecision({ ...base, tools: t }).block, true);
});
test('a waiter past its own timeout is not a wake', () => {
  const dead = bash(2, 'node scripts/lib/wait-for-land.js land/x 60 --prod', { run_in_background: true, timeout: 600000, meta: { startedAt: NOW - 3600000, taskId: 'a' } });
  assert.equal(g.childWaitDecision({ ...base, tools: [push, dead] }).block, true);
});
test('a live tracked waiter still passes (control)', () => {
  const live = bash(2, 'node scripts/lib/wait-for-land.js land/x 60 --prod 2>&1 | tail -15', { run_in_background: true, timeout: 7200000, meta: { startedAt: NOW - 60000, taskId: 'b' } });
  assert.equal(g.childWaitDecision({ ...base, tools: [push, live] }).block, false);
});
test('shell builtin wait still defeats the bare-& detach test', () => {
  assert.equal(g.isDetached('node a.js & wait'), false);
  assert.equal(g.isDetached('node scripts/lib/wait-for-land.js land/x 60 --prod 2>&1 | tail -15; echo done'), false);
});

// Part 1 (2): the helper wakes the worker at LANDED.
test('--prod-handoff parses only with --prod', () => {
  assert.equal(w.parseArgs(['land/x', '--prod-handoff']), null);
  assert.equal(w.parseArgs(['land/x', '60', '--prod', '--prod-handoff']).prodHandoff, true);
  assert.equal(w.parseArgs(['land/x', '60', '--prod']).prodHandoff, undefined);
});
test('handoff exit is 6 and names the prod command with a 40 min wait', () => {
  assert.equal(w.PROD_HANDOFF_EXIT, 6);
  const line = w.handoffLine('d236316d28a80ba93545f276bcaec68e782dbbe1', '1 deploy-gate path(s) changed');
  assert.match(line, /check-prod-deploy\.js d236316d28a80ba93545f276bcaec68e782dbbe1; rc=\$\?/);
  assert.doesNotMatch(line, /--wait/);
});

// Part 2: a refused land push must be handed to the parent.
const refused = { idx: 3, name: 'Bash', input: { command: 'git push origin HEAD:refs/heads/land/x' }, ok: false };
const stall = { firstPrompt: PROMPT, env: {}, reportBack: true, now: NOW };
const sendToParent = { idx: 5, name: 'mcp__claude-code-remote__send_message', ok: true, input: { session_id: '@parent', message: 'REPORT-BACK BRO-1: landed?' } };
test('refused land push with only a message to the parent is blocked', () => {
  const r = g.childStallDecision({ ...stall, tools: [refused, sendToParent] });
  assert.equal(r.block, true);
  assert.match(r.reason, /handoff-to-parent\.js/);
});
test('refused land push followed by the handoff helper passes', () => {
  const ho = { idx: 4, name: 'Bash', ok: true, input: { command: 'node scripts/lib/handoff-to-parent.js --card=BRO-1 --name=x' } };
  assert.equal(g.landRefusedDecision([refused, ho]).block, false);
});
test('refused push retried successfully passes', () => {
  assert.equal(g.landRefusedDecision([refused, { ...refused, idx: 4, ok: true }]).block, false);
});
test('no refused push means no block', () => {
  assert.equal(g.landRefusedDecision([{ ...refused, ok: true }]).block, false);
});
test('handoff form: plain branch, parent land command, no owner approval claimed', () => {
  assert.equal(h.parseArgs(['--card=BRO-1', '--name=land/x']), null);
  assert.equal(h.parseArgs(['--card=BRO-1', '--name=x']).name, 'x');
  const t = h.buildHandoff({ card: 'BRO-1', name: 'x', branch: 'work', sha: 'abc123', tests: 'node --test ok' });
  assert.match(t, /^REPORT-BACK BRO-1:/);
  assert.match(t, /git push origin abc123:refs\/heads\/land\/x/);
  assert.match(t, /not owner approval/);
});
test('a Monitor past its expiry is not a wake; main-fix is a valid handoff branch name', () => {
  const mon = { idx: 2, name: 'Monitor', input: { command: 'gh run view 1', timeout_ms: 600000 }, ok: true, taskId: 'm', startedAt: NOW - 3600000 };
  assert.equal(g.isWake(mon, [], NOW), false);
  assert.equal(g.isWake({ ...mon, startedAt: NOW - 1000 }, [], NOW), true);
  assert.match(h.buildHandoff({ card: 'BRO-1', name: 'x', branch: 'main-fix', sha: 'a', pushed: false }), /NOT pushed/);
});
test('landRefused: feature/land/x is not a land push; push_files to land/ resolves a failure', () => {
  const fl = { idx: 1, name: 'Bash', input: { command: 'git push origin HEAD:feature/land/x' }, ok: false };
  assert.equal(g.landRefusedDecision([fl]).block, false);
  const pf = { idx: 4, name: 'mcp__github__push_files', ok: true, input: { branch: 'land/x' } };
  assert.equal(g.landRefusedDecision([refused, pf]).block, false);
});
test('a success on a different land ref does not resolve a refused one; --no-push is not a handoff', () => {
  const other = { idx: 4, name: 'Bash', ok: true, input: { command: 'git push origin HEAD:refs/heads/land/other' } };
  assert.equal(g.landRefusedDecision([refused, other]).block, true);
  const np = { idx: 4, name: 'Bash', ok: true, input: { command: 'node scripts/lib/handoff-to-parent.js --card=BRO-1 --name=x --no-push' } };
  assert.equal(g.landRefusedDecision([refused, np]).block, true);
});
