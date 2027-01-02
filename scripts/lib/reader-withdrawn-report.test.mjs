// A reader report that was rightly settled must stay settled (issue #1277, 2027-01-02): the same reader took it back five
// minutes later, and our notes had the evidence, yet the end check reopened it. Also the live check that kept its reply unwritten.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('./reader-outcome-check.js');
const C = require('../check-reader-outcomes.js');
const { firstMainCommitAfter } = require('../draft-fixed-replies.js');

const first = { id: 'a', email: 'Reader@x.org', askedAt: '2027-01-01T21:33:00Z', show: 'The Producers', message: 'Add the 300 ratings' };
const say = (id, mins, message, extra = {}) => ({ id, email: 'reader@x.org', askedAt: new Date(Date.parse(first.askedAt) + mins * 60000).toISOString(), message, ...extra });
const PAGE = [{ url: 'u', text: 'The Producers, no ratings yet' }];
const reply = (status, quote) => JSON.stringify({ asks: [{ ask: 'x', status, quote, why: 'y' }] });
const verdict = (status, quote, proof) => R.overall(R.parseAsks(reply(status, quote), PAGE, proof));
const settled = (v) => R.decide({ verdict: v, issue: { state: 'closed' }, ageHours: 40, closedHours: 5 }).action;

test('the same reader\'s later messages are read, and only those that could take it back', () => {
  const all = [first,
    say('b', 5, 'Please disregard the bug I just sent, the site is accurate'),
    say('c', 6, 'The cast is wrong too', { show: 'Producers' }),
    say('d', 7, 'Jagged Little Pill should be a Critics Pick', { show: 'Jagged Little Pill' }),
    say('e', -5, 'never mind'),
    say('f', 20 * 24 * 60, 'never mind'),
    { ...say('g', 5, 'never mind'), email: 'other@x.org' }];
  assert.deepEqual(R.laterFrom(first, all).map((l) => l.message.slice(0, 8)), ['Please d', 'The cast']);
  assert.equal(R.laterFrom({ ...first, show: 'Les Misérables' }, [say('h', 5, 'One more thing', { show: 'Les Miserables' })]).length, 1);
  assert.deepEqual(R.laterFrom({ ...first, email: '' }, all.map((m) => ({ ...m, email: '' }))), []);
});

test('the prompt carries a later message only when there is one', () => {
  const base = { message: 'm', askedAt: first.askedAt, today: '2027-01-02', pages: PAGE, productions: [], notes: [] };
  assert.doesNotMatch(R.buildPrompt(base), /LATER MESSAGES|"withdrawn": /);
  assert.match(R.buildPrompt({ ...base, later: [{ askedAt: 'x', show: '', message: 'disregard it' }] }), /LATER MESSAGES[\s\S]*disregard it[\s\S]*"withdrawn": /);
});

test('taken back by the same reader: settled, but only on the reader\'s own words', () => {
  const later = [{ askedAt: 'x', show: '', message: 'Please disregard the bug, the site is accurate' }];
  assert.equal(settled(verdict('withdrawn', 'disregard the bug', { later })), 'settled');
  assert.equal(settled(verdict('withdrawn', 'disregard the bug', { later: [] })), 'reopen');
});

test('the site was already right: settled when the notes name what was looked at, never on a bare refusal', () => {
  const notes = ['Show Score\'s page lists the Engeman Theater in Northport, run ended October 2022.'];
  assert.equal(settled(verdict('refused', 'the Engeman Theater in Northport, run ended October 2022', { notes })), 'settled');
  // Six real reviews were refused like this in December 2026.
  for (const bare of ['another production', 'Checked 2026-12-30: this is another production at another theater.', 'see https://broadwayscorecard.com/show/the-producers-theater-2001, another production', 'the 2022 production is a different one']) {
    assert.equal(settled(verdict('refused', bare, { notes: [bare] })), 'reopen', bare);
  }
  assert.equal(settled(verdict('refused', 'the Engeman Theater in Northport, run ended October 2022', { notes: [] })), 'reopen');
});

