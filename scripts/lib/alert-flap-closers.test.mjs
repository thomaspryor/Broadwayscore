// BRO-8774: the real closers, run end to end with Linear stubbed, against the real refusal output.
// LIVE-DATA-LANE: spawns the real linear-brain.js and sweep, whose require chains read bot ledgers and core data

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..', '..');
const { isFlapRefusal } = require('./alert-flap-close.js');

test('linear-brain update --state Done prints the refusal closers look for, on stderr, exit 5', () => {
  const now = new Date().toISOString().slice(0, 16);
  const script = `
    const { main } = require('./scripts/linear-brain.js');
    const issue = { id: 'x', identifier: 'BRO-1', title: 'BSC Daily: Test red', description: 'VERIFY: node --test scripts/lib/alert-flap-close.test.mjs',
      state: { id: 's', name: 'Todo', type: 'unstarted' }, labels: { nodes: [] },
      comments: { nodes: [{ createdAt: '${now}:00Z', body: 'Filed again on ${now}Z as "BSC Daily: Test red": the condition this card closed on 2026-01-01 came back (ALERT-KEY: ak1), so it is reopened' }] } };
    main(['update', 'BRO-1', '--state', 'Done'], {
      getIssue: async () => issue,
      getTeam: async () => ({ states: [{ id: 'd', name: 'Done', type: 'completed' }, { id: 's', name: 'Todo', type: 'unstarted' }] }),
      updateIssue: async () => { console.error('UPDATE_ISSUE_CALLED'); },
      createComment: async () => {},
      verifyCmdEvidence: () => ({ allowed: true }),
      verifyEvidence: () => ({ verified: true }),
    });`;
  const r = spawnSync('node', ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 5, r.stderr);
  assert.equal(isFlapRefusal(r.stderr), true, r.stderr);
  assert.doesNotMatch(r.stderr, /UPDATE_ISSUE_CALLED/);
});

test('the alert-card sweep counts a held card as waiting, not failed', async () => {
  const { main } = require('../sweep-recovered-alert-cards.js');
  const bc = require('./board-closer.js');
  const real = { classify: bc.classifyAlertCard, recovered: bc.ledgerSaysRecovered, decide: bc.decideRecovered };
  bc.classifyAlertCard = () => ({ kind: 'candidate', row: 'Test red', conditionKey: 'k' });
  bc.ledgerSaysRecovered = () => ({ ok: true });
  bc.decideRecovered = () => ({ action: 'close' });
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await main(['--apply'], {
      linear: { listOpenIssuesWithDescriptions: async () => [{ identifier: 'BRO-1', description: '', state: { name: 'Todo', type: 'unstarted' } }] },
      ledger: {}, healthRowExit: async () => 0, close: () => 'held', releaseTracker: () => { throw new Error('must not release a held card'); },
    });
  } finally {
    console.log = log;
    Object.assign(bc, { classifyAlertCard: real.classify, ledgerSaysRecovered: real.recovered, decideRecovered: real.decide });
  }
  const summary = lines.join('\n');
  assert.match(summary, /"alert-came-back":1/);
  assert.doesNotMatch(summary, /close-failed|"closed"/);
});
