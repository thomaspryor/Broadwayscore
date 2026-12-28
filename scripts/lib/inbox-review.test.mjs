// BRO-9308: the daily inbox reviewer catches the problems the owner kept finding himself.
// Fixtures are shortened copies of real emails from Dec 12-14 2026 (no addresses).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('./inbox-review.js');
// The runner decodes with the newsletter reader's normalizeGmailMessage (bodyOf = .text).
const { normalizeGmailMessage } = require('../read-theater-newsletters.js');
const bodyOf = (m) => normalizeGmailMessage(m).text;

const now = Date.parse('2026-12-14T15:00:00Z');
const digest = {
  kind: 'automated',
  at: now - 3 * 3600e3,
  subject: 'Morning digest — 2 decisions for you, 3 openings this week',
  body: [
    'Stuck 9 cards (the attached report lists them).',
    'West End socials (BRO-6399) waiting 1 days.',
    '215 older review texts are waiting for your yes or no.',
    'Read more https://linear.app/x/issue/BRO-6915/critic-outreach',
  ].join('\n'),
};

const rules = (fs) => fs.map((f) => f.rule).sort();

test('the Dec 14 digest trips every deterministic rule the owner complained about', () => {
  const f = R.deterministicChecks(digest);
  assert.deepEqual([...new Set(rules(f))], ['asks-owner-wrongly', 'dead-end', 'jargon', 'number-no-context'], 'em dashes are fine in emails to the owner');
  assert.ok(f.find((x) => x.rule === 'jargon').quote.includes('BRO-6399'));
});

test('a card id inside a link is not visible jargon', () => {
  const f = R.deterministicChecks({ kind: 'automated', subject: 'Weekly traffic', body: 'Details https://linear.app/x/issue/BRO-6915/a' });
  assert.equal(f.length, 0);
});

test('a clean email gets no findings', () => {
  assert.deepEqual(R.deterministicChecks({ kind: 'automated', subject: 'Your traffic, week of Dec 7', body: '8,400 visits, up 12% on the week before. Most came from Google.' }), []);
});

test('reader drafts: full-name greeting, "we", trademark, unsigned, not threaded', () => {
  const bad = { kind: 'reader-draft', subject: 'Re: Feedback', threaded: false, body: 'Hi Mark Smith,\n\nThanks — We fixed the Broadway Scorecard™ page.\n\nBest,\nThe team' };
  const why = R.deterministicChecks(bad).map((f) => f.why);
  assert.ok(why.includes('greets the reader by full name'));
  assert.ok(why.includes('"we" instead of "I"'));
  assert.ok(why.includes('trademark sign'));
  assert.ok(why.some((w) => /em dash/.test(w)));
  assert.ok(why.includes('not signed "Tom"'));
  assert.ok(why.some((w) => /Formspree thread/.test(w)));
  const good = { kind: 'reader-draft', subject: 'Re: Feedback', threaded: true, body: 'Hi Mark,\n\nThanks so much for writing in. I fixed the page, it is live now.\n\nAnything else you spot, tell me.\n\nTom\n\nOn Dec 10, Mark wrote:\n> we love the site' };
  assert.deepEqual(R.deterministicChecks(good), []);
  // The reader's own em dash or "truly" in the quoted message is theirs, not the owner's.
  const quoted = { ...good, body: good.body + ' \u2014 truly the best, see BRO-1234' };
  assert.deepEqual(R.deterministicChecks(quoted), []);
});

test('"Draft reply:" notice emails are flagged as the wrong kind of draft', () => {
  const f = R.deterministicChecks({ kind: 'automated', subject: 'Draft reply: reader', body: 'Here is a reply you could send.' });
  assert.equal(f[0].rule, 'reader-voice');
});

test('score claims are checked against live scores; ambiguous titles and old emails are left alone', () => {
  const shows = [{ t: 'HOLE!', cs: 79.6 }, { t: 'Cats', cs: 60 }, { t: 'Cats', cs: 70 }];
  const email = { at: now - 3600e3, subject: 'Reddit post ready: HOLE! scores 83/100', body: 'Cats (65/100)' };
  const f = R.checkScoreClaims(email, shows, { nowMs: now });
  assert.equal(f.length, 1);
  assert.match(f[0].why, /80/);
  assert.equal(R.checkScoreClaims({ ...email, at: now - 72 * 3600e3 }, shows, { nowMs: now }).length, 0);
  assert.equal(R.checkScoreClaims({ ...email, subject: 'HOLE! scores 80/100' }, shows, { nowMs: now }).length, 0);
});