test('the newest messages are kept, and "my last report" can be placed', () => {
  const many = Array.from({ length: 7 }, (_, i) => say(`m${i}`, i + 1, `note ${i}`, { show: 'The Producers' }));
  const got = R.laterFrom(first, [first, ...many, say('z', 30, 'never mind, you were right')]);
  assert.equal(got.at(-1).message, 'never mind, you were right');
  assert.equal(got.at(-1).between, 7);
  assert.equal(R.laterFrom(first, [first, say('z', 5, 'never mind')])[0].between, 0);
});

test('the check itself hands both proofs through, to the models and to the tie-break', async () => {
  const notes = [{ body: 'It was the Engeman Theater in Northport, in October 2022.', author_association: 'OWNER' }];
  const closed = { state: 'closed', number: 1 };
  const run = (ask, tiebreak, extra) => C.judge(first, { issue: closed, comments: [], shows: [], page: async () => null, ask, tiebreak, ...extra });
  const took = async () => reply('withdrawn', 'disregard the bug');
  const messages = [first, say('b', 5, 'Please disregard the bug')];
  assert.equal((await run([took, took], null, { messages })).verdict, 'answered');
  assert.equal((await run([took, took], null, {})).verdict, 'not_done');
  const refused = async () => reply('refused', 'the Engeman Theater in Northport, in October 2022');
  const unsure = async () => reply('cannot_tell', '');
  assert.equal((await run([refused, unsure], refused, { comments: notes })).verdict, 'answered');
});

test('a report settled with nothing changed is never answered with "I\'ve fixed it"', () => {
  const issue = { number: 7, closed_at: '2027-01-02T05:00:00Z' };
  const e = { issue: 7, round: R.roundOf(issue), settled: true, verdict: 'answered' };
  assert.equal(R.settledUnchanged({ entries: { a: e } }, issue), true);
  assert.equal(R.settledUnchanged({ entries: { a: e, b: { ...e, verdict: 'done' } } }, issue), false);
  assert.equal(R.settledUnchanged({ entries: { a: e, b: { ...e, verdict: 'nothing_asked' } } }, issue), true);
  assert.equal(R.settledUnchanged({ entries: { b: { ...e, verdict: 'nothing_asked' } } }, issue), true);
  // Another message on the same report, not checked since this close.
  assert.equal(R.settledUnchanged({ entries: { a: e, b: { ...e, round: 'earlier' } } }, issue), false);
  assert.equal(R.settledUnchanged({ entries: {} }, issue), false);
  assert.equal(R.settledUnchanged(null, issue), false);
});

test('one ask taken back does not settle another that is still missing', () => {
  assert.equal(R.overall([{ status: 'withdrawn' }, { status: 'not_done' }]), 'not_done');
  assert.equal(R.overall([{ status: 'withdrawn' }, { status: 'cannot_tell' }]), 'cannot_tell');
  assert.equal(R.overall([{ status: 'withdrawn' }, { status: 'done' }]), 'done');
});

test('the first commit after a close stays the same however busy main gets', async () => {
  const close = Date.parse('2027-01-01T21:20:00Z');
  const main = (n) => async (url) => {
    const q = new URL(url, 'https://x').searchParams;
    const until = q.get('until') ? Date.parse(q.get('until')) : Infinity;
    const all = Array.from({ length: n }, (_, i) => ({ sha: `c${i}`, at: close + (i + 1) * 60000 })).filter((c) => c.at <= until).reverse();
    const page = Number(q.get('page') || 1);
    return all.slice((page - 1) * 100, page * 100);
  };
  for (const n of [1, 90, 101, 450]) assert.equal(await firstMainCommitAfter('2027-01-01T21:20:00Z', 't', main(n)), 'c0', `${n} commits`);
  assert.equal(await firstMainCommitAfter('2027-01-01T21:20:00Z', 't', async () => []), null);
  // A quiet night: nothing for two hours, then one.
  assert.equal(await firstMainCommitAfter('2027-01-01T21:20:00Z', 't', async (u) => (/until=/.test(u) ? [] : [{ sha: 'late' }])), 'late');
});
