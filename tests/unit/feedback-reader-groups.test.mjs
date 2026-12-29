// One reader, several reports, one reply (owner, 2026-12-28).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { groupByReader } = require('../../scripts/lib/feedback-reader-groups.js');
const G = require('../../scripts/lib/gmail-draft.js');
const FF = require('../../scripts/lib/fixed-followup.js');
const { READER_REPLY_CLOSING_LINE: CLOSING } = require('../../scripts/lib/reader-reply-closing.js');

const NEWS = 'You were right, the audience score was an old one and it now matches.';
const NOW = Date.parse('2026-12-29T00:00:00Z');
const rep = (number, sentAt, closedAt = null, email = 'a@example.com') => ({ number, email, sentAt, closedAt, ready: Boolean(closedAt) });
const nums = (groups) => groups.map((g) => g.map((r) => r.number));

test('five reports in a day from one reader are one reply, whatever the address case', () => {
  const r = [1, 2, 3, 4, 5].map((n) => rep(n, `2026-12-28T0${n}:00:00Z`, '2026-12-28T20:00:00Z', n % 2 ? 'A@example.com' : 'a@example.com'));
  assert.deepEqual(nums(groupByReader(r, NOW).send), [[1, 2, 3, 4, 5]]);
});

test('a finished report waits for the same reader\'s others, but not past 48 hours', () => {
  const r = [rep(1, '2026-12-28T01:00:00Z', '2026-12-28T20:00:00Z'), rep(2, '2026-12-28T02:00:00Z')];
  const early = groupByReader(r, NOW);
  assert.deepEqual(early.send, []);
  assert.deepEqual(early.wait.map((w) => [w.report.number, w.waitingFor]), [[1, [2]]]);
  assert.deepEqual(nums(groupByReader(r, Date.parse('2026-12-30T21:00:00Z')).send), [[1]]);
});

test('other readers, reports weeks apart and reports without an address are not mixed', () => {
  const c = '2026-12-28T20:00:00Z';
  const r = [rep(1, '2026-12-01T00:00:00Z', c), rep(2, '2026-12-28T00:00:00Z', c), rep(3, '2026-12-28T00:00:00Z', c, 'b@example.com'), rep(4, '2026-12-28T00:00:00Z', c, null), rep(5, '2026-12-28T00:00:00Z', c, null)];
  assert.deepEqual(nums(groupByReader(r, NOW).send).sort(), [[1], [2], [3], [4], [5]]);
});

test('the combined reply greets once, thanks once and covers every report', async () => {
  const reports = ['Suffs', 'Bug', 'Once'].map((show) => ({ reader: { name: 'Sam Lee', show, message: 'm' }, kind: 'fixed', fixNote: 'n', url: `https://broadwayscorecard.com/show/${show}` }));
  const r = await FF.buildCombinedReply({ reports, complete: async () => NEWS });
  assert.equal(r.text.match(/^Hi /gm).length, 1);
  assert.equal(r.text.match(/Thanks so much/g).length, 1);
  assert.equal(r.text.split(CLOSING).length, 2);
  for (const show of ['Suffs', 'Bug', 'Once']) assert.ok(r.text.includes(`${show}: ${NEWS}\nhttps://`));
});

test('reports answered together are live only when all are, and fixed when any is', () => {
  const o = (...r) => FF.groupOutcome(r.map(([kind, live]) => ({ kind, live })));
  assert.deepEqual(o(['fixed', true], ['fixed', false]), { kind: 'fixed', live: false, sha: null });
  assert.deepEqual(o(['unchanged', null], ['fixed', true]), { kind: 'fixed', live: true, sha: null });
  assert.equal(o(['unchanged', null], ['already', null]).kind, 'already');
});

