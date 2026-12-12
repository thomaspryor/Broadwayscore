// LIVE-DATA-LANE: audits the committed session-retro ledger, which grows with every session; it must not gate main on a bot data commit.
// BRO-7330: guardrail slim-down round 2. Counts [VE:<CODE>] Stop blocks over the sessions recorded since the tags landed.
// Source: data/audit/session-retro.jsonl (committed, one row per session), not the session API (not callable from a test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sampled, tally, table, cutCandidates, definedCodes, DELETED } from './lib/stop-block-tally.mjs';

const rows = readFileSync(new URL('../data/audit/session-retro.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
const sample = sampled(rows);
const t = tally(sample);
const tbl = table(t);

test('at least 25 tagged sessions are sampled and the per-code table is non-empty', () => {
  assert.ok(t.sessions >= 25, `only ${t.sessions} sessions since the tags landed`);
  assert.ok(tbl.length > 0);
  console.log(`\nStop-block tally: ${t.sessions} sessions since 2026-11-10T21:00Z (sessions each code fired in)`);
  for (const r of tbl) console.log(`${String(r.sessions).padStart(5)}  ${String(r.pct).padStart(3)}%  ${r.kind.padEnd(11)} [VE:${r.code}]`);
  const shell = readFileSync(new URL('../.claude/hooks/verify-edits.sh', import.meta.url), 'utf8');
  const c = cutCandidates(tbl, definedCodes(shell));
  console.log(`Never fired (not protected): ${c.never.join(', ') || 'none'}`);
  console.log(`Fired in at most 2 sessions (not protected): ${c.rare.join(', ') || 'none'}`);
});

test('the deleted format checks (LENSES header, TESTED header) never fire again', () => {
  for (const code of DELETED) assert.equal(t.fires[code] || 0, 0, `[VE:${code}] was deleted in e74a7a2ee but fired`);
});

test('cutCandidates never lists a protected code', () => {
  const c = cutCandidates([{ code: 'EFFECTPENDING', sessions: 0, kind: 'protected' }, { code: 'CLEARCLOSE', sessions: 1, kind: 'format-only' }], ['EFFECTPENDING', 'DEADWAIT']);
  assert.deepEqual(c.never, ['DEADWAIT']);
  assert.deepEqual(c.rare, ['CLEARCLOSE']);
});
