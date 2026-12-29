// BRO-9302 (owner, 2026-12-14): "Why doesn't this get added as a draft in gmail
// in reply to the Formspree submission?" The reader reply draft now sits in the
// thread of the reader's Formspree notification, as a proper reply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const G = require('./gmail-draft.js');
const D = require('./feedback-reply-drafts.js');

const env = { GMAIL_CLIENT_ID: 'i', GMAIL_CLIENT_SECRET: 's', GMAIL_REFRESH_TOKEN: 'r' };
const SUBMITTED = '2026-11-23T22:35:00Z';
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 404, json: async () => body });

function mailbox({ formspree = true, sentInThread = false, draftsInThread = [], draftSnippets = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url === G.TOKEN_URL) return json({ access_token: 'tok' });
    if (url.startsWith(`${G.MESSAGES_URL}?`)) {
      const q = decodeURIComponent(url);
      if (/from:formspree\.io/.test(q)) return json(formspree ? { messages: [{ id: 'far' }, { id: 'fs1' }] } : {});
      return json({}); // in:sent check: nothing sent to this address
    }
    if (url.startsWith(`${G.MESSAGES_URL}/fs1?`)) return json({ id: 'fs1', threadId: 'T1', internalDate: String(Date.parse('2026-11-23T22:32:40Z')), payload: { headers: [{ name: 'Message-ID', value: '<abc@formspree.io>' }, { name: 'Subject', value: 'New submission from Broadway Scorecard Feedback' }] } });
    if (url.startsWith(`${G.MESSAGES_URL}/far?`)) return json({ id: 'far', threadId: 'T0', internalDate: String(Date.parse('2026-11-21T09:00:00Z')), payload: { headers: [{ name: 'Message-ID', value: '<old@formspree.io>' }, { name: 'Subject', value: 'New submission from Broadway Scorecard Feedback' }] } });
    if (url.startsWith(`${G.THREADS_URL}/T1`)) return json({ messages: [{ labelIds: ['INBOX'] }, ...(sentInThread ? [{ labelIds: ['SENT'], payload: { headers: [{ name: 'To', value: 'terrence.fixed@example.com' }, { name: 'In-Reply-To', value: '<abc@formspree.io>' }] } }] : [])] });
    if (url.startsWith(`${G.DRAFTS_URL}?`)) return json({ drafts: draftsInThread });
    if (url.startsWith(`${G.DRAFTS_URL}/`)) { const id = url.slice(G.DRAFTS_URL.length + 1).split('?')[0]; return json({ id, message: { snippet: draftSnippets[id] ?? 't' } }); }
    if (url === G.DRAFTS_URL) return json({ id: 'd-new' });
    throw new Error(`unexpected ${url}`);
  };
  return { calls, fetchImpl };
}

const raw = (call) => Buffer.from(JSON.parse(call.init.body).message.raw, 'base64url').toString('utf8');

test('the draft is a reply in the Formspree thread closest to the report', async () => {
  const m = mailbox();
  const d = await G.createGmailDraft({ to: 'terrence@example.com', subject: 'Re: Falls for Jodie', text: 'Hi Terrence,\n\nbody\n\nTom', repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: m.fetchImpl });
  assert.deepEqual(d, { ok: true, id: 'd-new', threaded: true });
  const create = m.calls.find((c) => c.url === G.DRAFTS_URL);
  assert.equal(JSON.parse(create.init.body).message.threadId, 'T1');
  const mime = raw(create);
  assert.match(mime, /^To: terrence@example\.com\r\n/);
  assert.match(mime, /\r\nSubject: Re: New submission from Broadway Scorecard Feedback\r\n/);
  assert.match(mime, /\r\nIn-Reply-To: <abc@formspree\.io>\r\nReferences: <abc@formspree\.io>\r\n/);
  assert.ok(!m.calls.some((c) => /\/send\b/.test(c.url)), 'never sends');
});

test('a reply the owner already sent in that thread (even to a corrected address) means no draft', async () => {
  const m = mailbox({ sentInThread: true });
  const d = await G.createGmailDraft({ to: 'terrence.typo@example.com', subject: 's', text: 't', repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: m.fetchImpl });
  assert.deepEqual(d, { ok: false, reason: 'already-replied', alreadyReplied: true });
  assert.ok(!m.calls.some((c) => c.url === G.DRAFTS_URL));
});