test('a decision email about a finished card, and a wrong decision count, are stale', () => {
  const email = { at: Date.now() - 3600e3, subject: 'Decision needed: Make revivals easy to tell apart in search', body: 'Card BRO-9287' };
  const done = new Date(Date.now() - 5 * 3600e3).toISOString();
  const f = R.checkDecisionFacts(email, { cardStates: { 'BRO-9287': { type: 'completed', completedAt: done } } });
  assert.equal(f[0].rule, 'stale-or-wrong');
  // Answered after the email arrived: the email was right when sent.
  const later = new Date(Date.now() - 600e3).toISOString();
  assert.equal(R.checkDecisionFacts(email, { cardStates: { 'BRO-9287': { type: 'completed', completedAt: later } } }).length, 0);
  assert.equal(R.checkDecisionFacts(email, { cardStates: { 'BRO-9287': 'completed' } }).length, 0); // no close time: never guess
  // A count only counts while it is fresh (the owner may have answered since).
  assert.equal(R.checkDecisionFacts({ at: Date.now() - 10 * 3600e3, subject: '9 decisions are waiting on you', body: '' }, { openDecisions: 2 }).length, 0);
  const count = R.checkDecisionFacts({ at: Date.now() - 3600e3, subject: '9 decisions are waiting on you', body: '' }, { openDecisions: 2 });
  assert.match(count[0].why, /2/);
  assert.equal(R.checkDecisionFacts({ at: Date.now(), subject: '2 decisions are waiting on you', body: '' }, { openDecisions: 2 }).length, 0);
});

test('generators: digest, decision, traffic, reader drafts and unknown each map to a fix target', () => {
  assert.equal(R.generatorFor({ subject: 'Decision needed: X' }).key, 'owner-decision-email');
  assert.equal(R.generatorFor({ subject: 'Your traffic, week of Dec 7' }).key, 'traffic-report');
  assert.equal(R.generatorFor({ kind: 'reader-draft', subject: 'Re: hi' }).key, 'reader-reply-draft');
  assert.equal(R.generatorFor({ subject: 'Something new entirely' }).key, 'unknown');
  assert.ok(R.generatorFor(digest).script, 'the digest maps to a script');
});

test('panel: a rule stands only when two models raise it', () => {
  const ans = (rs) => JSON.stringify({ findings: rs.map((rule) => ({ rule, quote: 'q', why: 'w' })) });
  const votes = [
    { model: 'claude', findings: R.parsePanelAnswer(`Sure:\n${ans(['false-precision', 'prose-wall'])}`) },
    { model: 'openai', findings: R.parsePanelAnswer(ans(['false-precision', 'made-up-rule'])) },
    { model: 'gemini', findings: R.parsePanelAnswer('not json') },
  ];
  assert.equal(votes[2].findings, null);
  assert.deepEqual(R.mergePanel(votes).map((f) => f.rule), ['false-precision']);
  assert.deepEqual(R.mergePanel([votes[0], { model: 'gemini', findings: null }]), [], 'one answering model never files');
});

test('prompt carries the rubric, other subjects for redundancy, and live facts', () => {
  const p = R.buildPanelPrompt(digest, { guidelines: 'First line says what is needed.', otherSubjects: ['2 decisions are waiting on you'], factsNote: '- Open owner decisions right now: 2' });
  for (const k of R.RULE_KEYS) assert.ok(p.includes(`- ${k}:`));
  assert.ok(p.includes('2 decisions are waiting on you'));
  assert.ok(p.includes('Open owner decisions right now: 2'));
});

