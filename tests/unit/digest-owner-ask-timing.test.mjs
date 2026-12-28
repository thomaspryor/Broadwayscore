// BRO-9896: on 2026-12-24 a worker wrote a technical question on BRO-9641 at 12:58 UTC, the morning digest read the
// board at 13:00 and listed it as "1 decision for you, waiting 4 days", and it was settled without the owner at 13:10.
// The class guarded here: an ask reaches the owner's digest (a) before the chat-first wait the decision email honours,
// (b) dated by its card instead of by the question, or (c) without anyone checking it is the owner's to answer.
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { guardProcessExit } from '../helpers/process-exit-guard.mjs';

afterEach(() => {
  process.exitCode = 0;
});
guardProcessExit();

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
process.env.OWNER_ESCALATION_LOG_FILE = path.join(makeTmpDir(after, 'oat-'), 'advisory.log');
const { buildDecisionsSection, questionAskedAt, splitHeldApprovals, findOwnerDecisions } = require('../../scripts/lib/owner-decision-notify.js');
const chatFirst = require('../../scripts/lib/owner-ask-chat-first.js');
const gate = require('../../scripts/lib/owner-escalation-gate.js');
const { checkReportAskJudged } = require('../../scripts/lib/report-owner-question-guard.js');
const { buildSubject, buildHtml, mergeNeedsYouSections } = require('../../scripts/send-morning-digest.js');
const { buildOwnerView } = require('../../scripts/lib/autonomous-email-render.js');

// The real BRO-9641 block.
const ASK = [
  'DECISION NEEDED: Should the AI scoring job be rebuilt so its parallel parts stop saving progress to the same files at once?',
  'In plain words: when the scoring job runs in many parts at once, each part saves its progress to shared files, and the saves can collide. A short delay between parts already reduces the collisions. The rebuild would have each part hand its progress to one final step that saves once. It touches the automation that runs the scoring, so it needs your sign-off.',
  'Why this is your call: it changes the automation that runs paid scoring jobs.',
  'Option A - Rebuild: no more collisions / a larger change to the scoring automation.',
  'Option B - Cancel and keep the delay: no risk / collisions could return if more parts are added.',
  'My recommendation: Option B because the delay is working and the rebuild buys little now.',
  'Default: nothing changes and the card stays paused.',
].join('\n');
const AT = Date.parse('2026-12-24T12:58:36Z');
const HOUR = 3600000;
const iso = (t) => new Date(t).toISOString();
const card = (over = {}) => ({
  identifier: 'BRO-9641', title: 'Cut parallel-shard bookkeeping writers', url: 'https://linear.app/x/issue/BRO-9641', priority: 3,
  createdAt: '2026-12-19T20:42:33Z', description: `${ASK}\n\nOlder card text.`, labels: { nodes: [] },
  comments: { nodes: [
    { id: 'a', createdAt: '2026-12-21T11:33:31Z', body: '**Session report (paused)**\n\nNot started: needs a plan first.' },
    { id: 'b', createdAt: iso(AT), body: `**Session report (paused)**\n\n${ASK}` },
  ] }, ...over,
});
const withComments = (...extra) => { const c = card(); c.comments.nodes.push(...extra); return c; };
const rev = chatFirst.revisionOf(findOwnerDecisions([card()])[0].question);
const seen = (t) => ({ id: 's', createdAt: iso(t), body: chatFirst.seenComment(rev) });
const posted = (t) => ({ id: 'p', createdAt: iso(t), body: chatFirst.postedComment(rev, 'https://claude.ai/x') });
const listedAt = (issue, t) => ((buildDecisionsSection([issue], { now: new Date(t), secret: '' }) || {}).items || []).length;