test('a retry finds its own threaded draft, not another reader\'s look-alike subject', async () => {
  const other = mailbox({ draftsInThread: [{ id: 'other', message: { threadId: 'T9' } }] });
  assert.equal((await G.createGmailDraft({ to: 'a@example.com', subject: 's', text: 't', repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: other.fetchImpl })).id, 'd-new');
  const mine = mailbox({ draftsInThread: [{ id: 'mine', message: { threadId: 'T1' } }] });
  assert.deepEqual(await G.createGmailDraft({ to: 'a@example.com', subject: 's', text: 't', repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: mine.fetchImpl }), { ok: true, id: 'mine', existing: true, threaded: true });
});

test('no Formspree email found: a plain draft, as before', async () => {
  const m = mailbox({ formspree: false });
  const d = await G.createGmailDraft({ to: 'a@example.com', subject: 'Re: Hamilton', text: 't', repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: m.fetchImpl });
  assert.deepEqual(d, { ok: true, id: 'd-new' });
  const create = m.calls.find((c) => c.url === G.DRAFTS_URL);
  assert.equal(JSON.parse(create.init.body).message.threadId, undefined);
  assert.doesNotMatch(raw(create), /In-Reply-To/);
});

test('header helpers refuse injected or malformed values', () => {
  assert.equal(G.cleanMessageId('<a@b>\r\nBcc: x@y.com'), null);
  assert.equal(G.cleanMessageId(' <a@b> '), '<a@b>');
  assert.equal(G.replySubject('Re: x'), 'Re: x');
  assert.equal(G.replySubject('x'), 'Re: x');
  assert.doesNotMatch(Buffer.from(G.buildRawMessage({ to: 'a@b.co', subject: 's', text: 't', inReplyTo: '<x>\r\nBcc: e@f.co' }), 'base64url').toString(), /Bcc|In-Reply-To/);
});

test('live-request replies (show/reviews added) also go in Gmail Drafts and the owner email says so', async () => {
  const sent = [];
  const entry = { kind: 'missing-reviews', key: 'k', submissionId: 's1', title: 'Hamilton', requestedAt: SUBMITTED };
  const seen = [];
  const out = await D.draftLiveRequestReplies([{ entry, url: 'https://broadwayscorecard.com/show/hamilton' }], {
    lookupReader: () => ({ name: 'Terrence Mosley', email: 't@example.com', show: 'Hamilton', message: 'reviews?' }),
    transport: async (p) => sent.push(p),
    gmailDraft: async (p) => { seen.push(p); return { ok: true, id: 'd', threaded: true }; },
    env: { OWNER_EMAIL: 'owner@example.com' },
  });
  assert.equal(out[0].status, 'drafted');
  assert.deepEqual({ to: seen[0].to, since: seen[0].repliedSinceIso, thread: seen[0].threadWithSubmission }, { to: 't@example.com', since: SUBMITTED, thread: true });
  assert.ok(seen[0].text.startsWith('Hi Terrence,'));
  assert.deepEqual(sent[0].to, ['owner@example.com']);
  assert.match(sent[0].text, /waiting in your Gmail Drafts, in the thread with their original message/);
  assert.doesNotMatch(sent[0].text, /Open as email/);
  // already answered in the thread: no owner email, and it is not retried
  const e2 = { kind: 'missing-reviews', key: 'k2', submissionId: 's2', title: 'Hamilton', requestedAt: SUBMITTED };
  const out2 = await D.draftLiveRequestReplies([{ entry: e2 }], { lookupReader: () => ({ email: 't@example.com' }), transport: async (p) => sent.push(p), gmailDraft: async () => ({ ok: false, alreadyReplied: true }), env: { OWNER_EMAIL: 'o@example.com' } });
  assert.equal(out2[0].reason, 'already-replied');
  assert.ok(e2.replyDraftedAt);
  assert.equal(sent.length, 1);
});

