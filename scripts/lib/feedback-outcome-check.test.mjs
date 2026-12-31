// The end check on reader messages (BRO-10427): scripts/lib/reader-outcome-check.js and the parts of
// scripts/check-reader-outcomes.js that act. Seven of twelve asks were lost in five days, each at a different step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('./reader-outcome-check.js');
const C = require('../check-reader-outcomes.js');
const { selectParkedIssues } = require('./parked-feedback.js');
const { mayStartNow, cardOptsFromIssue } = require('./feedback-card-filer.js');
const { buildEscalationCard } = require('./plan-refusal-escalation.js');

const HOUR = R.HOUR;
const NOW = Date.parse('2026-12-31T22:00:00Z');
const ago = (h) => new Date(NOW - h * HOUR).toISOString();
const closed = { state: 'closed' };
const asks = (...status) => JSON.stringify({ asks: status.map((s) => ({ ask: 'x', status: s, quote: 'Show Score 92% 1.5K reviews', why: 'y' })) });
const PAGE = [{ url: 'u', text: 'Suffs Show Score 92% 1.5K reviews' }];

test('the whole page is read: what Next.js streams after the footer counts, menus do not', () => {
  const html = '<nav>Menu Grammy</nav><h1>Suffs</h1><footer>Explore More Theatre</footer><div>Grammy : 1 nom</div><script>x</script>';
  assert.equal(R.pageText(html), 'Suffs Grammy : 1 nom');
});

test('"done" counts only with words that are on the live page', () => {
  assert.equal(R.parseAsks(asks('done'), PAGE)[0].status, 'done');
  assert.equal(R.parseAsks(asks('done'), [{ url: 'u', text: 'Suffs, no ratings yet' }])[0].status, 'cannot_tell');
  assert.equal(R.parseAsks('sorry, no', PAGE), null);
  assert.equal(R.parseAsks('{"asks":[{"ask":"x","status":"maybe"}]}', PAGE), null);
});

test('one thing still missing makes the whole message not done', () => {
  assert.equal(R.overall(R.parseAsks(asks('done', 'not_done'), PAGE)), 'not_done');
  assert.equal(R.overall([]), 'nothing_asked');
  assert.equal(R.combine('done', null), null);
  assert.equal(R.needsTiebreak('done', 'not_done'), true);
  assert.equal(R.needsTiebreak('done', null), false);
});

test('each way a message was lost now ends in work', () => {
  // refused by a rule, closed as already done, closed with only half of it live
  assert.equal(R.decide({ verdict: 'not_done', issue: closed, ageHours: 40, closedHours: 5 }).action, 'reopen');
  // answered with a thank-you, or never read
  assert.equal(R.decide({ verdict: 'cannot_tell', issue: null, ageHours: 3 }).action, 'open');
  assert.equal(R.decide({ verdict: null, issue: { state: 'closed', state_reason: 'duplicate' }, ageHours: 3 }).action, 'settled');
  // stalled behind a failed job
  assert.equal(R.decide({ verdict: null, issue: { state: 'open' }, ageHours: 13 }).action, 'push');
});

test('nothing is reopened on a guess, and not without end', () => {
  assert.equal(R.decide({ verdict: null, issue: closed, ageHours: 40, closedHours: 5 }).action, 'wait');
  assert.equal(R.decide({ verdict: 'not_done', issue: closed, ageHours: 40, closedHours: 1 }).action, 'wait');
  assert.equal(R.decide({ verdict: 'cannot_tell', issue: closed, ageHours: 40, closedHours: 5 }).action, 'settled');
  assert.equal(R.decide({ verdict: 'not_done', issue: closed, ageHours: 40, closedHours: 5, reopens: 2 }).action, 'escalate');
  assert.equal(R.decide({ verdict: 'not_done', issue: closed, ageHours: 40, closedHours: 5, pushes: 2 }).action, 'reopen');
  assert.equal(R.decide({ verdict: null, issue: { state: 'open' }, ageHours: 40, pushes: 2 }).action, 'wait');
  assert.equal(R.decide({ verdict: null, issue: { state: 'open' }, ageHours: 80, pushes: 2 }).action, 'escalate');
});

