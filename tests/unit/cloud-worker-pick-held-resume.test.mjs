// BRO-10295: the worker pick must not offer a resume that `linear-session.js claim` refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resumeHolder } = require('../../scripts/lib/claim-holder-guard.js');

const now = Date.parse('2026-12-30T01:00:00Z');
const ago = (h) => new Date(now - h * 3600e3).toISOString();
const HOLDER = 'local session 7403129d-4fc1-4743-8fba-48b7693a3ecd on Mac';
const card = { identifier: 'BRO-1', comments: { nodes: [{ body: `Claimed by ${HOLDER} at ${ago(19)}.`, createdAt: ago(19) }] } };
const run = (over = {}) => resumeHolder({
  identifier: 'BRO-1', getIssue: async () => card, selfRef: 'https://claude.ai/code/session_other', nowMs: now, env: {},
  gather: () => ({}), ...over,
});

test('a live holder hides the resume', async () => {
  assert.equal((await run()).holder, HOLDER);
});

test('an evicted landing does not free the card', async () => {
  assert.ok(await run({ gather: () => ({ landing: { conclusion: 'cancelled', atMs: now - 5 * 3600e3 } }) }));
});

test('a refused landing with a silent holder is resumable', async () => {
  assert.equal(await run({ gather: () => ({ landing: { conclusion: 'failure', atMs: now - 5 * 3600e3 } }) }), null);
});

test('a push after the refusal keeps it held', async () => {
  assert.ok(await run({ gather: () => ({ landing: { conclusion: 'failure', atMs: now - 5 * 3600e3 }, lastPushMs: now - 3600e3 }) }));
});

test('the holding session itself may resume', async () => {
  assert.equal(await run({ selfRef: HOLDER }), null);
});

test('evidence can be switched off, as for claim', async () => {
  const gather = () => { throw new Error('must not read'); };
  assert.ok(await run({ env: { CLAIM_HOLDER_EVIDENCE_DISABLED: '1' }, gather }));
});

test('a failed card read keeps the entry', async () => {
  assert.equal(await run({ getIssue: async () => { throw new Error('linear down'); } }), null);
});

test('the pick falls through a held resume to the next entry', async () => {
  const linear = require('../../scripts/lib/linear-client.js');
  const { firstUnpaused } = require('../../scripts/cloud-worker-pick.js');
  const real = linear.getIssue;
  const prevEnv = process.env.CLAIM_HOLDER_EVIDENCE_DISABLED;
  process.env.CLAIM_HOLDER_EVIDENCE_DISABLED = '1';
  const claim = { body: `Claimed by ${HOLDER} at ${new Date().toISOString()}.`, createdAt: new Date().toISOString() };
  linear.getIssue = async (identifier) => ({ identifier, comments: { nodes: [claim] } });
  try {
    const held = { issue: { identifier: 'BRO-1', priority: 2, comments: { nodes: [claim] } }, resume: {}, tier: 'p0p1' };
    const next = { issue: { identifier: 'BRO-2', priority: 2, state: { name: 'Todo', type: 'unstarted' }, comments: { nodes: [] } }, resume: null, tier: 'p0p1' };
    const skipped = {};
    assert.equal(await firstUnpaused([held, next], Date.now(), skipped), next);
    assert.equal(skipped['held-by-live-session'], 1);
  } finally {
    linear.getIssue = real;
    if (prevEnv === undefined) delete process.env.CLAIM_HOLDER_EVIDENCE_DISABLED;
    else process.env.CLAIM_HOLDER_EVIDENCE_DISABLED = prevEnv;
  }
});

test('pick and claim share the decision', () => {
  const src = (f) => readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8');
  assert.match(src('cloud-worker-pick.js'), /resumeHolder\(\{/);
  assert.match(src('linear-session.js'), /chg\.decideClaim\(\{/);
});
