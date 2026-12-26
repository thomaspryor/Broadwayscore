// BRO-10028: an open card with nothing lined up to move it must be named, whichever board row it sits in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const N = require('./card-next-step.js');
const I = require('./idle-cards.js');

const NOW = Date.parse('2026-12-26T12:00:00Z');
const ago = (days) => new Date(NOW - days * 86_400_000).toISOString();
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/lib/card-next-step.test.mjs';
const card = (o = {}) => ({ identifier: 'BRO-1', title: 'Fix the thing', priority: 3, createdAt: ago(20), updatedAt: ago(16), description: VERIFY, labels: { nodes: [] }, state: { name: 'Todo', type: 'unstarted' }, comments: { nodes: [] }, ...o });
const c = (body, days) => ({ body, createdAt: ago(days) });
const step = (o, category = 'ready', extra = {}) => N.nextStep(card(o), { category, nowMs: NOW, ...extra });
const BACKLOG = { name: 'Backlog', type: 'backlog' };

// Every way a card was found stuck on the live board on 2026-12-26.
const STUCK = [
  ['a check written as prose', { description: '## Acceptance criteria\nThe page looks right.' }, 'needs-safe-check', /no-safe-verify/],
  ['no priority', { priority: 0 }, 'other', /no-priority/],
  ['moved to Backlog with no reason (Codex parked it, a session shelved it)', { state: BACKLOG }, 'parked-no-reason', /backlog/],
  ['a PARKED line nobody rereads', { state: BACKLOG, description: `PARKED: waits on something\n${VERIFY}` }, 'parked-other', /./],
  ['a Mac card outside Todo', { state: BACKLOG, description: `MAC-ONLY: needs the installed launchd plists\n${VERIFY}` }, 'mac-lane', /^mac: /],
  ['a Mac card the Mac never took', { description: `MAC-ONLY: needs the installed launchd plists\n${VERIFY}` }, 'mac-lane', /^mac: /],
  ['started, then quiet', { state: { name: 'In Progress', type: 'started' } }, 'started-idle', /quiet/],
  ['ready, but never picked', {}, 'ready', /no worker/],
];
for (const [name, o, category, why] of STUCK) {
  test(`stuck: ${name}`, () => {
    const s = step(o, category);
    assert.equal(s.by, null, JSON.stringify(s));
    assert.match(s.why, why);
  });
}

test('a card something will move is not called stuck', () => {
  assert.equal(step({}, 'waiting-owner').by, 'owner');
  assert.equal(step({}, 'dated-future').by, 'date');
  assert.equal(step({ comments: { nodes: [c('Claimed by x', 3)] }, state: { name: 'In Progress', type: 'started' } }).by, 'session');
  assert.equal(step({ comments: { nodes: [c('a note', 3)] } }).by, 'worker');
  assert.equal(step({ title: 'CANARY: dispatch test' }).by, 'probe');
  assert.equal(step({ title: 'Codex login store (do not close)' }).by, 'storage');
  assert.equal(step({ description: `MAC-ONLY: needs the installed launchd plists\n${VERIFY}`, comments: { nodes: [c('a note', 3)] } }, 'mac-lane').by, 'mac');
});

test('a fresh comment buys the daily jobs two days, but never clears a card for --check', () => {
  const o = { description: '## Acceptance criteria\nThe page looks right.', comments: { nodes: [c('looked at it', 0.1)] } };
  assert.equal(step(o).by, 'worker');
  assert.equal(step(o, 'needs-safe-check', { grace: false }).by, null);
});

test('strandedCards: longest quiet first', () => {
  const issues = [card({ identifier: 'BRO-1', priority: 0, comments: { nodes: [c('x', 4)] } }), card({ identifier: 'BRO-2', priority: 0 }), card({ identifier: 'BRO-3', comments: { nodes: [c('x', 3)] } })];
  const report = { cards: issues.map((i) => ({ identifier: i.identifier, category: 'other' })) };
  const ids = N.strandedCards(issues, report, { nowMs: NOW }).map((s) => s.identifier);
  assert.deepEqual(ids, ['BRO-2', 'BRO-1']);
});

test('idle count: no worker for 7 days and nothing scheduled', () => {
  const issues = [
    card({ identifier: 'BRO-10' }),
    card({ identifier: 'BRO-11', comments: { nodes: [c('Claimed by x', 2)] } }),
    card({ identifier: 'BRO-12', comments: { nodes: [c('NEXT: looked at this, still relevant', 1)] } }), // talk is not work
    card({ identifier: 'BRO-13', comments: { nodes: [c('RECHECK-AFTER: 2027-01-10', 9)] } }),
    card({ identifier: 'BRO-14', comments: { nodes: [c('RECHECK-AFTER: 2027-05-10', 9)] } }), // far off: counted apart
    card({ identifier: 'BRO-15', comments: { nodes: [c('RECHECK-AFTER: 2027-01-10', 12), c('RECHECK-AFTER: 2026-12-12', 11)] } }), // newest date wins
    card({ identifier: 'BRO-16' }),
    card({ identifier: 'BRO-4799' }),
  ];
  const r = I.idleCounts(issues, { nowMs: NOW, waitingOwnerIds: new Set(['BRO-16']) });
  assert.deepEqual(r.ids.sort(), ['BRO-10', 'BRO-12', 'BRO-15']);
  assert.equal(r.count, 3);
  assert.equal(r.oldestDays, 20);
  assert.equal(r.dated, 2);
  assert.equal(r.far, 1);
});

test('claiming and pausing a card takes it out of idle but not out of aged', () => {
  const r = I.idleCounts([card({ createdAt: ago(30), comments: { nodes: [c('Claimed by x', 1), c('**Session report (paused)**\nlater', 1)] } })], { nowMs: NOW });
  assert.equal(r.count, 0);
  assert.equal(r.aged, 1);
});

test('the independent count never reads the rule it judges', () => {
  const src = require('node:fs').readFileSync(new URL('./idle-cards.js', import.meta.url), 'utf8');
  const required = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(required)].sort(), ['./card-not-before.js', './linear-session-reporting.js', './recheck-stamp.js']);
});

test('idleTrend: newest reading per date; an unmeasured night is left out, not counted as zero', () => {
  const row = (date, count) => ({ kind: 'nightly', date, idle: count == null ? null : { count, oldestDays: 9, aged: 0, dated: 0, ids: [] } });
  const t = I.idleTrend([row('2026-12-25', 30), row('2026-12-26', null), row('2026-12-27', 12), row('2026-12-27', 11), { kind: 'escalated', date: '2026-12-27' }]);
  assert.deepEqual(t.map((x) => [x.date, x.count]), [['2026-12-25', 30], ['2026-12-27', 11]]);
});