test('a settled message stays settled until its report is closed again; stuck ones do not crowd out new ones', () => {
  const e = { round: 'closed:a', settled: true, checkedAt: ago(1) };
  assert.equal(R.isDue(e, 'closed:a', NOW), false);
  assert.equal(R.isDue(e, 'closed:b', NOW), true);
  assert.equal(R.isDue({ round: 'open:', action: 'push', checkedAt: ago(3) }, 'open:', NOW), false);
  assert.equal(R.isDue({ round: 'none', action: 'wait', checkedAt: ago(1) }, 'none', NOW), true);
  const due = [{ m: { askedAt: ago(90) }, seen: { checkedAt: ago(13) } }, { m: { askedAt: ago(2) }, seen: {} }];
  assert.equal(due.sort(R.byTurn)[0].seen.checkedAt, undefined);
});

test('the "it\'s fixed" email waits for the check, and goes anyway when the check is off or stuck', () => {
  const issue = { number: 7, state: 'closed', closed_at: ago(1) };
  const entry = { issue: 7, round: R.roundOf(issue), settled: false };
  const state = { finishedAt: ago(0.1), entries: { a: entry } };
  assert.equal(R.holdsEmail(state, issue, NOW), true);
  assert.equal(R.holdsEmail({ ...state, entries: { a: { ...entry, settled: true } } }, issue, NOW), false);
  assert.equal(R.holdsEmail({ ...state, entries: { a: { ...entry, settled: true, round: 'open:' } } }, issue, NOW), true, 'settled an earlier round');
  assert.equal(R.holdsEmail({ ...state, finishedAt: ago(3) }, issue, NOW), false);
  assert.equal(R.holdsEmail(state, { ...issue, closed_at: ago(7) }, NOW), false);
  assert.equal(R.holdsEmail(null, issue, NOW), false);
  assert.equal(R.holdsEmail({ ...state, entries: {} }, issue, NOW), true, 'closed before the check saw it');
  assert.equal(R.holdsEmail({ ...state, entries: {} }, { ...issue, closed_at: ago(3) }, NOW), false);
});

