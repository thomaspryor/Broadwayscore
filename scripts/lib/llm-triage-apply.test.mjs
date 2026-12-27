// BRO-8796: llm-triage --apply acts only on release verdicts, in armed rows, behind its guards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const A = require('./llm-triage-apply.js');
const T = require('../llm-triage.js');
const Q = require('./llm-triage-queue.js');
const AUD = require('./llm-triage-audit.js');

const NOW = Date.parse('2026-12-05T12:00:00Z');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'llmt-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const card = (over = {}) => ({ id: 'u1', identifier: 'BRO-1', updatedAt: '2026-11-01T00:00:00Z', description: 'Do X\n\nPARKED: waits on something vague', state: { name: 'Backlog', type: 'backlog' }, comments: { nodes: [] }, ...over });

test('decideRelease: releases an unchanged, unclaimed parked card in an armed row', () => {
  assert.equal(A.decideRelease({ category: 'parked-other', baseline: card(), fresh: card(), nowMs: NOW }), 'release');
  assert.equal(A.decideRelease({ category: 'other', baseline: card(), fresh: card({ state: { name: 'Paused', type: 'backlog' } }), nowMs: NOW }), 'changed-since-read');
});

test('decideRelease: every guard holds', () => {
  const base = card();
  for (const [cat, fresh, want] of [
    ['parked-real-block', card(), 'category-not-armed'],
    ['dated-past-failed', card(), 'category-not-armed'],
    ['app-repo', card(), 'category-not-armed'],
    ['parked-other', null, 'not-found'],
    ['parked-other', card({ state: { name: 'In Progress', type: 'started' } }), 'started'],
    ['parked-other', card({ state: { name: 'Done', type: 'completed' } }), 'closed'],
    ['parked-other', card({ state: { name: 'Duplicate', type: 'duplicate' } }), 'closed'],
    ['parked-other', card({ updatedAt: '2026-12-05T11:00:00Z' }), 'changed-since-read'],
    ['parked-other', card({ comments: { nodes: [{ body: 'hi', createdAt: '2026-12-05T11:00:00Z' }] } }), 'changed-since-read'],
  ]) assert.equal(A.decideRelease({ category: cat, baseline: base, fresh, nowMs: NOW }), want, `${cat} -> ${want}`);
  const todo = card({ description: 'no park line', state: { name: 'Todo', type: 'unstarted' } });
  assert.equal(A.decideRelease({ category: 'other', baseline: todo, fresh: todo, nowMs: NOW }), 'already-todo');
  const claimed = card({ comments: { nodes: [{ body: 'Claimed by https://claude.ai/code/session_x at 2026-12-05T09:00:00Z', createdAt: '2026-12-05T09:00:00Z' }] } });
  assert.equal(A.decideRelease({ category: 'parked-other', baseline: claimed, fresh: claimed, nowMs: NOW }), 'claimed-recently');
  const many = card({ comments: { nodes: Array.from({ length: 100 }, (_, k) => ({ body: `c${k}`, createdAt: '2026-11-01T00:00:00Z' })) } });
  assert.equal(A.decideRelease({ category: 'parked-other', baseline: many, fresh: many, nowMs: NOW }), 'comments-capped');
  const oldClaim = card({ comments: { nodes: [{ body: 'Claimed by https://claude.ai/code/session_x at 2026-12-01', createdAt: '2026-12-01T09:00:00Z' }] } });
  assert.equal(A.decideRelease({ category: 'parked-other', baseline: oldClaim, fresh: oldClaim, nowMs: NOW }), 'release');
});

test('applyEnabled: only an explicit off value disarms', () => {
  assert.equal(A.applyEnabled({}), true);
  for (const v of ['off', 'false', '0', 'OFF']) assert.equal(A.applyEnabled({ LLM_TRIAGE_APPLY: v }), false);
});

test('parseArgs: --apply needs --ask; cap bounded', () => {
  assert.throws(() => T.parseArgs(['--queue', '--apply']), /--apply needs --ask/);
  assert.throws(() => T.parseArgs(['--queue', '--ask', '--apply', '--apply-cap=99']), /apply-cap/);
  assert.equal(T.parseArgs(['--queue', '--ask', '--apply']).applyCap, A.DEFAULT_APPLY_CAP);
});

test('ledgerRow: apply outcome is an enum, never free text', () => {
  const base = { ts: 't', source: 'ci' };
  assert.equal(Q.ledgerRow({ id: 'BRO-1', apply: 'released' }, base).apply, 'released');
  assert.equal(Q.ledgerRow({ id: 'BRO-1', apply: 'secret words' }, base).apply, 'unknown');
  assert.equal('apply' in Q.ledgerRow({ id: 'BRO-1' }, base), false);
});

test('audit: an applied release is judged on what happened next', () => {
  const row = { id: 'BRO-1', ts: '2026-11-20T00:00:00Z', verdict: 'release', apply: 'released' };
  const j = (out) => AUD.judgeNomination(row, { landings: [], comments: [], ...out }, { nowMs: NOW }).why;
  assert.equal(j({ stateType: 'started' }), 'worker-took-it');
  assert.equal(AUD.judgeNomination(row, { landings: [], comments: [], stateType: 'started' }, { nowMs: NOW }).judgment, 'pending', 'a worker can still re-park it');
  assert.equal(j({ stateType: 'backlog' }), 'bounced-back');
  assert.equal(j({ stateType: 'unstarted', comments: [{ body: 'PARKED: still blocked', createdAt: '2026-11-21T00:00:00Z' }] }), 'bounced-back');
  assert.equal(j({ stateType: 'unstarted' }), 'not-picked-yet');
  assert.equal(j({ stateType: 'completed', completedAt: '2026-11-22T00:00:00Z' }), 'closed-after-release');
  // A report-only release is still unjudgeable, and an applied one sorts first in the sample.
  assert.equal(AUD.judgeNomination({ ...row, apply: undefined }, { comments: [] }, { nowMs: NOW }).why, 'open-at-nomination');
  // The applied flag survives the audit row and the cumulative score counts applied rights.
  const ar = AUD.auditRow([{ ...row, nominatedTs: row.ts, judgment: 'right', why: 'closed-after-release', applied: true }], { ts: '2026-12-05T00:00:00Z', source: 'ci' });
  assert.equal(ar.items[0].applied, true);
  assert.equal(AUD.cumulativeJudgments([ar]).scored, 1);
  const rows = [{ id: 'BRO-2', ts: '2026-11-20T00:00:00Z', verdict: 'keep', source: 'ci' }, { ...row, source: 'ci' }];
  assert.equal(AUD.sampleNominations(rows, { nowMs: NOW, n: 1 })[0].id, 'BRO-1');
});

