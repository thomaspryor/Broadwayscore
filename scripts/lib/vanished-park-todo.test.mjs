// BRO-9827: a Mac-lane card whose old tab vanished must start again once it is back in Todo.
// Drives the real linear-next main() in a subprocess, with every side effect stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The text bsc-prune.js parkLinearCard writes; checked against the source below.
const PARK_COMMENT = { createdAt: '2026-12-13T04:19:05.000Z', body: 'Parked 2026-12-13: its cmux tab (workspace:1000080013) vanished — treating as closed-by-you' };

function dispatch({ state, flags = ['--mac-headless'], parkComment = true }) {
  const script = `
    const { main } = require('./scripts/linear-next.js');
    const issue = {
      id: 'uuid-9399', identifier: 'BRO-9399', title: 'Vanished tab fixture',
      description: '## Acceptance criteria\\n\`node --test scripts/lib/vanished-park-todo.test.mjs\`',
      url: 'https://linear.app/x/issue/BRO-9399/x', priority: 1,
      state: ${JSON.stringify(state)},
      labels: { nodes: [{ name: 'mac-only' }] }, comments: { nodes: ${JSON.stringify(parkComment ? [PARK_COMMENT] : [])} },
    };
    const ref = 'workspace:1000080013', taskId = 'linear:BRO-9399';
    main(['--id', issue.identifier, '--no-detach', ...${JSON.stringify(flags)}], {
      getIssue: async () => issue,
      launchCmux: () => { console.error('CMUX_WAS_CALLED'); return { ok: true, ref }; },
      runJobFn: async () => { console.error('RUNJOB_WAS_CALLED'); return { ok: true, jobId: 'j1', logFile: null, headlessOutcome: 'done' }; },
      cmuxAvailable: () => true, listWorkspaces: () => [], isDoneTitle: () => false,
      claudeAliveIn: () => false, terminalSurfaceAliveIn: () => false,
      readLedgerEntries: () => [
        { ts: '2026-12-12T10:00:00.000Z', event: 'launch', taskId, subject: 's', workspaceRef: ref, model: 'opus', verified: true },
        { ts: '2026-12-13T04:19:00.000Z', event: 'vanished', taskId, subject: 's', workspaceRef: ref },
      ],
      appendLedgerEntry: (e) => console.error('LEDGER ' + e.event),
      listOpenIssuesWithDescriptions: async () => [], loadNotionMirrorTasks: () => [],
      acquireDispatchClaim: () => true, releaseDispatchClaim: () => {},
      listWorkBranchStatuses: () => [],
      linear: { createComment: async () => {}, getTeam: async () => ({ states: [] }), getIssue: async () => null, updateIssue: async () => {}, TEAM_KEY: 'BRO' },
    });
  `;
  const env = { ...process.env };
  delete env.CLAUDE_CODE_REMOTE; // the Mac drain is the caller; cloud refuses all dispatch
  delete env.LINEAR_NEXT_DISABLED;
  return spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000, env });
}

const TODO = { id: 't', name: 'Todo', type: 'unstarted' };

test('Mac drain: a vanished-tab card back in Todo starts', () => {
  const { status, stderr } = dispatch({ state: TODO });
  assert.match(stderr, /RUNJOB_WAS_CALLED/, stderr);
  assert.match(stderr, /LEDGER launch/, 'the launch row is what clears the park');
  assert.equal(status, 0, stderr);
});

function assertStillParked(opts) {
  const { status, stderr } = dispatch(opts);
  assert.equal(status, 1);
  assert.match(stderr, /is parked/);
  assert.doesNotMatch(stderr, /RUNJOB_WAS_CALLED|CMUX_WAS_CALLED/);
}

test('Mac drain: a Todo card whose move to Backlog was never recorded stays parked', () => {
  assertStillParked({ state: TODO, parkComment: false });
});

for (const [name, type] of [['Backlog', 'backlog'], ['Paused', 'backlog']]) {
  test(`Mac drain: a vanished-tab card in ${name} stays parked`, () => {
    assertStillParked({ state: { id: 's', name, type } });
  });
}

test('a run without --mac-headless still needs --force', () => {
  assertStillParked({ state: TODO, flags: [] });
});

test('bsc-prune still writes the comment this rule looks for', () => {
  const src = readFileSync(path.join(REPO_ROOT, 'scripts/bsc-prune.js'), 'utf8');
  assert.ok(src.includes('its cmux tab (${vanished.workspaceRef}) vanished'));
});