test('a message finds its report by id, in a duplicate comment, or through the correction it was merged into', async () => {
  const issues = [{ number: 1, body: 'id A1', comments: 0, updated_at: ago(1) }, { number: 2, body: '', comments: 1, updated_at: ago(1) }];
  const api = async (m, url) => (/issues\/2\//.test(url) ? [{ body: 'Another reader (submission id `B2`)' }] : []);
  const msg = (id, h, email) => ({ id, askedAt: ago(h), email });
  const strangers = async () => [{ body: 'Z', author_association: 'NONE', user: { login: 'x' } }];
  assert.equal(await C.findIssue(msg('Z', 5), [], issues, strangers), null, 'a stranger cannot tie a message to a report');
  const other = { ...msg('A1c', 4.95, 'a@x'), show: 'Another Show' };
  assert.equal(await C.findIssue(other, [msg('A1', 5, 'a@x'), other], issues, async () => []), null, 'the next ask is about another show');
  const all = [msg('A1', 5, 'a@x'), msg('B2', 5, 'b@x'), msg('A1b', 4.95, 'a@x'), msg('Z', 5, 'z@x')];
  assert.equal((await C.findIssue(all[0], all, issues, api)).number, 1);
  assert.equal((await C.findIssue(all[1], all, issues, api)).number, 2);
  assert.equal((await C.findIssue(all[2], all, issues, api)).number, 1);
  assert.equal(await C.findIssue(all[3], all, issues, api), null);
});

test('two titles in one message both get looked at, whatever their number of productions', () => {
  const show = (id, title, y) => ({ id, slug: id, title, category: 'broadway', openingDate: `${y}-01-01` });
  const shows = [...Array.from({ length: 12 }, (_, i) => show(`matilda-${i}`, 'Matilda', 2000 + i)), show('shuffle-along-2016', 'Shuffle Along', 2016)];
  const { look } = C.pickShows({ show: 'Matilda, Shuffle Along', message: 'missing ratings' }, [], shows);
  assert.ok(look.some((s) => s.id === 'shuffle-along-2016'));
  assert.equal(look.length, 8);
});

test('a stranger\'s comment is never taken for our own notes', async () => {
  let prompt = '';
  const ask = async (p) => { prompt = p; return '{"asks":[]}'; };
  await C.judge({ message: 'hi', show: '', askedAt: ago(5) }, { issue: closed, comments: [{ body: 'STRANGER', author_association: 'NONE' }, { body: 'OURS', author_association: 'OWNER' }], shows: [], ask: [ask, ask], page: async () => null });
  assert.ok(prompt.includes('OURS') && !prompt.includes('STRANGER'));
});

test('reopening clears the old round, and nothing the models wrote about the message is made public', async () => {
  const calls = [];
  const api = async (method, url, body) => { calls.push({ method, url, body }); return {}; };
  const j = { looked: ['suffs-2024'], answers: [[{ ask: 'SECRET ask', why: 'SECRET why', status: 'not_done' }]] };
  const issue = { number: 9, labels: [{ name: 'carded' }, { name: 'reply-drafted' }, { name: 'bug-diagnosis' }] };
  await C.act({ action: 'reopen' }, { message: 'm' }, j, issue, { api });
  assert.deepEqual(calls.map((c) => c.method), ['PATCH', 'POST']);
  assert.equal(calls[0].body.state, 'open');
  assert.deepEqual(calls[0].body.labels.sort(), ['bug-diagnosis', 'feedback-digest', 'needs-review', R.NOT_DONE_LABEL].sort());
  assert.ok(!JSON.stringify(calls).includes('SECRET'));

  const reopened = { ...issue, state: 'open', state_reason: 'reopened', created_at: ago(24 * 60), title: 'Bug Diagnosis: x', body: '', labels: calls[0].body.labels };
  assert.equal(selectParkedIssues([reopened], NOW).length, 1, 'the sweep files its card');
  assert.equal(mayStartNow(reopened, { now: NOW }), true, 'an old report jumps the queue too');
  const card = buildEscalationCard({ ...cardOptsFromIssue(reopened), startNow: true });
  assert.match(card.notes, /close only when the live page shows each one/);
});

test('a new report is carded at once, without the hour an auto-fix run needs', () => {
  const made = { state: 'open', title: 'x', created_at: ago(0), labels: ['feedback-digest', 'needs-review', R.NOT_DONE_LABEL] };
  assert.equal(selectParkedIssues([made], NOW).length, 1);
});

test('the workflow runs the check before cards are filed and before the "it\'s fixed" email, and keeps its memory', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/process-feedback.yml', import.meta.url), 'utf8');
  const at = (s) => { const i = yml.indexOf(s); assert.ok(i > 0, s); return i; };
  assert.ok(at('run: node scripts/check-reader-outcomes.js') < at('run: node scripts/card-parked-feedback.js'));
  assert.ok(at('Push reader details found by the check') < at('run: node scripts/card-parked-feedback.js'), 'a woken worker can read the message');
  assert.ok(at('run: node scripts/card-parked-feedback.js') < at('run: node scripts/draft-fixed-replies.js'));
  assert.ok(at('git add data/audit/reader-outcomes.json 2>/dev/null || true'));
  assert.ok(at("steps.outcomes.outputs.submitter_store_changed == 'true'"));
});

test('our own data file never proves that something is live, and long pages are read to the end', async () => {
  const ask = async (p) => { assert.match(p, /opening 2027-02-17/); return JSON.stringify({ asks: [{ ask: 'x', status: 'done', quote: 'opening 2027-02-17', why: 'y' }] }); };
  const shows = [{ id: 'a-show', slug: 'a-show', title: 'A Long Show', openingDate: '2027-02-17' }];
  const j = await C.judge({ message: 'opens Feb 17', show: 'A Long Show', askedAt: ago(5) }, { issue: closed, comments: [], shows, ask: [ask, ask], page: async () => 'A Long Show opens soon' });
  assert.equal(j.verdict, 'cannot_tell');
  assert.ok(R.pageText(`<header>31 reviews</header>${'word '.repeat(3400)}Creative Team`).endsWith('Creative Team'));
  assert.match(R.pageText('<header>31 reviews</header>'), /31 reviews/);
});

test('a correction the intake merged into the first message is what gets checked', () => {
  const [m] = C.mergeMessages([{ _date: 'D', message: 'Add Vanguard' }], { D: { message: 'Add Vanguard\nactually Stage West' } });
  assert.match(m.message, /Stage West/);
});
