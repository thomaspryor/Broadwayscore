// BRO-9290: asks already done elsewhere leave the owner's list. Fixtures are the real Dec 13 cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const S = require('./ask-settled-elsewhere.js');
const { openOwnerDecisions } = require('./owner-decision-notify.js');
const { holdReason } = require('./owner-decision-quiet-period.js');

const ASK_8284 = { identifier: 'BRO-8284', title: 'Volunteer data-check sheet for Isabella Holland (weekly new/changed shows + correction status)',
  question: 'Share the example data-check sheet with Isabella Holland and send the drafted Gmail reply.' };
const SINCE = Date.parse('2026-11-30T06:59:08Z');
const card9222 = { identifier: 'BRO-9222', title: 'Weekly volunteer review sheet: generator script + Monday routine + first real sheet for Isabella',
  description: 'Volunteer (Isabella H) agreed to check show data from a weekly Google Sheet.', state: { type: 'backlog', name: 'Paused' },
  comments: { nodes: [{ body: '**Session report (paused)**\n\nLanded and live. Email to the volunteer sent 2026-12-12.', createdAt: '2026-12-12T20:15:27Z' }] } };
const unrelated = { identifier: 'BRO-7185', title: 'Social autopost red: Buffer plan dropped to 3 channels', state: { type: 'completed', name: 'Done' },
  completedAt: '2026-12-01T00:00:00Z', comments: { nodes: [] } };
const rollup = { identifier: 'BRO-8774', title: 'Board stays ~500 open: plan',
  description: 'Cards: BRO-8284 BRO-1 BRO-2 BRO-3 BRO-4 BRO-5 BRO-6 BRO-7', state: { type: 'started' },
  comments: { nodes: [{ body: 'Outcome: plan written.', createdAt: '2026-12-05T00:00:00Z' }] } };

function dfFrom(titles) { return S.documentFrequency(titles.map((title) => ({ title }))); }

test('rare words are the names and products, not board-common words', () => {
  // Board-common words appear on many titles (as on the live board); the names appear on none.
  const common = ['sheet', 'correction', 'status', 'example', 'share', 'reply', 'gmail', 'changed', 'data'];
  const df = dfFrom(Array.from({ length: 12 }, () => common.join(' ')).concat(['volunteer sheet', 'drafted note']));
  const t = S.rareTerms(ASK_8284, df);
  assert.ok(t.includes('isabella') && t.includes('holland'), t.join(','));
  assert.ok(!t.includes('sheet'), 'a word on 9 titles is not rare');
  assert.ok(!t.includes('weekly'), 'stop word');
});

test('BRO-9222 is found for BRO-8284 by its shared rare words; unrelated and roll-up cards are not', () => {
  const terms = ['drafted', 'holland', 'volunteer', 'isabella'];
  const c = S.linearCandidates(ASK_8284, { identifier: 'BRO-8284' }, [card9222, unrelated, rollup], { terms, sinceMs: SINCE });
  assert.deepEqual(c.map((x) => x.issue.identifier), ['BRO-9222']);
  assert.deepEqual(c[0].shared.sort(), ['isabella', 'volunteer']);
});

