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

// Premise check: BRO-6844 (Dec 13) was filed by a PostHog scan claiming the homepage had one tracked
// promo spot; the code already had two more (seasonal, lazy-loaded), so the ask never applied.
const DESC_6844 = [
  'PARKED: Weekly PostHog friction scan finding', '', '## Problem', '',
  'The only tracked promo on the homepage is the above-fold fantasy draft spot (46 clicks).', '',
  '## Evidence', '', 'Only 1 promo placement tracked (homepage_above_fold_fantasy_draft: 46 clicks)', '',
  'Filed by: workflow:PostHog-Monday-Analysis (kind: above fold promo)',
].join('\n');

test('premise check: a scan-filed card yields its scan, its claim and the code ids it names', () => {
  assert.equal(S.scanSource(DESC_6844), 'PostHog-Monday-Analysis');
  assert.equal(S.scanSource('Owner asked for this.\nFiled by hand'), null);
  assert.match(S.premiseText(DESC_6844), /only tracked promo.*Only 1 promo placement/);
  assert.deepEqual(S.codeTerms(S.premiseText(DESC_6844)), ['homepage_above_fold_fantasy_draft']);
  assert.deepEqual(S.codeTerms('fhash_dbdb1e76_x created_at a_b'), [], 'tags and short ids are not code claims');
});

test('premise check: the term\'s siblings come from the key it is assigned to, across files', () => {
  const fam = S.familyOf('            trackingId="homepage_above_fold_fantasy_draft"', 'homepage_above_fold_fantasy_draft');
  assert.deepEqual(fam, { key: 'trackingId', prefix: 'homepage_' });
  assert.equal(S.familyOf('// homepage_above_fold_fantasy_draft', 'homepage_above_fold_fantasy_draft'), null);
  const vals = S.familyValues([
    'src/app/page.tsx:180:  trackingId="homepage_above_fold_fantasy_draft"',
    'src/components/HomePageClient.tsx:1041:  trackingId="homepage_off_broadway_below_tony_predictions"',
    'src/components/HomePageClient.tsx:1057:  trackingId={"homepage_tony_winning_below_btc"}',
    'src/components/Other.tsx:3:  trackingId="show_page_promo"',
  ], fam);
  assert.deepEqual(vals.map((v) => v.value), ['homepage_above_fold_fantasy_draft', 'homepage_off_broadway_below_tony_predictions', 'homepage_tony_winning_below_btc']);
});