// Gmail files every Formspree notification into shared threads (same subject),
// so a reply to one reader must not hide another reader's report.
test('ownerRepliedInThread: shared thread only counts a reply to this notification or this reader', async () => {
  const h = (to, irt) => ({ headers: [{ name: 'To', value: to }, ...(irt ? [{ name: 'In-Reply-To', value: irt }] : [])] });
  const note = (id) => ({ id, labelIds: ['CATEGORY_UPDATES'], payload: h('thomas.pryor@gmail.com') });
  const sent = (id, to, irt) => ({ id, labelIds: ['SENT'], payload: h(to, irt) });
  const run = (messages, parentMessageId, readerEmail) => G.ownerRepliedInThread({
    token: 't', threadId: 'T', parentMessageId, readerEmail,
    fetchImpl: async () => ({ ok: true, json: async () => ({ messages }) }),
  });
  // A and B both wrote; the owner answered A only (even if A wrote first and B's report arrived before his reply).
  const thread = [note('a'), note('b'), sent('s', 'a@example.com', '<a@formspree.io>')];
  assert.equal(await run(thread, '<a@formspree.io>', 'a@example.com'), true, 'A answered');
  assert.equal(await run(thread, '<b@formspree.io>', 'b@example.com'), false, 'a reply to A does not answer B');
  // #1203: reply to the notification went to a mistyped address, then resent: still answered.
  assert.equal(await run([note('x'), sent('s1', 'typo@example.com', '<x@formspree.io>')], '<x@formspree.io>', 'right@example.com'), true);
  // Written fresh to the reader (not a reply in the thread) also counts.
  assert.equal(await run([note('x'), sent('s2', 'Right <right@example.com>')], '<x@formspree.io>', 'right@example.com'), true);
});

test('an unsent acknowledgement draft in the thread does not stand in for the fixed reply', async () => {
  const m = mailbox({ draftsInThread: [{ id: 'ack', message: { threadId: 'T1' } }], draftSnippets: { ack: 'Hi Terrence, Thanks for letting me know. I&#39;m looking into it.' } });
  const d = await G.createGmailDraft({ to: 'terrence@example.com', subject: 's', text: "Hi Terrence,\n\nIt's fixed now.\n\nTom", repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: m.fetchImpl });
  assert.equal(d.id, 'd-new');
  const same = mailbox({ draftsInThread: [{ id: 'mine', message: { threadId: 'T1' } }], draftSnippets: { mine: 'Hi Terrence, It&#39;s fixed now. Tom' } });
  assert.deepEqual(await G.createGmailDraft({ to: 'terrence@example.com', subject: 's', text: "Hi Terrence,\n\nIt's fixed now.\n\nTom", repliedSinceIso: SUBMITTED, threadWithSubmission: true, env, fetchImpl: same.fetchImpl }), { ok: true, id: 'mine', existing: true, threaded: true });
});

test('skipIfAnswered:false still drafts the second reply after an answer', async () => {
  const m = mailbox({ sentInThread: true });
  const d = await G.createGmailDraft({ to: 'terrence.fixed@example.com', subject: 's', text: 't', repliedSinceIso: SUBMITTED, threadWithSubmission: true, skipIfAnswered: false, env, fetchImpl: m.fetchImpl });
  assert.equal(d.id, 'd-new');
});

test('BRO-10282: the owner mail a reader is answering is not an answer to that reader', async () => {
  const mail = (id, label, at, to) => ({ id, labelIds: [label], internalDate: String(at), payload: { headers: [{ name: 'To', value: to }] } });
  const run = (messages) => G.ownerRepliedInThread({
    token: 't', threadId: 'T', parentMessageId: '<r@example.com>', parentSentAt: 2000, readerEmail: 'reader@example.com',
    fetchImpl: async () => ({ ok: true, json: async () => ({ messages }) }),
  });
  const thread = [mail('welcome', 'SENT', 1000, 'reader@example.com'), mail('r', 'INBOX', 2000, 'hi@example.com')];
  assert.equal(await run(thread), false, 'the earlier welcome mail is not a reply');
  assert.equal(await run([...thread, mail('ans', 'SENT', 3000, 'reader@example.com')]), true, 'a later mail is');
});