test('work finished BEFORE the ask is not evidence', () => {
  const c = S.linearCandidates(ASK_8284, { identifier: 'BRO-8284' }, [card9222], { terms: ['isabella', 'volunteer'], sinceMs: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(c.length, 0);
});

test('a Linear relation or a mention links any card, rare words or not', () => {
  const linked = { identifier: 'BRO-1', title: 'Something else', state: { type: 'completed', name: 'Done' }, completedAt: '2026-12-10T00:00:00Z',
    relations: { nodes: [{ relatedIssue: { identifier: 'BRO-8284' } }] } };
  const named = { identifier: 'BRO-2', title: 'Other', description: 'Does the BRO-8284 work.', state: { type: 'completed', name: 'Done' }, completedAt: '2026-12-10T00:00:00Z' };
  const c = S.linearCandidates(ASK_8284, { identifier: 'BRO-8284' }, [linked, named], { terms: [], sinceMs: SINCE });
  assert.deepEqual(c.map((x) => x.issue.identifier).sort(), ['BRO-1', 'BRO-2']);
});

test('askedAt is the first ask after the last recorded answer', () => {
  const issue = { createdAt: '2026-11-01T00:00:00Z', comments: { nodes: [
    { body: 'DECISION NEEDED: old one', createdAt: '2026-11-05T00:00:00Z' },
    { body: '**Owner decision** (answered by the owner ...)', createdAt: '2026-11-10T00:00:00Z' },
    { body: '**Session report (paused)**\nDECISION NEEDED: new one', createdAt: '2026-11-30T06:59:08Z' },
    { body: 'Emailed the owner this decision with answer buttons.', createdAt: '2026-11-30T09:51:26Z' },
  ] } };
  assert.equal(S.askedAt(issue), SINCE);
});

test('Gmail query: rare words, since the ask, never our own alert mail', () => {
  const q = S.gmailQuery(['adsense', 'holder', 'photo', 'sprint'], Date.parse('2026-11-02T23:04:58Z'));
  assert.match(q, /^\(adsense OR holder OR photo\) after:2026\/11\/01 /, 'a day early for the mailbox time zone');
  assert.match(q, /-from:broadwayscorecard\.com/);
  assert.equal(S.gmailQuery([], 0), null);
});

test('vote: two settled and no open settles; one open, unsure or a lone voter never does', () => {
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: 'SETTLED' }]).settled, true);
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: 'SETTLED' }, { verdict: 'OPEN' }]).settled, false);
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: 'UNSURE' }]).settled, false);
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: null }]).settled, false);
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: 'SETTLED' }, { verdict: 'UNSURE' }]).settled, false, 'a third unsure voter blocks');
  assert.equal(S.tally([{ verdict: 'SETTLED' }, { verdict: 'SETTLED' }, { verdict: null }]).settled, false, 'a failed voter blocks');
  assert.equal(S.parseVerdict('Settled\nEvidence 3.'), 'SETTLED');
  assert.equal(S.parseVerdict('**OPEN**'), 'OPEN');
  assert.equal(S.parseVerdict('maybe'), null);
  assert.equal(S.parseVerdict('Not settled'), null);
  assert.equal(S.parseVerdict('SETTLED or OPEN'), null);
});

const DESC = `Work.\n\nDECISION NEEDED: ${ASK_8284.question}\n`;
const askCard = (extra = []) => ({ identifier: 'BRO-8284', title: ASK_8284.title, description: DESC, createdAt: '2026-11-25T00:00:00Z',
  comments: { nodes: [{ id: 'a', body: 'Emailed the owner this decision with answer buttons.\n\nDecision email ref ODEcf09b64d75502257', createdAt: '2026-11-30T09:51:26Z' }, ...extra] } });

test('the settled comment takes the ask off every owner surface, even when evidence quotes owner-hold wording', () => {
  assert.equal(openOwnerDecisions([askCard()], { secret: null, env: {} }).length, 1, 'open before');
  const items = [{ kind: 'card', ref: 'BRO-9222', at: Date.parse('2026-12-12T20:15:27Z'), text: 'BRO-9222: DECISION NEEDED: needs the owner\'s answer <!-- x --> mail tom@example.com' }];
  const body = S.settledComment({ items: items.map((i) => ({ ...i, text: S.sanitize(i.text) })), votes: [{ model: 'claude', verdict: 'SETTLED', reason: 'Item 1.' }, { model: 'openai', verdict: 'SETTLED' }], fp: 'abc' });
  assert.match(body, /^OWNER-CLEARED: /);
  assert.ok(!/DECISION NEEDED|@example/.test(body));
  const after = askCard([{ id: 'b', body, createdAt: '2026-12-13T23:00:00Z' }]);
  assert.equal(openOwnerDecisions([after], { secret: null, env: {} }).length, 0, 'cleared after');
  // The undo the comment names really works: a newer DECISION NEEDED comment puts the ask back.
  const reasked = askCard([{ id: 'b', body, createdAt: '2026-12-13T23:00:00Z' }, { id: 'r', body: `DECISION NEEDED: ${ASK_8284.question}`, createdAt: '2026-12-14T09:00:00Z' }]);
  assert.equal(openOwnerDecisions([reasked], { secret: null, env: {} }).length, 1, 're-asked');
});