test('premise check: codeFacts finds the lower spots in another file of a real git checkout', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const { execSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9290-'));
  fs.mkdirSync(path.join(root, 'src/app'), { recursive: true }); fs.mkdirSync(path.join(root, 'src/components'));
  fs.writeFileSync(path.join(root, 'src/app/page.tsx'), '<Promo trackingId="homepage_above_fold_fantasy_draft" />\n');
  fs.writeFileSync(path.join(root, 'src/components/Home.tsx'), '<Promo trackingId="homepage_tony_winning_below_btc" />\n');
  execSync('git init -q && git add -A', { cwd: root });
  const { codeFacts } = require('../check-asks-settled.js');
  const [f] = codeFacts(['homepage_above_fold_fantasy_draft'], root);
  assert.deepEqual(f.files, ['src/app/page.tsx']);
  const [item] = S.codeItems([f]);
  assert.match(item.text, /homepage_tony_winning_below_btc \(src\/components\/Home\.tsx\)/);
  assert.deepEqual(S.codeItems(codeFacts(['homepage_removed_spot_xyz'], root)), [], 'absence is no evidence');
  // A test fixture naming an id is not the site: it neither proves the id exists nor adds siblings.
  fs.writeFileSync(path.join(root, 'src/components/Home.test.tsx'), '<Promo trackingId="homepage_fixture_only_spot" />\n');
  execSync('git add -A', { cwd: root });
  assert.deepEqual(S.codeItems(codeFacts(['homepage_fixture_only_spot'], root)), []);
  assert.doesNotMatch(S.codeItems(codeFacts(['homepage_above_fold_fantasy_draft'], root))[0].text, /fixture/);
  // Paths are checked as files, not as text inside files.
  assert.match(S.codeItems(codeFacts(['src/components/Home.tsx'], root))[0].text, /the file src\/components\/Home\.tsx exists/);
  assert.deepEqual(S.codeItems(codeFacts(['src/components/Gone.tsx'], root)), []);
  fs.mkdirSync(path.join(root, 'src/app/shows/[slug]'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/app/shows/[slug]/page.tsx'), 'export default 1\n');
  execSync('git add -A', { cwd: root });
  assert.match(S.codeItems(codeFacts(['src/app/shows/[slug]/page.tsx'], root))[0].text, /exists/, 'brackets are literal, not a glob');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('premise check: a failed search (no git checkout) gives no evidence, never "not there"', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9290-nogit-'));
  const { codeFacts } = require('../check-asks-settled.js');
  const [f] = codeFacts(['homepage_above_fold_fantasy_draft'], bare);
  assert.equal(f.files, null);
  assert.deepEqual(S.codeItems([f]), []);
  const unknownSiblings = S.codeItems([{ term: 'home_a_b', files: ['src/x.tsx'], family: { key: 'trackingId', prefix: 'home_' }, siblings: null }]);
  assert.doesNotMatch(unknownSiblings[0].text, /No other/, 'a failed sibling search is not "no other value"');
  fs.rmSync(bare, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('premise check: terms come from the raw claim (sanitize would rewrite paths) and a re-ask after a clear skips the code', () => {
  assert.deepEqual(S.codeTerms(S.premiseRaw('## Problem\nscripts/lib/owner-decision-notify.js is wrong\n')), ['scripts/lib/owner-decision-notify.js']);
  assert.equal(S.clearedByThisCheckBefore({ comments: { nodes: [{ body: `OWNER-CLEARED: x\n${S.SETTLED_MARKER}` }] } }), true);
  assert.equal(S.clearedByThisCheckBefore({ comments: { nodes: [{ body: 'OWNER-CLEARED: by hand' }] } }), false);
  assert.match(S.familyOf('$k="home_spot_x"', 'home_spot_x').key, /^\w+$/, 'keys are plain identifiers (safe in a regex)');
});

test('premise check: the vote is told about the scan only for scan-filed asks, and code items do not churn the fingerprint', () => {
  const d = { identifier: 'BRO-6844', title: 'Above-fold promo is the only tracked placement', question: 'Add a second promo spot lower on the homepage?', description: DESC_6844 };
  const items = [{ kind: 'code', ref: 'homepage_above_fold_fantasy_draft', at: 1, text: 'Code today: x' }];
  const p = S.buildJudgePrompt(d, items, Date.parse('2026-12-07T00:00:00Z'));
  assert.match(p, /automated scan \(PostHog-Monday-Analysis\)/);
  assert.match(p, /claim behind the question is false/);
  assert.doesNotMatch(S.buildJudgePrompt({ ...d, description: 'Owner taste call.' }, items, 0), /automated scan/);
  assert.equal(S.evidenceFingerprint(d, items), S.evidenceFingerprint(d, [{ ...items[0], at: 999 }]), 'the check time is not new evidence');
  assert.notEqual(S.evidenceFingerprint(d, items), S.evidenceFingerprint(d, [{ ...items[0], text: 'Code today: y' }]), 'changed code is');
  assert.notEqual(S.evidenceFingerprint(d, items), S.evidenceFingerprint({ ...d, description: DESC_6844.replace('46 clicks', '90 clicks') }, items), 'an edited claim is');
  const body = S.settledComment({ items, votes: [{ model: 'a', verdict: 'SETTLED' }, { model: 'b', verdict: 'SETTLED' }], fp: 'f' });
  assert.match(body, /^OWNER-CLEARED: already done, or the scan behind it no longer matches the site/);
  assert.equal(openOwnerDecisions([{ identifier: 'BRO-6844', title: d.title, description: `DECISION NEEDED: ${d.question}`,
    comments: { nodes: [{ body, createdAt: '2026-12-13T00:00:00Z' }] } }], { secret: null }).length, 0);
});

test('premise check: scan cards without a Problem section still yield their claim', () => {
  const evidenceOnly = 'Tags: friction\n\n## Evidence\n\nOnly homepage_above_fold_fantasy_draft is tracked\n\nFiled by: workflow:PostHog-Monday-Analysis';
  assert.match(S.premiseText(evidenceOnly), /^Only homepage_above_fold_fantasy_draft is tracked$/);
  const noSections = 'The trackingId show_page_buy_button never fires.\nFiled by: workflow:Weekly-Scan (kind: x)';
  assert.equal(S.scanSource(noSections), 'Weekly-Scan');
  assert.deepEqual(S.codeTerms(S.premiseRaw(noSections)), ['show_page_buy_button']);
});

test('priorOnCard: a re-ask after this card already shipped the work sees that work (BRO-9116)', () => {
  const ask = Date.parse('2026-12-15T03:29:36Z');
  const issue = { comments: { nodes: [
    { createdAt: '2026-12-10T05:08:01Z', body: 'OWNER GO-AHEAD 2026-12-10 (chat, verbatim): "build all these improvements"' },
    { createdAt: '2026-12-12T02:19:24Z', body: '## Outcome: Round 2 shipped (TestFlight build 116)' },
    { createdAt: '2026-12-11T11:21:03Z', body: '**Session report (paused)**\nold ask' },
    { createdAt: '2026-12-14T13:03:23Z', body: 'Claimed by https://claude.ai/code/session_x' },
    { createdAt: '2026-12-15T03:29:36Z', body: '**Session report (paused)**\nDECISION NEEDED: native or web views?' },
    { createdAt: '2026-08-01T00:00:00Z', body: 'Outcome: far outside the lookback' },
  ] } };
  const prior = S.priorOnCard(issue, ask);
  assert.deepEqual(prior.map((p) => p.text.slice(0, 12)), ['## Outcome: ', 'OWNER GO-AHE']);
  const items = S.evidenceItems({ identifier: 'BRO-9116' }, issue, [], [], ask);
  assert.equal(items.length, 2);
  assert.match(items[0].text, /^Earlier on this card, before the ask:/);
  assert.match(S.buildJudgePrompt({ title: 't', question: 'q' }, items, ask), /SAME choice was already made/);
});

test('priorOnCard never reaches past a recorded answer or clear, and skips headed paused reports', () => {
  const ask = Date.parse('2026-12-15T03:00:00Z');
  const issue = { comments: { nodes: [
    { createdAt: '2026-12-01T00:00:00Z', body: '## Outcome: phase 1 shipped' },
    { createdAt: '2026-12-02T00:00:00Z', body: '**Owner decision** (answered 2026-12-02 via email): A' },
    { createdAt: '2026-12-03T00:00:00Z', body: '## Session report (paused)\nDECISION NEEDED: phase 2?' },
  ] } };
  assert.deepEqual(S.priorOnCard(issue, ask), []);
});

test('OUTCOME_RE takes a heading only before Outcome', () => {
  assert.equal(S.outcomesSince({ comments: { nodes: [{ createdAt: '2026-12-02T00:00:00Z', body: '## Done criteria\n- x' }] } }, 0).length, 0);
  assert.equal(S.outcomesSince({ comments: { nodes: [{ createdAt: '2026-12-02T00:00:00Z', body: '## Outcome: shipped' }] } }, 0).length, 1);
});

test('priorOnCard: earlier outcomes without the owner\'s own word on the card are not evidence (BRO-8913)', () => {
  const issue = { comments: { nodes: [{ createdAt: '2026-12-10T00:00:00Z', body: '### Outcome (landed) audit only, no triggers narrowed' }] } };
  assert.deepEqual(S.priorOnCard(issue, Date.parse('2026-12-14T00:00:00Z')), []);
});

test('priorOnCard keeps the owner\'s go-ahead even behind many later outcomes', () => {
  const issue = { comments: { nodes: [
    { createdAt: '2026-12-01T00:00:00Z', body: 'OWNER GO-AHEAD 2026-12-01: build it' },
    ...[2, 3, 4, 5].map((d) => ({ createdAt: `2026-12-0${d}T00:00:00Z`, body: `## Outcome: round ${d}` })),
  ] } };
  const prior = S.priorOnCard(issue, Date.parse('2026-12-10T00:00:00Z'));
  assert.equal(prior.length, 3);
  assert.ok(prior.some((p) => /GO-AHEAD/.test(p.text)));
});

// BRO-9646, Dec 28 2026: an open ask was cleared because another card "moved to Done" after it. That card's report was
// written an hour before the ask and was about something else (git memory use, not the leak Tom was asked to clear).
const ASK_9646 = { identifier: 'BRO-9646', title: 'Mac Studio is low on disk after the hourly cleanup',
  question: "Clear the Mac Studio's memory leak with one typed line, without restarting it?" };
const ASKED_9646 = Date.parse('2026-12-28T01:29:41Z');
const card10071 = (comments) => ({ identifier: 'BRO-10071', title: 'Find what makes Mac headless jobs use 15 to 20 GB of memory, and fix it',
  description: '3 of the last 4 Mac headless jobs (BRO-9646, BRO-10055) were killed.', state: { type: 'completed', name: 'Done' },
  completedAt: '2026-12-28T14:50:00Z', comments: { nodes: comments } });
const find9646 = (card) => S.linearCandidates(ASK_9646, { identifier: 'BRO-9646' }, [card], { terms: [], sinceMs: ASKED_9646 });

test('a card reported finished before the ask is not evidence just because it closed after it', () => {
  assert.deepEqual(find9646(card10071([{ body: '**Session report (done)**\n\nThe memory is git pack-objects.', createdAt: '2026-12-28T00:29:11Z' }])), []);
});

test('the vote reads what a finished card did, not that it closed', () => {
  const c = find9646(card10071([{ body: '**Session report (done)**\n\nThe memory is git pack-objects.', createdAt: '2026-12-28T03:00:00Z' }]));
  const [item] = S.evidenceItems(ASK_9646, { comments: { nodes: [] } }, c, [], ASKED_9646);
  assert.match(item.text, /git pack-objects/);
  assert.doesNotMatch(item.text, /Card moved to/);
});

test('a closed card with no report says so, and the prompt refuses it as proof', () => {
  const [item] = S.evidenceItems(ASK_9646, { comments: { nodes: [] } }, find9646(card10071([])), [], ASKED_9646);
  assert.match(item.text, /no report of finished work/);
  const context = S.plainWords('DECISION NEEDED: Clear the leak?\nIn plain words: fseventsd has grown to 51 GB.');
  const prompt = S.buildJudgePrompt({ ...ASK_9646, context }, [item], ASKED_9646);
  assert.match(prompt, /In plain words: fseventsd has grown/);
  assert.match(prompt, /If you only see that a card closed, answer OPEN/);
});

test('a paused card that closed after the ask keeps its close, labelled as unreported', () => {
  const [c] = find9646(card10071([{ body: '**Session report (paused)**\n\nWaiting.', createdAt: '2026-12-28T00:29:11Z' }]));
  assert.match(c.outcomes[0].text, /no report of finished work/);
  const [after] = find9646(card10071([{ body: '**Session report (paused)**\n\nWaiting.', createdAt: '2026-12-28T03:00:00Z' }]));
  assert.ok(after.outcomes.some((o) => /no report of finished work/.test(o.text)));
});

test('cards that move up once others are dropped are read too; an unreadable card is left out', async () => {
  const store = Object.fromEntries([1, 2, 3].map((n) => [`BRO-${n}`, { ...card10071(undefined), identifier: `BRO-${n}`, comments: undefined }]));
  const old = [{ body: 'Outcome: done.', createdAt: '2026-12-28T00:29:11Z' }];
  const rank = () => S.linearCandidates(ASK_9646, { identifier: 'BRO-9646' }, Object.values(store), { terms: [], sinceMs: ASKED_9646, max: 1 });
  const isRead = (id) => !!store[id].comments;
  const seen = [];
  const read = async (ids) => { for (const id of ids) { seen.push(id); store[id].comments = { nodes: old }; } };
  assert.deepEqual(await S.readCandidates({ rank, isRead, read }), []);
  assert.equal(seen.length, 3);
  for (const c of Object.values(store)) c.comments = undefined;
  assert.deepEqual(await S.readCandidates({ rank, isRead, read: async () => { throw new Error('down'); } }), []);
});

test('plain words: the line under this question, never a neighbour block or the next line', () => {
  const w = S.plainWords;
  assert.equal(w('DECISION NEEDED: Clear the leak?\n**In plain words:** a leak'), 'a leak');
  assert.equal(w('DECISION NEEDED: Clear the leak?\n**In plain words**: a leak'), 'a leak');
  assert.equal(w('DECISION NEEDED: Clear the leak?\nIn plain words:\nOption A - x'), '');
  assert.equal(w('DECISION NEEDED: answered Dec 1\nIn plain words: old\n\nDECISION NEEDED: Clear the leak?\nIn plain words: new'), 'new');
  assert.equal(w('DECISION NEEDED: Clear the leak?\n\nDECISION NEEDED: Next?\nIn plain words: next'), '');
  assert.equal(w(`DECISION NEEDED: ${'long '.repeat(60)}?\nIn plain words: long one`), 'long one');
});

test('a finished report leads even when a paused one is newer', () => {
  const [c] = find9646(card10071([{ body: '**Session report (done)**\n\nLeak cleared.', createdAt: '2026-12-28T03:00:00Z' },
    { body: '**Session report (paused)**\n\nWaiting.', createdAt: '2026-12-28T04:00:00Z' }]));
  assert.match(c.outcomes[0].text, /Leak cleared/);
});