test('a request with no model wording is not called a mistake; another reader\'s untouched draft is said to be so', async () => {
  const part = (show, contentRequest) => ({ reader: { show }, kind: 'fixed', contentRequest });
  const r = await FF.buildCombinedReply({ reports: [part('Suffs', true), part('Bug', false)] });
  assert.match(r.text, /Suffs: It's on the site now\.\n/);
  assert.match(r.text, /Bug: You were right/);
  const mail = FF.buildFixedFollowupEmail({ issueNumber: 1, reader: {}, live: true, reply: { subject: 's', text: 't' }, draft: { ok: false }, others: [{ email: 'b@example.com', text: 'THE WORDING', draft: { ok: true, otherDraft: true } }] });
  assert.match(mail.text, /left it alone[\s\S]*THE WORDING/);
});

const env = { GMAIL_CLIENT_ID: 'i', GMAIL_CLIENT_SECRET: 's', GMAIL_REFRESH_TOKEN: 'r' };
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const FORM_THREAD = { messages: [{ labelIds: ['INBOX'], payload: { headers: [{ name: 'From', value: 'Formspree <noreply@formspree.io>' }] } }] };
async function draftWith(waiting, thread = FORM_THREAD) {
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    if (url === G.TOKEN_URL) return json({ access_token: 'tok' });
    if (init.method) { writes.push({ method: init.method, raw: Buffer.from(JSON.parse(init.body).message.raw, 'base64url').toString() }); return json({ id: 'new' }); }
    if (url.startsWith(`${G.DRAFTS_URL}?`)) return json(/newer_than/.test(url) && waiting ? { drafts: [{ id: 'w' }] } : {});
    if (url.startsWith(`${G.DRAFTS_URL}/w`)) return json({ id: 'w', message: { threadId: 'T1', snippet: '', ...waiting } });
    if (url.startsWith(`${G.THREADS_URL}/T1`)) return json(thread);
    return json({});
  };
  const out = await G.createGmailDraft({ to: 'a@example.com', subject: 'Re: Bug', text: `Hi Sam,\n\nBug news\n\n${CLOSING}\n\nTom`, addition: 'Bug: news', reports: [2], env, fetchImpl });
  const body = writes[0] && Buffer.from(writes[0].raw.split('\r\n\r\n')[1].replace(/\s/g, ''), 'base64').toString();
  return { out, writes, body };
}
const plain = (text, headers = []) => ({ payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Re: x' }, ...headers], body: { data: Buffer.from(text).toString('base64url') } } });
const OURS = [{ name: 'X-Scorecard-Draft', value: '1' }];
const TEXT = `Hi Sam,\r\n\r\nSuffs: fixed.\r\n\r\n${CLOSING}\r\n\r\nTom`;

test('news for a reader whose reply is still waiting goes into that reply', async () => {
  const { out, writes, body } = await draftWith(plain(TEXT, OURS));
  assert.equal(out.added, true);
  assert.deepEqual(writes.map((w) => w.method), ['PUT']);
  assert.match(writes[0].raw, /X-Scorecard-Draft: 1,2\r/);
  assert.ok(body.indexOf('Suffs: fixed.') < body.indexOf('Bug: news') && body.indexOf('Bug: news') < body.indexOf(CLOSING));
});

test('a draft the owner wrote or edited is never changed, and no second one is made', async () => {
  for (const w of [plain(TEXT), { payload: { mimeType: 'multipart/alternative', headers: OURS } }]) {
    const { out, writes } = await draftWith(w);
    assert.equal(out.otherDraft, true);
    assert.deepEqual(writes, []);
  }
});

test('an unsent mail about something else is not the answer to their report (#1266)', async () => {
  const msg = (from, to, labels = ['INBOX']) => ({ labelIds: labels, payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }] } });
  // The weekly volunteer sheet: only our own mail and the draft in the thread.
  const sheet = { messages: [msg('Tom <hi@broadwayscorecard.com>', 'a@example.com', ['SENT']), msg('a@example.com', 'owner@example.com'), msg('hi@broadwayscorecard.com', 'a@example.com', ['DRAFT'])] };
  for (const thread of [sheet, {}]) {
    const { out, writes } = await draftWith(plain(TEXT), thread);
    assert.equal(out.otherDraft, undefined);
    assert.deepEqual(writes.map((w) => w.method), ['POST']);
  }
  // His own answer to mail they sent to the reader inbox does count.
  const mailed = { messages: [msg('Ann <A@example.com>', 'hi@broadwayscorecard.com')] };
  assert.equal((await draftWith(plain(TEXT), mailed)).out.otherDraft, true);
});

test('a retry does not add the same news twice; an acknowledgement does not count as the reply', async () => {
  assert.deepEqual((await draftWith(plain(TEXT.replace('Suffs: fixed.', 'Bug: worded differently'), [{ name: 'X-Scorecard-Draft', value: '1,2' }]))).writes, []);
  const ack = await draftWith({ ...plain('x'), snippet: 'Thanks. I&#39;m looking into it.' });
  assert.deepEqual(ack.writes.map((w) => w.method), ['POST']);
  assert.deepEqual((await draftWith(null)).writes.map((w) => w.method), ['POST']);
});