test('mail evidence carries subject and sender only, never the body snippet', () => {
  const items = S.evidenceItems(ASK_8284, { comments: { nodes: [] } }, [], [{ id: 'm1', at: SINCE + 1, subject: 'Re: sheet', snippet: 'SECRET BODY TEXT', from: 'Isabella Holland', sent: false }], SINCE);
  assert.equal(items.length, 1);
  assert.match(items[0].text, /Isabella Holland: subject "Re: sheet"/);
  assert.ok(!items[0].text.includes('SECRET'));
});

test('the still-open marker is not activity and not an answer (no quiet-period delay, ask stays)', () => {
  const body = S.checkedComment({ items: [{}], votes: [{ model: 'claude', verdict: 'OPEN' }], fp: 'abc123' });
  const issue = askCard([{ id: 'c', body, createdAt: new Date(Date.now() - 60000).toISOString() }]);
  const d = openOwnerDecisions([issue], { secret: null, env: {} });
  assert.equal(d.length, 1);
  assert.equal(holdReason(issue, d[0], { secret: null, env: {} }), null);
  assert.equal(S.alreadyChecked(issue, 'abc123'), true);
  assert.equal(S.alreadyChecked(issue, 'zzz'), false);
});

test('fingerprint changes when new evidence arrives, not otherwise', () => {
  const a = [{ kind: 'card', ref: 'BRO-1', at: 1 }];
  const fp1 = S.evidenceFingerprint(ASK_8284, a);
  assert.equal(S.evidenceFingerprint(ASK_8284, [...a]), fp1);
  assert.notEqual(S.evidenceFingerprint(ASK_8284, [...a, { kind: 'mail', ref: 'm', at: 2 }]), fp1);
});

test('mail search uses the ask\'s names alone when it has any', () => {
  const ask = { title: 'AdSense launch plan (sprint-plan-adsense.md)', question: 'Finish Google\'s photo-ID check in your AdSense account (only the account holder can do it).' };
  const terms = S.rareTerms(ask, new Map());
  assert.equal(terms[0], 'adsense');
  assert.match(S.gmailQuery(terms, 0, ask), /^\(adsense\) after:/);
  const isa = S.rareTerms(ASK_8284, new Map([['isabella', 2], ['holland', 1]]));
  assert.match(S.gmailQuery(isa, 0, ASK_8284), /^\(holland OR isabella\) after:/, 'gmail is a generic mail word');
});

test('mail search only reads (GET, never a write, though the grant could modify)', async () => {
  const { searchMail } = require('../check-asks-settled.js');
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (/messages\?/.test(url)) return { json: async () => ({ messages: [{ id: 'm1' }] }) };
    return { json: async () => ({ internalDate: '1797002841000', labelIds: ['INBOX'], payload: { headers: [{ name: 'Subject', value: 'Google AdSense: Identity verification successful' }, { name: 'From', value: 'Google Payments <x@y.z>' }] } }) };
  };
  const out = await searchMail('(adsense) after:2026/11/02', { token: 't', fetchImpl });
  assert.equal(out.length, 1);
  assert.equal(out[0].from, 'Google Payments');
  assert.ok(calls.length === 2 && calls.every((c) => c.method === 'GET' && c.body === undefined));
});

test('askedAt: a question asked again after a clear starts a new window', () => {
  const issue = { createdAt: '2026-11-01T00:00:00Z', comments: { nodes: [
    { body: 'DECISION NEEDED: x', createdAt: '2026-11-05T00:00:00Z' },
    { body: 'OWNER-CLEARED: already done elsewhere', createdAt: '2026-11-10T00:00:00Z' },
    { body: 'DECISION NEEDED: x again', createdAt: '2026-11-20T00:00:00Z' },
    { body: 'Emailed the owner this decision with answer buttons.', createdAt: '2026-11-25T00:00:00Z' },
  ] } };
  assert.equal(S.askedAt(issue), Date.parse('2026-11-20T00:00:00Z'));
});

test('a vote with a failed voter is incomplete (not remembered as open)', () => {
  assert.equal(S.completeVote([{ verdict: 'OPEN' }, { verdict: 'SETTLED' }]), true);
  assert.equal(S.completeVote([{ verdict: 'OPEN' }, { verdict: null }]), false);
  assert.equal(S.completeVote([{ verdict: 'OPEN' }]), false);
});