test('the Dec 24 case: a two-minute-old question is not in the digest, its subject or its body', (t) => {
  // Hermetic: the body also reads bot-written ledgers under data/audit; here they are absent.
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (f, ...a) => {
    if (/[\\/]data[\\/]audit[\\/]/.test(String(f))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return read(f, ...a);
  });
  const now = new Date('2026-12-24T13:00:00Z');
  const s = buildDecisionsSection([card()], { now, secret: '' });
  assert.equal(s.items.length, 0);
  assert.deepEqual(s.heldCardUrls, ['https://linear.app/x/issue/BRO-9641']);
  assert.doesNotMatch(buildSubject({ needsYou: s, now }), /decision/);
  assert.doesNotMatch(buildHtml({ sections: { needsYou: s }, now }), /Decisions waiting on you|parallel parts/);
});

test('a held card does not come back under the Review queue heading', () => {
  const s = buildDecisionsSection([card()], { now: new Date(AT + 60000), secret: '' });
  const view = buildOwnerView({ needsYou: s, inReviewBacklog: { items: [{ title: 'x', url: card().url }], moreCount: 0 } });
  assert.equal(view.decisions, 0);
  assert.equal(mergeNeedsYouSections({ bannerText: '1 tab', items: [{ title: 't' }] }, s).bannerText, '1 tab');
});

test('it waits for the chat like the email does, then the digest lists it', () => {
  assert.equal(listedAt(withComments(seen(AT + 1.6 * HOUR)), AT + 3 * HOUR), 0, 'seen by the emailer, chat has its 2 hours');
  assert.equal(listedAt(withComments(seen(AT + 1.6 * HOUR), posted(AT + 2 * HOUR)), AT + 6 * HOUR), 0, 'posted in the chat, under 5 hours');
  assert.equal(listedAt(withComments(seen(AT + 1.6 * HOUR), posted(AT + 2 * HOUR)), AT + 7.1 * HOUR), 1, 'unanswered in the chat for 5 hours');
  assert.equal(listedAt(withComments(seen(AT + 1.6 * HOUR)), AT + 4 * HOUR), 1, 'the chat never posted it');
});

test('fail open: an ask is never hidden by a dead emailer, an undated question or endless activity', () => {
  assert.equal(listedAt(card(), AT + 2.1 * HOUR), 1, 'the emailer never marked it');
  assert.equal(listedAt(card({ comments: { nodes: [] } }), AT + 60000), 1, 'no comment dates the question');
  assert.equal(listedAt(card({ createdAt: iso(AT), comments: { nodes: [] } }), AT + 60000), 0, 'a card filed a minute ago waits');
  assert.equal(listedAt(card({ createdAt: null, comments: { nodes: [] } }), AT), 1, 'no dates at all');
  const busy = Array.from({ length: 14 }, (_, i) => ({ id: `n${i}`, createdAt: iso(AT + i * HOUR), body: 'Progress note.' }));
  assert.equal(listedAt(withComments(...busy), AT + 13.1 * HOUR), 1, 'activity holds for at most 12 hours');
  // A job that comments every day just before the digest: held the first morning, listed from the second.
  const daily = [1, 2, 3].map((d) => ({ id: `d${d}`, createdAt: iso(AT + d * 24 * HOUR - 600000), body: 'Nightly note.' }));
  assert.equal(listedAt(withComments(daily[0]), AT + 24 * HOUR + 60000), 1);
  assert.equal(listedAt(withComments(...daily), AT + 72 * HOUR), 1);
  // Already emailed: the wait is over, whatever is written on the card afterwards.
  const link = require('../../src/lib/owner-decision-link.js');
  const ref = link.decisionRef('k', 'BRO-9641', link.questionHash(findOwnerDecisions([card()])[0].question));
  const emailed = withComments({ id: 'e', createdAt: iso(AT + 2 * HOUR), body: `Emailed.\n\n${link.emailMarker(ref)}` }, { id: 'n', createdAt: iso(AT + 3 * HOUR), body: 'Progress note.' });
  assert.equal(buildDecisionsSection([emailed], { now: new Date(AT + 3.1 * HOUR), secret: 'k' }).items.length, 1);
});