test('root causes group by generator and rule; cards carry the key, redact addresses, name a regression', () => {
  const g = R.groupRootCauses([
    { email: digest, generator: R.generatorFor(digest), findings: R.deterministicChecks(digest) },
    { email: { ...digest, subject: 'Morning digest for reader@example.com' }, generator: R.generatorFor(digest), findings: [{ rule: 'jargon', quote: 'BRO-1', why: 'x' }] },
  ]);
  const jargon = g.find((x) => x.rule === 'jargon');
  assert.equal(jargon.examples.length, 2);
  const card = R.cardFor(jargon, { cameBack: 'BRO-9400' });
  assert.match(card.notes, /^inbox-review-key: inbox-review:/);
  assert.ok(!card.notes.includes('reader@example.com'));
  const readerCard = R.cardFor({ key: 'inbox-review:reader-reply-draft:reader-voice', generator: { key: 'reader-reply-draft', label: 'Reader reply drafts', script: 'x' }, rule: 'reader-voice', examples: [{ subject: 'Re: Mark Smith feedback', at: 0, quote: 'Hi Mark Smith,', why: 'greets the reader by full name' }] });
  assert.ok(!/Mark/.test(readerCard.notes), 'reader words never go on a card');
  const signup = R.cardFor({ key: 'k', generator: { key: 'money-signup', label: 'Money sign-up notice', script: 'x' }, rule: 'jargon', examples: [{ subject: 'New sign-up: Jane Doe', at: 0, quote: 'Jane Doe, Acme Corp', why: 'Jane' }] });
  assert.ok(!/Jane|Acme/.test(signup.notes), 'subscriber details never go on a card');
  assert.match(readerCard.notes, /made-up fixture/);
  assert.match(card.notes, /came back after BRO-9400/);
  assert.match(card.notes, /## Acceptance criteria/);
  assert.equal(card.conditionKey, jargon.key);
});

test('unanswered: skips replied, automated, too-new and newsletter threads', () => {
  const personal = { from: 'Mom <m@example.org>', subject: 'Dinner Sunday?', snippet: 'Are you free', lastAt: now - 30 * 3600e3, ownerReplied: false, automated: false };
  assert.equal(R.unansweredCandidates([personal], { nowMs: now }).length, 0, 'personal mail never goes to the models');
  const base = { from: 'Ana <ana@example.org>', subject: 'Press tickets', snippet: 'Would you like to review?', lastAt: now - 30 * 3600e3, ownerReplied: false, automated: false };
  const out = R.unansweredCandidates([
    base,
    { ...base, ownerReplied: true },
    { ...base, automated: true },
    { ...base, lastAt: now - 2 * 3600e3 },
    { ...base, snippet: 'Click to unsubscribe' },
  ], { nowMs: now });
  assert.equal(out.length, 1);
  assert.equal(R.parseYesNo('Yes.'), 'yes');
});

test('nothing that identifies a reader or sender reaches the model vendors', () => {
  const draft = { kind: 'reader-draft', subject: 'Re: Feedback from jane.doe@example.org', at: 0, body: 'Hi Jane Doe,\n\nI fixed it. Call me at +1 (212) 555-0199.\n\nTom\n\nOn Dec 10, Jane Doe <jane.doe@example.org> wrote:\n> My secret complaint about Acme' };
  const p = R.buildPanelPrompt(draft, { otherSubjects: ['Signup: jane.doe@example.org'] });
  for (const bad of ['jane.doe@example.org', 'Jane', '555-0199', 'secret complaint', 'Acme']) assert.ok(!p.includes(bad), `prompt leaks ${bad}`);
  assert.match(p, /I fixed it/);
  const notice = R.buildPanelPrompt({ kind: 'automated', subject: 'New sign-up', at: 0, body: 'Name: Jane Doe\nEmail: jane@x.com\nPlan: free' });
  assert.ok(!/Jane|jane@x/.test(notice));
  assert.match(notice, /Plan: free/);
  const q = R.buildNeedsReplyPrompt({ from: 'Jane Doe <jane@acme.com>', subject: 'Press tickets for Jane', snippet: 'Hi Tom, reach me at 212-555-0199 or jane@acme.com' });
  for (const bad of ['Jane Doe', 'jane@acme.com', '555-0199']) assert.ok(!q.includes(bad), `reply prompt leaks ${bad}`);
  assert.match(q, /someone at acme\.com/);
});

test('owner note comes every day, plain English with no ids', () => {
  const quiet = R.ownerNote({ checked: { emails: 14, drafts: 2 } });
  assert.equal(quiet.subject, 'Inbox check: all clear');
  assert.match(quiet.html, /I read 14 automated emails and 2 reply drafts/);
  assert.match(quiet.html, /Nothing needs you/);
  const g = { generator: { label: 'Morning digest' }, rule: 'dead-end' };
  const note = R.ownerNote({ checked: { emails: 14, drafts: 0 }, found: [R.foundLine(g)], fixed: [R.fixedLine('Owner emails: fix "jargon" in Morning digest')], waiting: [{ url: 'https://mail.google.com/x', from: 'Ana', subject: 'Press tickets', age: '2 days' }] });
  assert.equal(note.subject, 'Inbox check: 1 fix live, 1 new problem being fixed, 1 email waiting on your reply');
  assert.match(note.html, /Morning digest: points to an attachment/);
  assert.match(note.html, /Waiting on you: the replies below/);
  const drafty = R.ownerNote({ checked: { emails: 3, drafts: 1 }, drafts: [{ url: 'https://mail.google.com/x', to: 'ana' }] });
  assert.ok(!/Nothing needs you/.test(drafty.html), 'a waiting draft is something that needs him');
  const short = R.ownerNote({ checked: { emails: 3, drafts: 0 }, unjudged: 2 });
  assert.equal(short.subject, 'Inbox check: 2 emails not checked', 'never "all clear" when the panel could not judge');
  assert.match(short.html, /could not judge 2 emails/);
  assert.match(R.ownerNote({ checked: { emails: 3, drafts: 0 }, inboxChecked: false }).html, /unanswered mail today, so that part was skipped/);
  assert.ok(!/BRO-\d|—/.test(note.subject + note.html));
  assert.match(note.html, /no more internal jargon/);
});

test('message bodies: text/plain preferred, HTML stripped to readable text', () => {
  const enc = (s) => Buffer.from(s).toString('base64url');
  assert.equal(bodyOf({ internalDate: '0', payload: { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', body: { data: enc('<p>x</p>') } }, { mimeType: 'text/plain', body: { data: enc('plain') } }] } }), 'plain');
  const html = { mimeType: 'text/html', body: { data: enc('<p>One &amp; two</p>') }, payload: undefined };
  assert.match(bodyOf({ internalDate: '0', payload: html }), /One & two/);
});

test('filing: a real card description (key line first, text appended by linear-brain) matches its key only', () => {
  const g = { key: 'inbox-review:morning-digest:jargon', generator: { key: 'morning-digest', label: 'Morning digest', script: 'x' }, rule: 'jargon', examples: [] };
  const desc = `${R.cardFor(g).notes}\n\nFiled with --no-verify: the daily inbox reviewer re-reads every email`;
  const issues = [{ identifier: 'BRO-1', description: desc, state: { type: 'started' } }];
  assert.equal(R.cardsForKey(issues, g.key).length, 1);
  assert.equal(R.cardsForKey(issues, 'inbox-review:morning-digest:jargon-x').length, 0);
  assert.equal(R.cardsForKey(issues, 'inbox-review:morning-digest:jar').length, 0);
  assert.deepEqual(R.filingDecision(issues, g.key), { file: false, why: 'open' });
  const t = Date.parse('2026-12-14T12:00:00Z');
  const done = (days) => [{ identifier: 'BRO-1', description: desc, state: { type: 'completed' }, completedAt: new Date(t - days * 86400e3).toISOString() }];
  assert.equal(R.filingDecision(done(1), g.key, { nowMs: t }).why, 'cooling');
  const canceled = [{ identifier: 'BRO-2', description: desc, state: { type: 'canceled' }, canceledAt: new Date(t - 86400e3).toISOString() }];
  assert.equal(R.filingDecision(canceled, g.key, { nowMs: t }).why, 'cooling', 'a canceled card cools too');
  const three = [5, 10, 20].map((d, k) => ({ identifier: `BRO-${k}`, description: desc, state: { type: 'completed' }, completedAt: new Date(t - d * 86400e3).toISOString() }));
  assert.equal(R.filingDecision(three, g.key, { nowMs: t }).why, 'gave-up');
  assert.deepEqual(R.filingDecision(done(5), g.key, { nowMs: t }), { file: true, cameBack: 'BRO-1' });
  assert.deepEqual(R.filingDecision([], g.key, { nowMs: t }), { file: true, cameBack: null });
});

test('the reviewer never judges its own note', () => {
  assert.ok(R.OWN_NOTE.test(R.ownerNote({ waiting: [{ url: 'u', from: 'a', subject: 's', age: '1 day' }] }).subject));
});

test('an HTML-only reply draft keeps its lines: signed "Tom" is seen and the quoted reader is dropped', () => {
  // Shape of a real Gmail draft (dry run Dec 14: all 3 drafts were wrongly flagged "not signed Tom").
  const html = '<html><body><div dir="auto">Hi Victoria,<br/><br/>Thanks so much for writing in.<br/><br/>Tom</div></body></html><br><div class="gmail_extra"><div>On Tue, Feb 17, 2026 08:29 PM, Formspree &lt;noreply@formspree.io&gt; wrote:<br><blockquote>Name: Victoria Example<br>We love it</blockquote></div></div>';
  const body = R.htmlToLines(html);
  assert.match(body, /\nTom(?:\n|$)/);
  const f = R.deterministicChecks({ subject: 'Re: New submission', body, kind: 'reader-draft', threaded: true });
  assert.deepEqual(f.filter((x) => x.rule === 'reader-voice').map((x) => x.why), []);
  assert.ok(!/Victoria Example|We love it/.test(R.scrubForModels(body)));
});

test('the scrubber leaves dates, ids and the owner\'s name alone, and drops link query strings', () => {
  const s = R.scrubForModels('Hi Tom,\nWeek of 2026-12-14. Draft https://resend.com/broadcasts/02f181da-78f6-4b12-9a1b-23f8205074b7 and https://x.com/a?utm_campaign=weekly-2026-12-14&subscriber=1\nCall 212-555-0123 or +44 20 7946 0958.');
  assert.match(s, /^Hi Tom,/);
  assert.match(s, /2026-12-14/);
  assert.match(s, /02f181da-78f6-4b12-9a1b-23f8205074b7/);
  assert.ok(!/utm_campaign|subscriber=/.test(s));
  assert.equal((s.match(/<phone>/g) || []).length, 2);
  assert.match(R.scrubForModels('Hi Victoria,'), /Hi <name>/);
});

test('the panel is told what is expected, so previews, Reddit drafts and Resend steps are not flagged', () => {
  const p = R.buildPanelPrompt({ subject: '[PREVIEW] x', body: 'y', kind: 'automated', at: 0 });
  for (const w of ['privacy placeholders', '[PREVIEW', 'Reddit', 'Resend', '82 Critics']) assert.ok(p.includes(w), w);
});

test('review fixes: phone formats, line-anchored quote cut, header tags, entities, a reader named Tom', () => {
  for (const n of ['2125550123', '1-212-555-0123', '(212) 555-0123', '(212)555-0123', '212.555.0123', '+12125550123', '+44-20-7946-0958', '+44 (0) 20 7946 0958', '020 7946 0958', '07700 900123']) {
    assert.ok(!/\d{4}/.test(R.scrubForModels(`Call ${n} today`)), n);
  }
  assert.match(R.scrubForModels('Week of 2026-12-14 at 10,097 visits'), /2026-12-14.*10,097/);
  const nl = 'Critics are split. On Friday the Times wrote: it is great.\nScore 82 from 9 critics.';
  assert.match(R.ownWords(nl), /Score 82/);
  assert.equal(R.ownWords('Thanks!\nTom\n\nOn Tue, Feb 17, 2026 at 8:29 PM Formspree <\nnoreply@formspree.io> wrote:\nName: X').trim(), 'Thanks!\nTom');
  assert.match(R.htmlToLines('<header>Hi</header><p>Body</p><style>x</style><link rel="x">'), /^Hi\nBody$/);
  assert.equal(R.htmlToLines('It&rsquo;s &#x27;ok&#x27; &amp;lt;b&amp;gt;'), "It’s 'ok' &lt;b&gt;");
  assert.match(R.htmlToLines('<div>Hi</div><blockquote class="gmail_quote">Name: Reader</blockquote>'), /^Hi$/);
  assert.match(R.scrubForModels('Hi Tom Smith,'), /Hi <name>/);
});

// ── Dec 15 rework: act on what the reports say, not on how they are written ──

test('reports are the emails about the business; drafts, previews and the reviewer\'s own note are not', () => {
  const at = Date.parse('2026-12-15T10:00:00Z');
  assert.equal(R.isReport({ subject: 'Affiliate Report 2026-12-08 to 2026-12-14', body: 'x', at }), true);
  assert.equal(R.isReport({ subject: 'Morning digest — Mon, Dec 14 · site: 9 issues', body: 'x', at }), true);
  assert.equal(R.isReport({ subject: 'Re: New submission', body: 'x', at, kind: 'reader-draft' }), false);
  assert.equal(R.isReport({ subject: '[PREVIEW 3: slimmer] How NYC openings scored', body: 'x', at }), false);
  assert.equal(R.isReport({ subject: '[Test, welcome, path A] Welcome', body: 'x', at }), false);
  assert.equal(R.isReport({ subject: 'Inbox check: 2 problems being fixed', body: 'x', at }), false);
});

// BRO-10072. A heading can be copied to a public job log. A private task
// description and the dispatcher's identity marker have different consumers.
test('tracker headings use only a fixed action and a reference to the exact issue key', () => {
  const { findNearDuplicate } = require('./card-dedupe');
  const email = { subject: 'Broadway tracker updated: sample', at: 0 };
  const key = R.issueKey('alpha first discrepancy');
  const found = { email, key, title: 'Private heading', issue: 'Private fallback', quote: 'Private quote' };
  const first = R.issueCardFor(found);
  assert.equal(first.title, 'From the inbox: Check the private tracker report (ref 235f5c8d2d070e4321e0)');
  assert.equal(first.notes.split('\n')[0], 'inbox-review-key: ' + key);
  assert.match(first.notes, /Problem: Private fallback/);
  assert.match(first.notes, /VERIFY: node scripts\/lib\/inbox-review-resolution\.js --key=alpha-first-discrepancy$/);
  assert.doesNotMatch(first.notes, /Private quote|Private heading|tracker updated: sample/);
  const prior = { title: first.title, identifier: 'BRO-1', description: first.notes, state: { type: 'unstarted' } };
  const again = R.issueCardFor({ ...found, title: '', issue: 'Other private text' }, { cameBack: 'BRO-1' });
  assert.equal(again.title, first.title);
  assert.match(again.notes, /came back after BRO-1/);
  assert.equal(findNearDuplicate(again.title, [prior]).card, prior);
  assert.equal(R.filingDecision([prior], key).why, 'open');
  assert.equal(R.cardsForKey([prior], R.conditionKey('private-tracker', 'test')).length, 0);

  const other = R.issueCardFor({ ...found, key: R.issueKey('alpha second discrepancy') });
  assert.match(other.title, /^From the inbox: Check the private tracker report \(ref [a-f0-9]{20}\)$/);
  assert.notEqual(other.title, first.title);
  assert.equal(findNearDuplicate(other.title, [prior]), null, 'a constant heading silently folds unrelated problems');
});

test('tracker headings stay private even when there is no usable key or title', () => {
  for (const key of [undefined, null, '', 20, 'wrong', R.ISSUE_PREFIX, R.ISSUE_PREFIX + 'unnamed',
    R.ISSUE_PREFIX + 'contact\ninjected', R.ISSUE_PREFIX + 'Not-a-topic', R.ISSUE_PREFIX + 'x'.repeat(161)]) {
    const card = R.issueCardFor({
      email: { subject: 'Broadway tracker updated' }, key, issue: 'Private fallback',
      get title() { throw new Error('private heading must not be read'); },
    });
    assert.equal(card.title, 'From the inbox: Check the private tracker report (reference unavailable)');
    assert.doesNotMatch(card.notes, /^VERIFY:/m);
    assert.match(card.notes, /Fix location: the private tracker/);
  }
});

test('only the tracker matcher unwraps repeated forwards, preserving ordinary and reader routing', () => {
  const subject = 'Broadway tracker updated';
  const found = { key: R.issueKey('alpha first discrepancy'), title: 'Free text', issue: 'Private finding', quote: 'Private quote' };
  const direct = R.issueCardFor({ ...found, email: { subject } });
  for (const prefix of ['  ', 'Fw: ', ' re: FWD: fw: ', 'Ｆｗ：', 'Re\t:\n FWD：\u00a0', 'Fw: '.repeat(5000)]) {
    const email = { subject: prefix + subject };
    assert.equal(R.generatorFor(email).key, 'private-tracker');
    assert.deepEqual(R.issueCardFor({ ...found, email }), direct);
    assert.equal(R.generatorFor({ ...email, kind: 'reader-draft' }).key, 'reader-reply-draft');
  }
  for (const mail of [subject, 'Fw: Re: ' + subject]) {
    const email = { subject: mail + ': Daily Digest: synthetic' };
    assert.deepEqual(R.issueCardFor({ ...found, email }), direct, 'the tracker prefix wins over an embedded digest label');
  }
  assert.equal(R.generatorFor({ subject: 'Daily Digest: Broadway tracker updated' }).key, 'daily-digest');
  for (const other of ['Money Scorecard, December 2026', 'Affiliate Report', 'Fw: Something else', 'Broadway tracker updatedness']) {
    const card = R.issueCardFor({ ...found, email: { subject: other } });
    assert.equal(card.title, 'From the inbox: Free text');
    assert.doesNotMatch(card.notes, /Fix location: the private tracker/);
  }
});

test('tracker reports route problems to the private tracker without hiding discrepancies', () => {
  const email = { subject: 'Broadway tracker updated', body: 'The reported figures disagree.', at: 0 };
  assert.equal(R.isReport(email), true);
  assert.equal(R.generatorFor(email).location, 'the private tracker');
  const card = R.issueCardFor({ email, issue: 'Two figures disagree', quote: 'Private report detail', key: 'inbox-review:issue:figures-disagree' });
  assert.match(card.notes, /sent by the private tracker/);
  assert.doesNotMatch(card.notes, /Private report detail|Broadway tracker updated/);
  assert.match(R.buildIssuePrompt(email), /numbers that disagree/i);
});

test('the issue prompt asks for problems the report shows, never for wording', () => {
  const p = R.buildIssuePrompt({ subject: 'Affiliate Report', body: 'Commission -46.2%\nPARTIAL DATA: baseline unavailable', at: 0 });
  assert.match(p, /partial data/i);
  assert.match(p, /Do not count: how the email is written/);
  assert.match(p, /Commission -46\.2%/);
  const parsed = R.parseIssues('{"issues":[{"issue":"Commission fell 46% and the report says its baseline is missing","quote":"PARTIAL DATA","area":"money"},{"issue":""}]}');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].area, 'money');
  assert.equal(R.parseIssues('not json'), null);
});

test('a problem stands only on a 2-of-3 vote, and "already handled" needs two votes too', () => {
  const v = (real, handledBy = null, duplicateOf = null) => ({ real, handledBy, duplicateOf, title: 'Affiliate earnings fell 46%', topic: 'affiliate commission drop' });
  assert.equal(R.mergeVerify([v(true), v(false), v(false)]), null);
  assert.equal(R.mergeVerify([v(true), null, null]), null);
  const m = R.mergeVerify([v(true, 'BRO-9400'), v(true, 'BRO-9400'), v(false)]);
  assert.equal(m.handledBy, 'BRO-9400');
  assert.equal(R.mergeVerify([v(true, 'BRO-9400'), v(true), v(true)]).handledBy, null, 'one model\'s guess does not hide a new problem');
  assert.equal(R.mergeVerify([v(true, null, 1), v(true, null, 1), v(true)]).duplicateOf, 1);
  const p = R.parseVerify('{"real":"yes","handledBy":"BRO-12","duplicateOf":"2","title":"t","topic":"x y"}');
  assert.deepEqual([p.real, p.handledBy, p.duplicateOf], [true, 'BRO-12', 2]);
  assert.equal(R.parseVerify('{"real":"maybe"}'), null);
});

test('problem cards: stable key, counted apart from the old wording cards, no reader text on the card', () => {
  assert.equal(R.issueKey('Affiliate Commission Drop!'), 'inbox-review:issue:affiliate-commission-drop');
  assert.equal(R.issueKey(''), 'inbox-review:issue:unnamed');
  const card = R.issueCardFor({ issue: 'Commission fell 46%', quote: 'Commission -46.2%', title: 'Affiliate earnings fell 46%', key: R.issueKey('affiliate commission drop'), email: { subject: 'Affiliate Report', at: 0 } });
  assert.match(card.notes, /^inbox-review-key: inbox-review:issue:affiliate-commission-drop\n/);
  assert.match(card.title, /^From the inbox: Affiliate earnings fell 46%/);
  assert.ok(R.isIssueCard({ description: card.notes }));
  assert.ok(!R.isIssueCard({ description: 'inbox-review-key: inbox-review:money-signup:jargon\n' }), 'wording cards do not use up the problem-card slots');
  const reader = R.issueCardFor({ issue: 'x', quote: 'Name: Jane Reader', title: 't', key: 'inbox-review:issue:x', email: { subject: 'Reader feedback: Jane', at: 0 } });
  assert.ok(!/Jane/.test(reader.notes));
});

test('the daily note is plain: what needs Tom, which fixes started, nothing internal', () => {
  const quiet = R.reportNote({ checked: { reports: 40 } });
  assert.equal(quiet.subject, 'Inbox check: all clear, nothing needs you');
  assert.match(quiet.html, /Nothing needs you today/);
  const busy = R.reportNote({ checked: { reports: 40 }, problems: [
    { title: 'Affiliate earnings fell 46%', handledBy: 'BRO-1', status: 'handled' },
    { title: 'Review gathering stalled', plain: 'Reviews for a new show stopped coming in.', filed: 'BRO-2', status: 'filed' },
    { title: 'Held one', status: 'held' },
  ] });
  assert.equal(busy.subject, 'Inbox check: nothing needs you, 1 fix started');
  assert.match(busy.html, /Reviews for a new show stopped coming in/);
  assert.doesNotMatch(busy.html, /Affiliate earnings|already in hand|still open/);
  assert.match(busy.html, /the fix starts on the next run[\s\S]*Held one/);
  assert.ok(!/BRO-\d/.test(busy.subject + busy.html));
  const needs = R.reportNote({ checked: { reports: 1 }, drafts: [{ url: 'u', to: 'x' }] });
  assert.equal(needs.subject, 'Inbox check: 1 reply draft to read and send');
});

test('scrubber keeps report figures but still hides phone numbers', () => {
  const body = 'OUR EARNINGS\n$128.26\n24 conversions\nTicket clicks 556 (4.45% of views)\nvs prior 7d (2026-12-01 to 2026-12-07)';
  const out = R.scrubForModels(body);
  assert.ok(out.includes('$128.26\n24 conversions'), out);
  assert.ok(out.includes('556 (4.45% of views)'), out);
  assert.ok(out.includes('(2026-12-01 to 2026-12-07)'), out);
  for (const p of ['call 212-555-1234', '(212) 555 1234', '+44 20 7946 0958', 'ring 555-1234', 'Tel.212-555-1234',
    'Mobile,212-555-1234', 'tel212-555-1234', '212-555-1234x12', '212-555-1234 ext 5', '212/555/1234', '2125551234', '+33 1 23 45 67 89']) {
    const out2 = R.scrubForModels(p);
    assert.ok(out2.includes('<phone>') && !/\d{3}/.test(out2), `${p} -> ${out2}`);
  }
  // Report tables keep their figures.
  for (const t of ['Visits\t120\t45\t300\t22', 'Row 120 45 300 22 7', '$4,315.66 sales, 12,506 views']) {
    assert.equal(R.scrubForModels(t), t);
  }
});

test('card titles are scrubbed and topics round-trip to the same key', () => {
  const t = R.issueCardFor({ title: 'Reply to jane@x.com at 212-555-1234', issue: 'x', key: 'k', email: { subject: 's', at: 0 } }).title;
  assert.ok(!/jane|555/.test(t), t);
  const topics = R.knownTopics([{ description: `${R.KEY_PREFIX}-key: ${R.ISSUE_PREFIX}affiliate-commission-drop\nx` }, { description: 'other' }]);
  assert.deepEqual(topics, ['affiliate commission drop']);
  assert.equal(R.issueKey(topics[0]), `${R.ISSUE_PREFIX}affiliate-commission-drop`);
  assert.match(R.buildVerifyPrompt({ issue: 'x' }, { knownTopics: topics }), /"affiliate commission drop"/);
  // BRO-9980: a revoked login was filed under "opening night automation failure" because it stopped that job.
  assert.match(R.buildVerifyPrompt({ issue: 'x' }, { knownTopics: topics }), /only when its words name that same broken thing/);
  assert.match(R.buildVerifyPrompt({ issue: 'x' }), /thing that actually broke[^\n]*not the job or area it stops/);
});

test('the note only says a fix started when a card was filed', () => {
  const r = R.reportNote({ checked: { reports: 3 }, problems: [{ title: 'C', status: 'failed' }, { title: 'D', status: 'unchecked' }] });
  assert.doesNotMatch(r.html, /fixes\. You don|already being handled/);
  assert.match(r.html, /the fix starts on the next run[\s\S]*C[\s\S]*D/);
  const gap = R.reportNote({ checked: { reports: 3 }, unjudged: 2 });
  assert.match(gap.subject, /couldn't check everything/);
  assert.match(gap.html, /that I could see/);
  assert.equal(R.parseVerify('{"real":"yes","title":"t","topic":"a b","plain":"Sales fell."}').plain, 'Sales fell.');
});

test('a long report is marked as shortened, never silently cut mid-sentence', () => {
  const body = 'Line of figures 12 34.\n'.repeat(600);
  const p = R.buildIssuePrompt({ subject: 'Big report', body, at: 0 });
  assert.match(p, /Shortened here for length by the reviewer/);
  assert.doesNotMatch(R.buildIssuePrompt({ subject: 'Small', body: 'ok', at: 0 }), /Shortened here/);
});

test('things Tom does himself are never problems (Dec 16 live run false alarms)', () => {
  const p = R.buildIssuePrompt({ subject: 'Reader feedback fixed', body: 'A reply is waiting in your Gmail Drafts.', at: 0 });
  assert.match(p, /reply drafts to readers waiting in Gmail Drafts/);
  assert.match(p, /does not mention/);
  assert.match(R.buildVerifyPrompt({ issue: 'x' }), /reader reply draft waiting for Tom to send/);
});

test('inbox cards have a runnable resolution check only for named valid keys', () => {
  const { evaluateVerifiability } = require('./verify-gate.js');
  const found = { issue: 'A problem', title: 'A problem', key: R.issueKey('a problem'), email: { at: now, subject: 'Report' } };
  assert.equal(evaluateVerifiability(R.issueCardFor(found).notes, []).cmd, 'node scripts/lib/inbox-review-resolution.js --key=a-problem');
  assert.ok(!evaluateVerifiability(R.issueCardFor({ ...found, key: R.issueKey('') }).notes, []).cmd);
});
test('only unstarted and started cards hold an inbox slot', () => {
  for (const state of ['unstarted', 'started']) assert.equal(R.holdsSlot({ state: { type: state } }), true);
  for (const state of ['backlog', 'completed', 'canceled', undefined]) assert.equal(R.holdsSlot({ state: { type: state } }), false);
  assert.equal(R.holdsSlot({}), false);
});

test('BRO-9642: a six-long-word key still gets an armed VERIFY line', async () => {
  const { evaluateVerifiability } = require('./verify-gate.js');
  const key = R.issueKey('extraordinarily overcomplicated recoupment reconciliation discrepancies everywhere');
  const card = R.issueCardFor({ issue: 'x', title: 't', key, email: { at: Date.UTC(2026, 11, 19), subject: 's' } });
  assert.equal(evaluateVerifiability(card.notes, []).cmd, `node scripts/lib/inbox-review-resolution.js --key=${key.slice(R.ISSUE_PREFIX.length)}`);
});

// BRO-9705: Hamilton shows 100.6% capacity (10,655 attendance / 10,592 seats offered, 8 perfs).
// Standing room makes that normal (53 of Hamilton's last 60 weeks are over 100%), so the reviewer
// must carry the rule into both stages that decide whether a report becomes a card.
test('BRO-9705: both reviewer stages know capacity above 100% is standing room, not an error', () => {
  const email = { at: now, subject: 'Weekly box office', body: 'Hamilton: 100.6% capacity (10,655 attendees, 10,592 seats offered)' };
  const issuePrompt = R.buildIssuePrompt(email);
  const verifyPrompt = R.buildVerifyPrompt({ issue: 'Hamilton at 100.6% capacity', quote: '100.6% capacity', email }, {});
  for (const p of [issuePrompt, verifyPrompt]) {
    assert.match(p, /attendance can exceed the number of seats offered because of standing room/);
    assert.match(p, /Capacity above 100% alone is not evidence of an error/);
  }
});

// BRO-9705 follow-up: the market and audience evidence rules reach both reviewer stages too.
test('market and audience evidence rules are in both reviewer prompts', () => {
  const email = { at: now, subject: 'Opening digest', body: 'Creation Story: no audience grade yet' };
  const prompts = [R.buildIssuePrompt(email), R.buildVerifyPrompt({ issue: 'x', quote: 'y', email }, {})];
  for (const p of prompts) {
    assert.match(p, /Never infer show metadata \(market, category, title or dates\) from URLs or slugs/);
    assert.match(p, /Critic review counts are independent of audience ratings/);
  }
});