// End to end through llm-triage.js main() with a stubbed Linear and model: the write happens for the
// armed card only, the cap holds, and the kill switch keeps the run report-only.
function fakeLinear(cards) {
  const writes = [];
  const byId = new Map(cards.map((c) => [c.identifier, c]));
  const graphql = async (q, vars) => {
    if (/issues\(/.test(q) && vars && vars.teamKey) return { team: { issues: { nodes: cards, pageInfo: { hasNextPage: false } } }, issues: { nodes: cards, pageInfo: { hasNextPage: false } } };
    if (/^mutation/.test(q.trim())) { writes.push({ q: q.slice(0, 40), vars }); return { issueUpdate: { success: true }, commentCreate: { success: true } }; }
    if (/teams\(/.test(q)) return { teams: { nodes: [{ states: { nodes: [{ id: 'todo-id', name: 'Todo', type: 'unstarted' }] } }] } };
    const out = {};
    for (const m of q.matchAll(/(i\d+): issue\(id: "(BRO-\d+)"\)/g)) out[m[1]] = byId.get(m[2]) || null;
    return out;
  };
  return { graphql, writes };
}

const mk = (n, over = {}) => ({ id: `u${n}`, identifier: `BRO-${n}`, title: `Card ${n}`, priority: 3, url: 'x', createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', description: 'Do X\n\nPARKED: waiting for a vague thing', state: { name: 'Backlog', type: 'backlog' }, labels: { nodes: [] }, comments: { nodes: [] }, history: { nodes: [] }, ...over });


test('main --apply: releases armed release verdicts up to the cap; kill switch stops writes', async () => {
  const cards = [mk(1), mk(2), mk(3, { description: 'Needs the API key\n\nPARKED: needs an api key' })];
  const reply = (id) => JSON.stringify({ id, verdict: 'release', reason: 'nothing holds it' });
  const ids = cards.map((c) => c.identifier);
  const go = async (extra, env, override) => {
    const L = fakeLinear(cards);
    if (override) { const g = L.graphql; L.graphql = async (q, v) => (await override(q, v)) || g(q, v); }
    const logs = [];
    const out = path.join(fs.mkdtempSync(path.join(TMP, 'r-')), 'r.json');
    await T.main([`--ids=${ids.join(',')}`, '--ask', ...extra, `--out=${out}`], {
      graphql: L.graphql, now: new Date(NOW), log: (s) => logs.push(s), env: { ANTHROPIC_API_KEY: 'x', ...env },
      commitSearch: () => [], workflowRuns: () => null, clock: () => NOW,
      recheckLedger: path.join(os.tmpdir(), 'llm-triage-no-such-recheck-ledger.jsonl'), alertLedger: null,
      ask: async (prompt) => reply((prompt.match(/BRO-\d+/) || [])[0]),
    });
    return { L, logs, report: JSON.parse(fs.readFileSync(out, 'utf8')) };
  };
  const a = await go(['--apply', '--apply-cap=1'], {});
  const outcomes = Object.fromEntries(a.report.results.map((r) => [r.id, r.apply]));
  assert.equal(outcomes['BRO-1'], 'released', JSON.stringify(a.report.results.map((r) => [r.id, r.error, r.apply])));
  assert.equal(outcomes['BRO-2'], 'cap-reached');
  assert.equal(outcomes['BRO-3'], 'cap-reached');
  assert.equal(a.L.writes.length, 2, 'one issueUpdate + one comment');
  assert.equal(a.L.writes[0].vars.input.stateId, 'todo-id');
  assert.match(a.L.writes[0].vars.input.description, /UNPARKED/);
  assert.match(a.L.writes[1].vars.body, /^LLM-TRIAGE-RELEASED: 2026-12-05/);

  const b = await go(['--apply'], {});
  const bo = Object.fromEntries(b.report.results.map((r) => [r.id, r.apply]));
  assert.equal(bo['BRO-3'], 'category-not-armed', 'a real block is never released by the model');

  // A failed comment after a good move still counts as released (and against the cap).
  const failComment = async (q, v) => (/commentCreate/.test(q) ? { commentCreate: { success: false } } : null);
  const c = await go(['--apply', '--apply-cap=1'], {}, failComment);
  const co = Object.fromEntries(c.report.results.map((r) => [r.id, r.apply]));
  assert.equal(co['BRO-1'], 'released');
  assert.equal(co['BRO-2'], 'cap-reached');

  const off = await go(['--apply'], { LLM_TRIAGE_APPLY: 'off' });
  assert.equal(off.L.writes.length, 0);
  assert.equal(off.report.reportOnly, true);
  assert.ok(off.report.results.every((r) => r.apply === 'apply-off'));

  const plain = await go([], {});
  assert.equal(plain.L.writes.length, 0);
  assert.ok(plain.report.results.every((r) => r.apply === undefined));
});
