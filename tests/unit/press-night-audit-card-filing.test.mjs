// BRO-9868: a morning-after audit whose only gap is terminal (UNMEASURABLE) is a record, not a Linear work card.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const note = require('../../scripts/lib/press-night-audit-note.js');
const ledger = require('../../scripts/lib/routine-log-ledger.js');
const { main } = require('../../scripts/linear-brain.js');

const night = (...verdicts) => verdicts.map((verdict, i) => ({ showId: `show-${i}`, night: '2026-12-23', verdict, gates: [] }));

test('needsAuditCard: only a night with nothing but UNMEASURABLE needs no card', () => {
  assert.equal(note.needsAuditCard(night('UNMEASURABLE')), false);
  assert.equal(note.needsAuditCard(night('UNMEASURABLE', 'UNMEASURABLE')), false);
  assert.equal(note.needsAuditCard(night('UNMEASURABLE', 'FAIL')), true);
  assert.equal(note.needsAuditCard(night('UNKNOWN')), true);
});

/** Run the real `linear-brain.js create` for an audit of `results`; returns what was filed where. */
async function fileAudit(results) {
  const out = { logged: [], filed: [] };
  const text = `${note.MARKER}: ${results.map((r) => r.verdict).join(', ')}`;
  const divert = process.env.LINEAR_ROUTINE_LOG_DIVERT;
  delete process.env.LINEAR_ROUTINE_LOG_DIVERT;
  const mocks = [
    mock.method(note, 'annotateAuditCard', () => ({ text, notPassing: results, changed: true })),
    mock.method(ledger, 'recordRoutineLog', async (row) => { out.logged.push(row); return { identifier: ledger.LEDGER_ISSUE }; }),
    mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}`); }),
    mock.method(console, 'log', () => {}),
    mock.method(console, 'error', () => {}),
  ];
  try {
    await main(['create', 'Opening-night audit 2026-12-24', '--park', 'routine audit log', '--notes', 'findings'], {
      createLinearIssue: async (card) => { out.filed.push(card); return { mode: 'park', stateName: 'Backlog', issue: { id: 'x', identifier: 'BRO-1', title: card.title } }; },
      getIssue: async () => null,
      createComment: async () => ({ success: true }),
      coordinatorReminder: async () => null,
      fetchAnsweredCards: async () => [],
    });
  } catch (e) {
    if (e.message !== 'exit 0') throw e;
  } finally {
    mocks.forEach((m) => m.mock.restore());
    if (divert !== undefined) process.env.LINEAR_ROUTINE_LOG_DIVERT = divert;
  }
  return { ...out, text };
}

test('an UNMEASURABLE-only audit goes to the ledger with its verdict on top, and files no card', async () => {
  const r = await fileAudit(night('UNMEASURABLE'));
  assert.equal(r.filed.length, 0);
  assert.equal(r.logged.length, 1);
  assert.equal(r.logged[0].notes, r.text);
});

test('an audit with any FAIL or UNKNOWN still files a card', async () => {
  for (const results of [night('UNKNOWN'), night('UNMEASURABLE', 'FAIL')]) {
    const r = await fileAudit(results);
    assert.equal(r.logged.length, 0);
    assert.equal(r.filed.length, 1);
    assert.ok(r.filed[0].description.startsWith(r.text));
  }
});