test('a question typed into the description waits too, and never takes the age of a different question', () => {
  const edited = card({ updatedAt: iso(AT), comments: { nodes: [{ id: 'o', createdAt: '2026-12-19T21:00:00Z', body: 'DECISION NEEDED: Should we move to a new host?' }] } });
  assert.equal(listedAt(edited, AT + 60000), 0);
  assert.equal(questionAskedAt(edited, findOwnerDecisions([edited])[0]), null);
  assert.equal(listedAt(edited, AT + 2.1 * HOUR), 1, 'the emailer never marked it');
  assert.match(require('../../scripts/lib/owner-decision-fetch.js').OPEN_ISSUES_QUERY, /updatedAt/);
});

test('awaiting-owner approvals wait the same way', () => {
  const c = withComments(seen(AT + 1.6 * HOUR));
  c.labels = { nodes: [{ name: 'awaiting-owner' }] };
  assert.deepEqual(splitHeldApprovals([c], { now: AT + 2 * HOUR, secret: '' }).held.map((i) => i.identifier), ['BRO-9641']);
  assert.equal(splitHeldApprovals([c], { now: AT + 9 * HOUR, secret: '' }).ready.length, 1);
});

test('the age is the question\'s, never the card\'s', () => {
  const day = 24 * HOUR;
  const s = buildDecisionsSection([card()], { now: new Date(AT + 2.5 * day), secret: '' });
  assert.equal(s.items[0].ageDays, 2, 'a card five days older than its question');
  // A different, older question on the same card does not age the new one; nor does one the owner already settled.
  const older = card();
  older.comments.nodes.unshift({ id: 'o', createdAt: '2026-12-20T00:00:00Z', body: 'DECISION NEEDED: Should we move to a new host?' });
  assert.equal(questionAskedAt(older, findOwnerDecisions([older])[0]), AT);
  const again = card();
  again.comments.nodes.unshift({ id: 'q', createdAt: '2026-12-20T00:00:00Z', body: ASK }, { id: 'r', createdAt: '2026-12-20T01:00:00Z', body: 'OWNER-CLEARED: not now.' });
  assert.equal(questionAskedAt(again, findOwnerDecisions([again])[0]), AT);
  // Unknown stays unknown: no number is better than a wrong one.
  const undated = card({ comments: { nodes: [] } });
  assert.equal(questionAskedAt(undated, findOwnerDecisions([undated])[0]), null);
  assert.equal(buildDecisionsSection([undated], { now: new Date(AT), secret: '' }).items[0].ageDays, null);
});

const saysB = async () => ({ label: 'B', category: 'none', confidence: 0.95, reason: 'internal architecture' });
const saysA = async () => ({ label: 'A', category: 'product', confidence: 0.95, reason: 'readers see it' });
const never = async () => { throw new Error('judge must not run'); };

test('a session writing a technical question is refused and told to decide', async () => {
  assert.equal(gate.gateText(ASK, { log() {} }).refuse, false, 'the rules alone let this one through');
  const r = await checkReportAskJudged({ status: 'paused', summary: ASK }, { env: {}, judge: saysB });
  assert.equal(r.hidden, true);
  assert.match(r.reason, /Decide it yourself/);
  assert.equal((await checkReportAskJudged({ status: 'paused', summary: `Report. ${ASK}` }, { env: {}, judge: saysB })).hidden, true, 'inline form too');
  const adv = await checkReportAskJudged({ status: 'paused', summary: ASK }, { env: { OWNER_ESCALATION_ENFORCE: '0' }, judge: saysB });
  assert.equal(adv.hidden, false);
  assert.match(adv.advisory, /advisory/);
});

test('a real owner question still gets through', async () => {
  const pass = async (summary, judge) => assert.equal((await checkReportAskJudged({ status: 'paused', summary }, { env: {}, judge })).hidden, false);
  await pass(ASK, saysA);
  await pass(ASK, async () => null);
  await pass(ASK, async () => { throw new Error('model down'); });
  await pass(`${ASK}\nOwner call: product`, never);
  await pass('Paused: waiting for the nightly run.', never);
  const lower = `${ASK}\nOwner call: product`.replace('DECISION NEEDED', 'Decision needed');
  assert.equal((await gate.gateTextJudged(lower, { env: {}, judge: never, log() {} })).refuse, false);
});

