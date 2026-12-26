import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { guardProcessExit } from '../../tests/helpers/process-exit-guard.mjs';
afterEach(() => { process.exitCode = 0; });
guardProcessExit();
const require = createRequire(import.meta.url);
const { checkClosedCardReport } = require('./closed-card-report-guard.js');
const linear = require('../lib/linear-client');
const session = require('../linear-session.js');

const done = { identifier: 'BRO-1', state: { name: 'Done', type: 'completed' } };
const open = { identifier: 'BRO-2', state: { name: 'In Progress', type: 'started' } };

test('paused and blocked on a Done or Canceled card are refused', () => {
  for (const status of ['paused', 'blocked']) assert.equal(checkClosedCardReport({ status, issue: done }).refuse, true);
  assert.equal(checkClosedCardReport({ status: 'paused', issue: { identifier: 'BRO-3', state: { name: 'Canceled', type: 'canceled' } } }).refuse, true);
});
test('done, in-review, open cards and a real --reopen pass', () => {
  assert.equal(checkClosedCardReport({ status: 'done', issue: done }).refuse, false);
  assert.equal(checkClosedCardReport({ status: 'in-review', issue: done }).refuse, false);
  assert.equal(checkClosedCardReport({ status: 'paused', issue: open }).refuse, false);
  assert.equal(checkClosedCardReport({ status: 'paused', issue: {} }).refuse, false);
  assert.equal(checkClosedCardReport({ status: 'paused', issue: done, reopen: 'owner asked' }).refuse, false);
  assert.equal(checkClosedCardReport({ status: 'paused', issue: done, reopen: true }).refuse, false);
});
test('--reopen=false, 0, empty and no do not bypass the guard', () => {
  for (const reopen of ['false', '0', '', 'no', 'off', undefined]) {
    assert.equal(checkClosedCardReport({ status: 'paused', issue: done, reopen }).refuse, true, String(reopen));
  }
});
test('cmdReport on a Done card posts nothing and returns a refusal for machine callers', async () => {
  const realGet = linear.getIssue; const realExit = process.exit; const realErr = console.error;
  let posted = false; let exited = null;
  linear.getIssue = async () => done;
  const realCreate = linear.createComment; linear.createComment = async () => { posted = true; };
  process.exit = (c) => { exited = c; throw new Error('exit'); };
  console.error = () => {};
  try {
    const r = await session.cmdReport({ issue: 'BRO-1', status: 'paused', summary: 'Waiting for the deployment to finish.' }, { skipOwnerQuestionGuard: true });
    assert.equal(r.refused, 'closed-card');
    await assert.rejects(session.cmdReport({ issue: 'BRO-1', status: 'blocked', summary: 'Waiting for the deployment to finish.' }, {}), /exit/);
    assert.equal(exited, 11);
    assert.equal(posted, false);
  } finally {
    linear.getIssue = realGet; linear.createComment = realCreate; process.exit = realExit; console.error = realErr;
  }
});
test('--reopen is an allowed report flag so the override works from the CLI', () => {
  const src = fs.readFileSync(new URL('../linear-session.js', import.meta.url), 'utf8');
  const m = src.match(/report: \[([^\]]*)\]/);
  assert.ok(m && m[1].includes("'reopen'"));
});

test('a Duplicate card counts as closed too', () => {
  const dup = { identifier: 'BRO-4', state: { name: 'Duplicate', type: 'duplicate' } };
  assert.equal(checkClosedCardReport({ status: 'paused', issue: dup }).refuse, true);
});
