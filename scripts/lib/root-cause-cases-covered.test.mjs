// BRO-9728: a new fix on a root-cause card must answer for every past case, not only the newest one.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { guardProcessExit } from '../../tests/helpers/process-exit-guard.mjs';

afterEach(() => { process.exitCode = 0; });
guardProcessExit();
const require = createRequire(import.meta.url);
const cc = require('./root-cause-cases-covered.js');
const d = require('../recurrence-detector.js');
const rc = require('./recurrence-classes.js');

// The real description the detector files, in Linear's stored form ("*" bullets).
const card = d.rootCardDescription({ key: 'closing date audit', slug: 'closing-date-audit', inWindow: 3, reasons: ['3 cards in 30 days'], instances: ['BRO-101', 'BRO-102', 'BRO-103'] })
  .replace(/^- /gm, '* ');
const miss = d.rootCardDescription({ kind: 'first-pass-miss', key: 'missed-at-first-pass:broadway:x', slug: 's', category: 'broadway', outletId: 'x', cause: 'discovery-gap', inWindow: 2,
  shows: [{ title: 'A (B)', showId: 'a-2026', openedAt: '2026-11-01' }, { title: 'C', showId: 'c-2026', openedAt: '2026-11-02' }] });
const came = d.statusComment(['BRO-104'], false);
const check = (report, comments = [], description = card) => cc.checkCasesCovered({ description, comments, report });

test('known cases: the bullet list plus detector comments, never the ids in the instructions', () => {
  assert.deepEqual([...cc.knownCases(card)], ['BRO-101', 'BRO-102', 'BRO-103']);
  assert.deepEqual([...cc.knownCases(card, [came, 'chatter about BRO-999'])], ['BRO-101', 'BRO-102', 'BRO-103', 'BRO-104']);
  assert.equal(cc.knownCases(`${card}\n* BRO-777 a note added later`).size, 3);
  assert.deepEqual([...cc.knownCases(miss)], ['a-2026', 'c-2026']);
});

test('a new landed fix with no answer is owed one; the count must reach every known case', () => {
  assert.match(check('Landed abc123def. ROOT-CAUSE: x').reason, /3 past cases/);
  assert.match(check('Landed abc123def. CASES-COVERED: 1 of 1').reason, /knows of 3: BRO-101, BRO-102, BRO-103/);
  assert.match(check('Landed abc123def. CASES-COVERED: 3 of 3', [came]).reason, /knows of 4/);
  assert.equal(check('Landed abc123def. CASES-COVERED: 3 of 3'), null);
  assert.equal(check('Landed abc123def. **CASES-COVERED:** 4/4', [came]), null);
});

test('partial cover must name what is left; an alarm-only change says so', () => {
  assert.match(check('Landed abc123def. CASES-COVERED: 1 of 3').reason, /no REMAINING/);
  assert.equal(check('Landed abc123def. CASES-COVERED: 1 of 3. REMAINING: two are late feeds, fixed on the feed card'), null);
  assert.equal(check('Landed abc123def. CASES-COVERED: 1 out of 3\n**REMAINING:**\n- BRO-102, BRO-103: late feeds'), null);
  assert.equal(check('Landed abc123def. ALARM-ONLY: the alarm counted closed shows'), null);
  assert.match(check('Landed abc123def. ALARM-ONLY:').reason, /does not say/);
});

test('nothing is owed by a re-check note, a report with no fix, or an ordinary card', () => {
  assert.equal(check('Re-checked. Fix abc123def (landed 2026-12-01) is on main', ['Landed abc123def0']), null);
  assert.equal(check('Blocked on a missing key'), null);
  assert.equal(check('Landed abc123def', [], 'An ordinary card'), null);
});

test('both briefs and the "it came back" comment carry the instruction, and add no case ids', () => {
  for (const text of [card, miss, came, d.statusComment(['a-2026'], true, 'first-pass-miss')]) assert.ok(text.includes(cc.CASES_COVERED_BRIEF));
  assert.equal(rc.listedIds(cc.CASES_COVERED_BRIEF).size, 0);
  assert.deepEqual([...d.alreadyNoted([{ body: came }])], ['BRO-104']);
});

test('refuses from its date, and the rollback switch turns it back to a warning', () => {
  const on = Date.parse(`${cc.CASES_COVERED_BLOCKING_FROM}T00:00:00Z`);
  assert.equal(cc.casesCoveredBlocking(on - 1, {}), false);
  assert.equal(cc.casesCoveredBlocking(on, {}), true);
  assert.equal(cc.casesCoveredBlocking(on, { ROOT_CAUSE_CASES_GATE: 'advisory' }), false);
});

test('linear-session.js report refuses before it posts once the date has come, and posts with an answer', async () => {
  process.env.LINEAR_API_KEY = process.env.LINEAR_API_KEY || 'test-key';
  const linear = require('./linear-client.js');
  const keep = { getIssue: linear.getIssue, createComment: linear.createComment, getTeam: linear.getTeam, exit: process.exit, now: Date.now, gate: process.env.ROOT_CAUSE_CASES_GATE };
  const posted = [];
  linear.getIssue = async () => ({ id: 'i', identifier: 'BRO-1', title: 'Root cause: x', description: card, state: { type: 'started' }, comments: { nodes: [] } });
  linear.createComment = async (_id, body) => { posted.push(body); throw new Error('stop after post'); };
  process.exit = (code) => { throw new Error(`exit ${code}`); };
  Date.now = () => Date.parse(`${cc.CASES_COVERED_BLOCKING_FROM}T12:00:00Z`);
  delete process.env.ROOT_CAUSE_CASES_GATE;
  try {
    const { cmdReport } = require('../linear-session.js');
    const deps = { checkDeferral: async () => ({}), checkVacuousComment: () => ({}), readLaunchEntries: () => [] };
    const run = (summary) => cmdReport({ issue: 'BRO-1', status: 'paused', summary }, deps);
    await assert.rejects(run('Landed abc123def. The feed is read now and the guard is in place.'), /exit 12/);
    assert.equal(posted.length, 0);
    await assert.rejects(run('Landed abc123def. The feed is read now and the guard is in place. CASES-COVERED: 3 of 3'), /stop after post/);
    assert.equal(posted.length, 1);
  } finally {
    linear.getIssue = keep.getIssue; linear.createComment = keep.createComment; linear.getTeam = keep.getTeam;
    process.exit = keep.exit; Date.now = keep.now;
    if (keep.gate !== undefined) process.env.ROOT_CAUSE_CASES_GATE = keep.gate;
  }
});
