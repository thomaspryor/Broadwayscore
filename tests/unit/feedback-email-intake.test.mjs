// BRO-10282: mail from readers becomes feedback; robots, our own mail and answered mail do not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const I = require('../../scripts/lib/feedback-email-intake.js');
const G = require('../../scripts/lib/gmail-draft.js');

const T = Date.parse('2027-01-02T10:00:00Z');
const b64 = (s) => Buffer.from(s).toString('base64url');
const mail = (id, { from = 'Ann Reader <ann@example.com>', to = 'hi@broadwayscorecard.com', subject = 'Re: Quick question', text = 'Hi, a show is missing.', at = T, labels = ['INBOX'], extra = [], files = 0, threadId = id } = {}) => ({
  id, threadId, internalDate: String(at), labelIds: labels,
  payload: { mimeType: 'multipart/mixed', headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject }, ...extra],
    parts: [{ mimeType: 'text/plain', body: { data: b64(text) } }, ...Array.from({ length: files }, () => ({ mimeType: 'image/jpeg', filename: 'a.jpeg', body: {} }))] },
});
const env = { GMAIL_CLIENT_ID: 'i', GMAIL_CLIENT_SECRET: 's', GMAIL_REFRESH_TOKEN: 'r' };
const json = (body) => ({ ok: true, status: 200, json: async () => body });

/** A mailbox: inbox = ids found by the reader-inbox search, direct = by the known-reader search, sheetSentTo = who got the sheet. */
function mailbox({ all, inbox = [], direct = [], sheetSentTo = [], threads = {} }) {
  const queries = [];
  const fetchImpl = async (url) => {
    if (url === G.TOKEN_URL) return json({ access_token: 't' });
    if (url.endsWith('/profile')) return json({ emailAddress: 'owner@example.com' });
    if (url.startsWith(`${G.MESSAGES_URL}?`)) {
      const q = new URL(url).searchParams.get('q');
      queries.push(q);
      if (q.startsWith('in:sent')) return json(sheetSentTo.some((a) => q.includes(a)) ? { messages: [{ id: 'x' }] } : {});
      return json({ messages: (q.includes('to:owner@example.com') ? direct : inbox).map((id) => ({ id })) });
    }
    const id = decodeURIComponent(url.split('?')[0].split('/').pop());
    if (url.startsWith(G.THREADS_URL)) return json({ messages: threads[id] || [all.find((m) => m.threadId === id)] });
    return json(all.find((m) => m.id === id));
  };
  return { fetchImpl, queries };
}

test('mail to a reader inbox becomes a form-shaped submission keyed by its time', async () => {
  const box = mailbox({ all: [mail('a')], inbox: ['a'] });
  const { submissions } = await I.fetchEmailedFeedback({ env, fetchImpl: box.fetchImpl });
  assert.equal(submissions.length, 1);
  assert.deepEqual([submissions[0]._date, submissions[0].name, submissions[0].email, submissions[0].message], ['2027-01-02T10:00:00.000Z', 'Ann Reader', 'ann@example.com', 'Hi, a show is missing.']);
  assert.match(box.queries[0], /to:hi@broadwayscorecard\.com/);
  assert.match(box.queries[0], /to:updates@broadwayscorecard\.com/);
  const again = await I.fetchEmailedFeedback({ env, fetchImpl: box.fetchImpl, processedIds: [submissions[0]._date] });
  assert.equal(again.submissions.length, 0);
});

test('robots, lists, our own mail, answered mail and older mail are left alone', async () => {
  const h = (name, value) => ({ extra: [{ name, value }] });
  const all = [
    mail('form', { from: 'Formspree <noreply@formspree.io>' }), mail('bounce', { from: 'Mail Delivery <mailer-daemon@googlemail.com>' }),
    mail('ours', { from: 'updates@broadwayscorecard.com' }), mail('away', h('Auto-Submitted', 'auto-replied')), mail('list', h('List-Unsubscribe', '<https://x>')),
    mail('sent', { labels: ['SENT'] }), mail('old', { at: Date.parse('2026-12-29T12:00:00Z') }), mail('answered'), mail('onlyquote', { text: '> hello' }),
  ];
  const box = mailbox({ all, inbox: all.map((m) => m.id), threads: { answered: [mail('answered'), mail('s', { labels: ['SENT'], at: T + 1000 })] } });
  const { submissions, log } = await I.fetchEmailedFeedback({ env, fetchImpl: box.fetchImpl });
  assert.deepEqual(submissions, []);
  assert.doesNotMatch(log.join(' '), /ann|example\.com/i);
});

