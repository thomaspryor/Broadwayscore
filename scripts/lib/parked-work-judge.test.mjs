/**
 * BRO-10187: a ticket may wait on a date only when waiting is what solves it.
 * Real functions, fake models: no paid call and no Linear.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const J = require('./parked-work-judge.js');
const D = require('./dead-end-card-handler.js');
const hist = require('./health-row-history.js');

const NOW = Date.parse('2026-12-29T12:00:00Z');
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
const reply = (label, over = {}) => JSON.stringify({ label, routesTried: false, confidence: 0.9, reason: 'because', next: 'do the thing', ...over });
const say = (a, b = a) => async () => [a, b];
const card = (over = {}) => ({ id: 'x1', identifier: 'BRO-1', state: { name: 'Paused' }, title: 'BSC Daily: Commercial model fit', description: '',
  comments: [{ createdAt: ago(1), body: '**Session report (paused)**\n\nThe archive is down.\nRECHECK-AFTER: 2027-01-08\nVERIFY: node scripts/x.js' }], ...over });
const row = 'Data quality: cv-wrongproduction lifetime sweep';
const b64 = Buffer.from(row).toString('base64');
const history = (to) => ({ [hist.historyKey(row)]: { name: row, ep: [['2026-12-20T10:00:00Z', to]] } });

// `live` is what Linear holds when the check re-reads the card; by default the card it judged.
function fakes(live = null) {
  const calls = [];
  const f = { calls, live, ok: true,
    linear: { createComment: async (id, body) => calls.push(['comment', id, body]), getIssue: async () => f.live, updateIssue: async (id, i) => calls.push(['update', id, i.description]) },
    handoff: async (o) => { calls.push(['handoff', o]); return { handedOff: f.ok }; } };
  return f;
}
const run = (cards, models, f, extra = {}) => { f.live = f.live || cards[0]; return J.sweep({ cards, rowHistory: null, linear: f.linear, handoff: f.handoff, models, apply: true, nowMs: NOW, env: {}, ...extra }); };

test('an outside service with nothing else tried goes back to a worker, told to look for another source', async () => {
  const f = fakes();
  const r = await run([card()], say(reply('OUTSIDE')), f);
  assert.deepEqual([r.findRoute, r.moved], [1, 1]);
  const o = f.calls[0][1];
  assert.equal(o.identifier, 'BRO-1');
  assert.match(o.why, /parked until 2027-01-08/);
  assert.match(o.ask, /is it coming back, and when/);
  assert.match(o.ask, /another source/);
});

test('an outside service with other sources tried may wait 3 days, then 7, keeping its own check', async () => {
  const f = fakes();
  const r = await run([card()], say(reply('OUTSIDE', { routesTried: true })), f);
  assert.equal(r.shortWait, 1);
  assert.match(f.calls[0][2], /RECHECK-AFTER: 2027-01-01\nVERIFY: node scripts\/x\.js/);
  // That comment is not a report: nobody asks about it the next day, and the card keeps its 3 days.
  const c = card();
  assert.equal(J.candidates([{ ...c, comments: [{ createdAt: ago(0.5), body: f.calls[0][2] }, ...c.comments] }], { nowMs: NOW }).length, 0);
  // Never longer than the date it already has: 7 days is not shorter than the 4 left here.
  const four = card({ comments: [{ createdAt: ago(1), body: 'Down.\nRECHECK-AFTER: 2027-01-02' }, { createdAt: ago(12), body: f.calls[0][2] }] });
  const g = fakes();
  await run([four], say(reply('OUTSIDE', { routesTried: true })), g);
  assert.deepEqual(g.calls, []);
  c.comments = [{ createdAt: ago(5), body: f.calls[0][2] }, ...c.comments];
  assert.equal(J.shortWaitComment({ d: { why: 'w' }, card: c, report: c.comments[1], nowMs: NOW }).days, 7);
  assert.equal(J.shortWaitComment({ d: { why: 'w' }, card: card(), report: card().comments[0], nowMs: NOW }).days, 3);
});

test('a live fix that waits for quiet days is left alone, and so is any doubt', async () => {
  for (const m of [say(reply('PROVING')), say(reply('WORK-LEFT'), reply('PROVING')), say(reply('DATED')), say(reply('WORK-LEFT'), null), say('garbage')]) {
    const f = fakes();
    const r = await run([card()], m, f);
    assert.equal(r.moved, 0);
    assert.deepEqual(f.calls, []);
  }
});

test('one model is enough when the health check still lists the problem after the report', async () => {
  const c = card({ comments: [{ createdAt: ago(4), body: `Waiting.\nRECHECK-AFTER: 2027-01-17 VERIFY: node scripts/check-health-row-absent.js --row-b64 ${b64}` }] });
  const split = say(reply('WORK-LEFT'), reply('PROVING'));
  const listed = history('2026-12-29T10:00:00Z');
  const f = fakes();
  assert.equal((await run([c], split, f, { rowHistory: listed })).moved, 1);
  assert.match(f.calls[0][1].why, /still listed it on 2026-12-29, 4 days after/);
  // Gone since the report: an old report is not asked about again.
  assert.equal((await run([c], split, fakes(), { rowHistory: history('2026-12-25T10:00:00Z') })).asked, 0);
  assert.equal(J.stillListed(c, c.comments[0], { [hist.historyKey(row)]: { ...listed[hist.historyKey(row)], absentSince: '2026-12-29T11:00:00Z' } }), null);
});

test('never asked about: an owner question, a person\'s hold, a Mac card, a date already here, an old quiet report', () => {
  const at1 = (body) => [{ createdAt: ago(1), body }];
  const no = [
    card({ description: 'DECISION NEEDED: pay for it?' }),
    card({ comments: at1('DECISION NEEDED: pay?\nRECHECK-AFTER: 2027-01-08') }),
    card({ description: 'PARKED: waits for the Tony nominations' }),
    card({ description: 'MAC-ONLY: needs Safari' }),
    card({ comments: at1('RECHECK-AFTER: 2026-12-29') }),
    card({ comments: [{ createdAt: ago(9), body: 'RECHECK-AFTER: 2027-01-08' }] }),
    card({ comments: at1('no date here') }),
  ];
  assert.deepEqual(J.candidates(no, { nowMs: NOW }), []);
  assert.equal(J.candidates([card()], { nowMs: NOW }).length, 1);
});

test('two moves in 14 days is the limit, so a card cannot bounce for ever', () => {
  const back = (d) => ({ createdAt: ago(d), body: `<!-- recheck-handoff -->\nHanded to a worker by ${J.BY} on x.` });
  const c = card(); const base = c.comments;
  assert.equal(J.candidates([{ ...c, comments: [back(9), ...base] }], { nowMs: NOW }).length, 1);
  assert.equal(J.candidates([{ ...c, comments: [back(9), back(4), ...base] }], { nowMs: NOW }).length, 0);
  assert.equal(J.candidates([{ ...c, comments: [back(30), back(20), ...base] }], { nowMs: NOW }).length, 1);
});

test('the "needs a person" dead end is lifted when work is left, in its old wording and its new one', async () => {
  const old = 'PARKED: \\[dead-end-handler BRO-8498\\] Paused again after a re-scope; a person has to split it or close it (see its last pause reports). Remove this line once that is settled to reopen it.';
  for (const line of [old, D.parkLine('no-progress')]) {
    const description = `${line}\n\nThe body.`;
    assert.equal(J.candidates([card({ description })], { nowMs: NOW }).length, 1, line);
    const f = fakes();
    await run([card({ description })], say(reply('WORK-LEFT')), f);
    assert.deepEqual(f.calls.map((c) => c[0]), ['update', 'handoff']);
    assert.equal(f.calls[0][2], 'The body.');
    // Not handed over: the park line goes back.
    const g = fakes(); g.ok = false;
    assert.equal((await run([card({ description })], say(reply('WORK-LEFT')), g)).failed, 1);
    assert.equal(g.calls.at(-1)[2], description);
    const h = fakes(); h.linear.createComment = async () => { throw new Error('Linear is down'); };
    assert.equal((await run([card({ description })], say(reply('OUTSIDE', { routesTried: true })), h)).failed, 1);
    assert.equal(h.calls.at(-1)[2], description);
    // It waits for ever whatever its date says, so an old report with a past date, or none, still counts.
    for (const body of ['**Session report (paused)**\nStuck.', '**Session report (paused)**\nRECHECK-AFTER: 2026-12-10']) {
      assert.equal(J.candidates([card({ description, comments: [{ createdAt: ago(20), body }] })], { nowMs: NOW }).length, 1);
    }
  }
  assert.doesNotMatch(D.PARK_TEXT['no-progress'], /a person has to/);
  // Any other dead-end park names a real block and stays.
  assert.equal(J.candidates([card({ description: D.parkLine('paid-spend') })], { nowMs: NOW }).length, 0);
});

test('dry run and the off switch write nothing', async () => {
  const f = fakes();
  const r = await run([card()], say(reply('WORK-LEFT')), f, { apply: false });
  assert.deepEqual([r.work, r.moved, r.ids], [1, 0, ['BRO-1']]);
  assert.deepEqual(f.calls, []);
  const on = { OPENAI_API_KEY: 'a', GEMINI_API_KEY: 'b' };
  assert.equal(J.enabled(on), true);
  assert.equal(J.enabled({ ...on, PARKED_WORK_JUDGE_DISABLED: '1' }), false);
  assert.equal(J.enabled({ OPENAI_API_KEY: 'a' }), false);
});

test('a card someone touched while the models read is left alone', async () => {
  const c = card();
  const newer = { ...c, comments: [{ createdAt: ago(0.01), body: 'RECHECK-AFTER: 2027-01-05' }, ...c.comments] };
  for (const live of [{ ...c, state: { name: 'In Progress' } }, { ...c, description: 'DECISION NEEDED: pay?' }, newer]) {
    const f = fakes(live);
    const r = await run([c], say(reply('WORK-LEFT')), f);
    assert.deepEqual([r.changed, r.moved, f.calls], [1, 0, []]);
  }
});

test('a date ahead in the description is lifted too, or no worker may pick the card', async () => {
  const { classifyHeadlessDispatchability: classify } = require('./headless-dispatchability.js');
  const c = card({ description: 'Body.\nRECHECK-AFTER: 2027-01-08\nOld: RECHECK-AFTER: 2026-11-01' });
  const f = fakes();
  await run([c], say(reply('WORK-LEFT')), f);
  assert.match(f.calls[0][2], /wait until 2027-01-08 lifted/);
  assert.match(f.calls[0][2], /Old: RECHECK-AFTER: 2026-11-01/);
  {
    const blocked = (notes) => JSON.stringify(classify({ name: 'x', notes, comments: [] }, { ignoreDueRecheckStamps: true, nowMs: NOW })).includes('deferred past this session');
    assert.deepEqual([blocked(c.description), blocked(f.calls[0][2])], [true, false]);
  }
});