// Runs the real report and create paths with only the network and the verdict stubbed, so an inverted or
// ignored refusal fails here (a source-text match would not).
async function withVerdict(refuse, fn) {
  const real = { judged: gate.gateTextJudged, fetch: global.fetch, exit: process.exit, err: console.error, log: console.log, key: process.env.LINEAR_API_KEY };
  const seenCalls = { judged: 0, writes: 0, exit: null };
  gate.gateTextJudged = async () => { seenCalls.judged += 1; return refuse ? { refuse: true, message: 'Decide it yourself.' } : { refuse: false }; };
  process.env.LINEAR_API_KEY = 'test-key';
  process.exit = (c) => { seenCalls.exit = c; throw new Error('EXIT'); };
  console.error = () => {}; console.log = () => {};
  try { await fn(seenCalls); } finally {
    gate.gateTextJudged = real.judged; global.fetch = real.fetch; process.exit = real.exit; console.error = real.err; console.log = real.log;
    if (real.key === undefined) delete process.env.LINEAR_API_KEY; else process.env.LINEAR_API_KEY = real.key;
  }
}
const cardOnLinear = (calls, description) => {
  global.fetch = async (_u, o) => {
    if (JSON.parse(o.body).query.includes('issue(id:')) return { json: async () => ({ data: { issue: { id: 'u', identifier: 'BRO-9458', title: 'Fixture', description, priority: 2, url: 'https://linear.app/x/issue/BRO-9458', state: { id: 's', name: 'In Progress', type: 'started' }, labels: { nodes: [] }, comments: { nodes: [] } } } }) };
    calls.writes += 1;
    throw new Error('STOP: a write was reached');
  };
};

test('linear-session.js report: a refused question posts nothing, an accepted one posts', async () => {
  const { cmdReport } = require('../../scripts/linear-session.js');
  const report = { issue: 'BRO-9458', status: 'paused', summary: ASK };
  await withVerdict(true, async (c) => {
    cardOnLinear(c, 'Work.');
    await assert.rejects(cmdReport(report), /EXIT/);
    assert.deepEqual([c.judged, c.exit, c.writes], [1, 6, 0]);
  });
  await withVerdict(false, async (c) => {
    cardOnLinear(c, 'Work.');
    await assert.rejects(cmdReport(report), /STOP/);
    assert.equal(c.judged, 1);
  });
  // The card already asks: the report puts nothing new to the owner, so restating it is not refused.
  await withVerdict(true, async (c) => {
    cardOnLinear(c, ASK);
    await assert.rejects(cmdReport(report), /STOP/);
    assert.equal(c.judged, 0);
  });
});

test('card creation: a session is judged and refused, an automated filer keeps the rules alone', async () => {
  const { createLinearIssue } = require('../../scripts/lib/linear-issue-create.js');
  const client = new Proxy({}, { get: () => () => { throw new Error('STOP: reached Linear'); } });
  const create = (source) => createLinearIssue({ title: 'Cut the parallel writers', description: ASK, park: 'waiting on the owner to decide the question above', client, source, newAnyway: true });
  await withVerdict(true, async (c) => {
    await assert.rejects(create('session'), (e) => e.code === 'OWNER_ESCALATION_REFUSED');
    assert.equal(c.judged, 1);
  });
  await withVerdict(true, async (c) => {
    await assert.rejects(create('workflow:test'), (e) => e.code !== 'OWNER_ESCALATION_REFUSED');
    assert.equal(c.judged, 0);
  });
});

test('a unit test never reaches a paid model', async () => {
  const { judgeOwnerAsk } = require('../../scripts/lib/owner-escalation-judge.js');
  assert.equal(await judgeOwnerAsk(ASK, { env: { NODE_TEST_CONTEXT: 'child', GEMINI_API_KEY: 'x' } }), null);
});