test('a person who has not used the form and been sent the sheet is never read from the owner\'s own mail', async () => {
  const all = [mail('v', { from: 'Vol <vol@example.com>', to: 'owner@example.com', subject: 'Cast photo', files: 1 }), mail('f', { from: 'friend@example.com', to: 'owner@example.com' })];
  const run = (knownReaders, sheetSentTo) => I.fetchEmailedFeedback({ env, knownReaders, fetchImpl: mailbox({ all, direct: ['v', 'f'], sheetSentTo }).fetchImpl });
  assert.equal((await run([], ['vol@example.com'])).submissions.length, 0);
  const { submissions } = await run(['vol@example.com', 'friend@example.com'], ['vol@example.com']);
  assert.deepEqual(submissions.map((s) => s.email), ['vol@example.com']);
  assert.match(submissions[0].message, /^Subject: Cast photo\n\n[\s\S]*1 file attached/);
});

test('an answer to the owner\'s own mail is marked, so a plain thanks gets no drafted reply', async () => {
  const box = mailbox({ all: [mail('a')], inbox: ['a'], threads: { a: [mail('s', { labels: ['SENT'], at: T - 1000 }), mail('a')] } });
  assert.equal((await I.fetchEmailedFeedback({ env, fetchImpl: box.fetchImpl })).submissions[0]._followUp, true);
});

test('the quoted mail is dropped in the shapes mail apps write it', () => {
  for (const q of ['On Fri, 25 Dec 2026 at 15:02, Broadway Scorecard <updates@broadwayscorecard.com> wrote:\n> A diary', 'On Fri, Dec 25, 2026 at 3:02 PM Broadway Scorecard <\nupdates@broadwayscorecard.com> wrote:\n\nA diary', '-----Original Message-----\nFrom: x', 'From: Tom\nSent: Friday\nTo: me', '________________________________\nFrom: Tom']) {
    assert.equal(I.ownWords(`Please close it.\n\n${q}`), 'Please close it.', q);
  }
  assert.equal(I.ownWords('On Broadway the show is missing.'), 'On Broadway the show is missing.');
});

test('a Gmail failure reads nothing and never stops the form run', async () => {
  const r = await I.fetchEmailedFeedback({ env, fetchImpl: async (u) => (u === G.TOKEN_URL ? json({ access_token: 't' }) : { ok: false, status: 503 }) });
  assert.deepEqual(r.submissions, []);
  assert.match(r.log.join(' '), /::warning::/);
});

test('the reply to an emailed report goes in that mail\'s own thread', async () => {
  const headers = [{ name: 'Message-ID', value: '<m1@x>' }, { name: 'Subject', value: 'Re: Quick question' }, { name: 'From', value: 'ann@example.com' }];
  const at = '2027-01-02T10:00:00.000Z';
  const find = (when) => G.findSubmissionMessage({ token: 't', readerEmail: 'ann@example.com', submittedAtIso: when, fetchImpl: async (u) => json(u.startsWith(`${G.MESSAGES_URL}?`) ? { messages: [{ id: 'm' }] } : { id: 'm', threadId: 'T9', internalDate: String(T), payload: { headers } }) });
  assert.equal((await find(at)).threadId, 'T9');
  assert.equal(await find('2027-01-02T13:00:00.000Z'), null); // another mail of theirs is not the report
});

test('a reader\'s mail on the second page of a busy inbox is read, and one broken mail does not lose the rest', async () => {
  const box = mailbox({ all: [mail('b'), mail('c')], inbox: [] });
  const fetchImpl = async (u, o) => {
    if (u.startsWith(`${G.MESSAGES_URL}?`)) return json(u.includes('pageToken=p2') ? { messages: [{ id: 'c' }] } : { messages: [{ id: 'gone' }, { id: 'b' }], nextPageToken: 'p2' });
    if (u.includes('/gone')) return { ok: false, status: 404 };
    return box.fetchImpl(u, o);
  };
  const { submissions, log } = await I.fetchEmailedFeedback({ env, fetchImpl });
  assert.equal(submissions.length, 2);
  assert.match(log.join(' '), /1 could not be read/);
});
