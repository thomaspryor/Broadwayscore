// BRO-9530: the daily inbox check lives inside the morning digest, not in its own "BWSC Growth" email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const H = require('../../scripts/lib/inbox-check-handoff.js');
const { fromHeader, sendOwnerEmail } = require('../../scripts/lib/owner-email-send.js');
const { bodyOf } = require('../../scripts/inbox-review.js');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const RUN = new Date('2026-12-17T11:20:00Z'); // 6:20 AM ET
const MORNING = new Date('2026-12-17T12:50:00Z'); // the digest, same day

// Shaped like the Dec 17 run that emailed Tom "Several shows ... have no reviews" and "11 check-ins".
const run = () => H.buildHandoff({
  now: RUN,
  checked: { reports: 19 },
  problems: [
    { plain: 'Nut/Cracked, LifeView and I\'mPossible Holiday Wonders opened 5 to 7 days ago and still have no reviews.', quote: 'Nut/Cracked 5d ago 0 reviews (expected ~9)', status: 'filed', filed: 'BRO-9529' },
    { plain: '11 scheduled check-ins are overdue and nobody is working on them.', quote: '171 waiting for their check date (71 come due this week, 11 already past their date)', status: 'held' },
    { plain: 'Sign-up totals disagree.', status: 'handled', handledBy: 'BRO-9454' },
  ],
  fixed: ['Autofix report: closing-date fix listed twice BRO-9457'],
  waiting: [], drafts: [],
});

test('round trip through the Linear document keeps every field', () => {
  const data = run();
  assert.deepEqual(H.fromDocContent(H.toDocContent(data)), data);
  assert.equal(H.fromDocContent('no json here'), null);
  assert.equal(H.fromDocContent('```json\n{"v":99,"at":"x","problems":[]}\n```'), null);
  assert.ok(!/BRO-\d/.test(data.fixed[0]), 'card ids never reach Tom');
});

test('digest section: names, what is being done, links to the card', () => {
  const html = H.renderInboxCheckBlock(run(), { esc, now: MORNING });
  assert.match(html, /Nut\/Cracked, LifeView/);
  assert.match(html, /Filed today; waiting for a worker to pick it up\./);
  assert.match(html, /Queued: the fix starts when/);
  assert.match(html, /1 other problem in those reports already had a card open\./);
  assert.doesNotMatch(html, /Sign-up totals disagree/);
  assert.match(html, /issue\/BRO-9529/);
  assert.match(html, /Fixed since the check before/);
  // The vague line gets the report's own words; the specific one does not.
  assert.match(html, /overdue and nobody is working on them\. \(The report it came from does not name them\.\)/);
  assert.doesNotMatch(html, /no reviews\. \(The report/);
  assert.equal(html.split(H.START).length, 2);
  assert.doesNotMatch(html, /—/);
});

test('a run from yesterday says "on Wednesday", never "today"', () => {
  const html = H.renderInboxCheckBlock(run(), { esc, now: new Date('2026-12-18T12:50:00Z') });
  assert.match(html, /Filed on Thursday; waiting for a worker to pick it up\./);
  assert.doesNotMatch(html, /started today/);
});

test('findings older than 36h are not shown as current', () => {
  const html = H.renderInboxCheckBlock(run(), { esc, now: new Date('2026-12-19T12:50:00Z') });
  assert.match(html, /hasn't run since/);
  assert.doesNotMatch(html, /Nut\/Cracked/);
});

test('ranToday: one panel per ET day; an afternoon manual run never silences the next morning', () => {
  const d = run(); // 6:20 AM ET Dec 17
  assert.equal(H.ranToday(d, { now: new Date('2026-12-17T16:00:00Z') }), true);
  assert.equal(H.ranToday(d, { now: new Date('2026-12-18T09:45:00Z') }), false, 'next morning 4:45 AM ET runs');
  const afternoon = { ...d, at: '2026-12-17T19:00:00Z' }; // 2 PM ET manual run
  assert.equal(H.ranToday(afternoon, { now: new Date('2026-12-18T09:45:00Z') }), false);
  assert.equal(H.ranToday({ ...d, at: '2026-12-18T04:30:00Z' }, { now: new Date('2026-12-18T04:00:00Z') }), false, 'future time never counts');
  assert.equal(H.ranToday(null, { now: MORNING }), false);
});

test('a finding never hands Tom a job (Dec 18 Spring Awakening lines)', () => {
  assert.equal(H.dropOwnerAsks("The tracker still shows Spring Awakening as funded at $2.8M, but the producers' letter says $3M. Tom needs to decide which number is correct and update the tracker."),
    "The tracker still shows Spring Awakening as funded at $2.8M, but the producers' letter says $3M.");
  assert.equal(H.dropOwnerAsks('No return estimate is set for Spring Awakening. Tom needs to set that number himself.'), 'No return estimate is set for Spring Awakening.');
  assert.equal(H.dropOwnerAsks('Nut/Cracked has no reviews.'), 'Nut/Cracked has no reviews.');
  const d = H.buildHandoff({ now: RUN, checked: { reports: 1 }, problems: [{ plain: 'X is wrong. You should fix it.', status: 'filed' }], fixed: [], waiting: [], drafts: [] });
  assert.equal(d.problems[0].text, 'X is wrong.');
});

test('tooEarly: the paid run waits for 2 AM ET in winter and summer; etMidnight', () => {
  assert.equal(H.tooEarly(new Date('2026-12-18T06:59:00Z')), true, '1:59 AM EST');
  assert.equal(H.tooEarly(new Date('2026-12-18T07:00:00Z')), false, '2:00 AM EST');
  assert.equal(H.tooEarly(new Date('2026-07-18T05:59:00Z')), true, '1:59 AM EDT');
  assert.equal(H.tooEarly(new Date('2026-07-18T06:00:00Z')), false, '2:00 AM EDT');
  assert.equal(new Date(H.etMidnight(new Date('2026-12-18T13:30:00Z'))).toISOString(), '2026-12-18T05:00:00.000Z');
  assert.equal(new Date(H.etMidnight(new Date('2026-07-18T03:10:00Z'))).toISOString(), '2026-07-17T04:00:00.000Z');
  assert.equal(new Date(H.etMidnight(new Date('2027-03-14T19:00:00Z'))).toISOString(), '2027-03-14T05:00:00.000Z', 'spring-forward day');
  assert.equal(new Date(H.etMidnight(new Date('2026-11-01T19:00:00Z'))).toISOString(), '2026-11-01T04:00:00.000Z', 'fall-back day');
  assert.equal(H.tooEarly(new Date('2026-12-18T04:59:00Z')), false, '11:59 PM EST');
});

test('re-dispatch wakes it often enough to run before the digest, and the gate is wired', async () => {
  const fs = await import('node:fs');
  const wf = fs.readFileSync(new URL('../../.github/workflows/inbox-review.yml', import.meta.url), 'utf8');
  const band = Number((wf.match(/#\s*redispatch-after-hours:\s*([\d.]+)/) || [])[1]);
  assert.ok(band > 0 && band <= 3, `band ${band}h: a wake at 3:59 AM ET must be followed by one before ~7 AM`);
  const src = fs.readFileSync(new URL('../../scripts/inbox-review.js', import.meta.url), 'utf8');
  assert.match(src, /skip-if-ran-today[\s\S]{0,200}HANDOFF\.tooEarly\(\)/);
  assert.match(src, /findEarlierSend\(\{ subjectNeedle: 'Inbox check:'[^)]*sinceMs: HANDOFF\.etMidnight\(\)/, 'the email fallback counts as today\'s run');
});

test('a run the digest never showed is kept as "earlier", once, and rendered', () => {
  const prev = run(); // 6:20 AM Dec 17
  const next = H.buildHandoff({ now: new Date('2026-12-18T09:50:00Z'), checked: { reports: 3 }, problems: [], fixed: [], waiting: [], drafts: [] });
  assert.equal(H.carryUnshown(next, prev, Date.parse('2026-12-17T12:50:00Z')).earlier, undefined, 'digest went out after it');
  const kept = H.carryUnshown(next, { ...prev, earlier: prev }, Date.parse('2026-12-17T10:00:00Z'));
  assert.equal(kept.earlier.problems.length, 3);
  assert.equal(kept.earlier.earlier, undefined, 'one level only');
  assert.ok(H.validHandoff(kept));
  assert.ok(H.fromDocContent(H.toDocContent(kept)).earlier);
  const html = H.renderInboxCheckBlock(kept, { esc, now: new Date('2026-12-18T12:50:00Z') });
  assert.match(html, /From the check on/);
  assert.match(html, /Nut\/Cracked/);
  assert.equal(H.carryUnshown(next, { v: 1, at: 'x' }, null), next, 'a broken previous doc is dropped');
  const late = { ...next, at: '2026-12-20T09:50:00Z' };
  assert.equal(H.carryUnshown(late, prev, null).earlier, undefined, 'no digest seen and the old run is days old: dropped');
});

test('validHandoff rejects partial or wrong-version data', () => {
  const d = run();
  assert.ok(H.validHandoff(d));
  assert.equal(H.validHandoff({ ...d, v: 99 }), null);
  assert.equal(H.validHandoff({ ...d, problems: 'x' }), null);
  assert.equal(H.validHandoff({ ...d, problems: [{}] }), null);
  assert.equal(H.validHandoff({ ...d, earlier: { at: 'nope' } }), null);
});

test('Linear round trip: create on first run, update after, newest wins on duplicate titles', async () => {
  const docs = [];
  const calls = [];
  const graphql = async (q, vars) => {
    calls.push(q.trim().split(/[\s(]/)[0] + ':' + (q.match(/document\w+|documents/) || [''])[0]);
    if (/documents\(/.test(q)) return { documents: { nodes: docs.filter((x) => x.title === vars.title) } };
    if (/documentCreate/.test(q)) { docs.push({ id: 'd' + docs.length, title: vars.input.title, content: vars.input.content, updatedAt: '2026-12-17T11:00:00Z' }); return { documentCreate: { success: true } }; }
    if (/documentUpdate/.test(q)) { const x = docs.find((y) => y.id === vars.id); x.content = vars.input.content; x.updatedAt = '2026-12-18T11:00:00Z'; return { documentUpdate: { success: true } }; }
    throw new Error('unexpected query');
  };
  const getTeam = async () => ({ id: 't1' });
  assert.equal(await H.readHandoff({ graphql }), null);
  await H.writeHandoff(run(), { graphql, getTeam });
  assert.equal(docs.length, 1);
  assert.equal((await H.readHandoff({ graphql })).problems.length, 3);
  const second = { ...run(), at: '2026-12-18T11:20:00Z' };
  await H.writeHandoff(second, { graphql, getTeam });
  assert.equal(docs.length, 1, 'updated, not created again');
  assert.equal((await H.readHandoff({ graphql })).at, '2026-12-18T11:20:00Z');
  docs.push({ id: 'old', title: H.DOC_TITLE, content: H.toDocContent(run()), updatedAt: '2026-12-01T00:00:00Z' });
  assert.equal((await H.readHandoff({ graphql })).at, '2026-12-18T11:20:00Z', 'duplicate title: newest doc, no throw');
  await assert.rejects(H.writeHandoff(run(), { graphql: async () => ({ documentUpdate: { success: false }, documents: { nodes: [docs[0]] } }), getTeam }), /documentUpdate failed/);
});

test('isVague: counts without names are vague; named lines are not', () => {
  assert.equal(H.isVague('Several shows that opened nearly a week ago have no reviews at all.'), true);
  assert.equal(H.isVague('11 scheduled check-ins are overdue.'), true);
  assert.equal(H.isVague('Eleven items that were due for a scheduled review have passed their due date. They need to be picked up.'), true);
  assert.equal(H.buildHandoff({ problems: [{ plain: 'Shows lag \u2014 That Tap Dance Show has 2 of 9.' }] }).problems[0].text, 'Shows lag, That Tap Dance Show has 2 of 9.');
  assert.equal(H.isVague('Nut/Cracked and LifeView have no reviews after 6 days.'), false);
  assert.equal(H.isVague('Affiliate earnings fell by almost half last week.'), false);
});

test('the reviewer never re-reads its own section in the next digest (markers kept or lost)', () => {
  const section = H.renderInboxCheckBlock(run(), { esc, now: MORNING });
  const digest = `<p>Morning digest</p>\n${section}\n<p>Last night's openings</p>`;
  const enc = (s) => Buffer.from(s).toString('base64url');
  const msg = (html) => ({ internalDate: '0', payload: { mimeType: 'text/html', body: { data: enc(html) } } });
  const subj = (m, subject) => ({ ...m, payload: { ...m.payload, headers: [{ name: 'Subject', value: subject }] } });
  for (const html of [digest, digest.split(H.START).join('').split(H.END).join('')]) {
    const text = bodyOf(subj(msg(html), 'Morning digest: Thu Dec 17'));
    assert.match(text, /Morning digest/);
    assert.match(text, /Last night's openings/);
    assert.doesNotMatch(text, /Nut\/Cracked|Inbox check ran/);
  }
  // Another report with a bare "Inbox check" line keeps all of its text.
  const other = '<p>Inbox check</p><p>Real problem: the scraper failed on 4 shows.</p><p>Inbox check ran fine yesterday</p>';
  assert.match(bodyOf(subj(msg(other), 'Scraper health')), /scraper failed on 4 shows/);
  // In the digest, an "Inbox check" line with no footer within 60 lines is never cut.
  const empty = H.renderInboxCheckBlock(null, { esc, now: MORNING, readFailed: true }).split(H.START).join('').split(H.END).join('');
  assert.doesNotMatch(bodyOf(subj(msg(`<p>Morning digest</p>${empty}`), 'Morning digest')), /couldn't load|no record yet/);
  const open = '<p>Inbox check</p><p>Real problem here</p>';
  assert.match(bodyOf(subj(msg(open), 'Morning digest')), /Real problem here/);
});

test('findEarlierSend can ignore sends from before a time', async () => {
  const list = { data: [{ id: 'a', subject: 'Inbox check: all clear', to: ['t@x.com'], created_at: '2026-12-17 13:00:00.000+00', last_event: 'delivered' }] };
  const fetchFn = async () => ({ ok: true, json: async () => list });
  const { findEarlierSend } = require('../../scripts/lib/owner-email-send.js');
  assert.ok(await findEarlierSend({ subjectNeedle: 'Inbox check:', to: 't@x.com', apiKey: 'k', fetchFn }));
  assert.equal(await findEarlierSend({ subjectNeedle: 'Inbox check:', to: 't@x.com', sinceMs: Date.parse('2026-12-18T05:00:00Z'), apiKey: 'k', fetchFn }), null);
});

test('every owner email names its own sender; there is no shared "BWSC Growth" default', async () => {
  assert.equal(fromHeader('BWSC Inbox Check'), 'BWSC Inbox Check <updates@broadwayscorecard.com>');
  assert.throws(() => fromHeader(''), /fromName is required/);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.c', keyPrefix: 'k', weekKey: 'w', apiKey: 'x', post: async () => ({ id: '1' }) }), /fromName is required/);
  let sent;
  await sendOwnerEmail({ fromName: 'BWSC Scraper Costs', subject: 's', html: 'h', to: 'a@b.c', keyPrefix: 'k', weekKey: 'w', apiKey: 'x', post: async (_u, body) => { sent = body; return { id: '1' }; } });
  assert.equal(sent.from, 'BWSC Scraper Costs <updates@broadwayscorecard.com>');
});

// BRO-9530 (Dec 19 digest): the same recoupment mismatch was listed twice in different words, and
// Friday's carried findings still said "Tom needs to decide/set".
test('digest section collapses reworded duplicates and never shows an owner ask, even from older saved runs', () => {
  const a = 'The summary table at the top of the profitability report says 2 shows recouped this season, but the report itself lists 3 recoupments, Buena Vista Social Club, Other Desert Cities, and Paranormal Activity. One of those two numbers is wrong.';
  const b = 'The season summary table says 2 shows have recouped their costs in 2026-27, but the report lists three recoupments this season: Buena Vista Social Club, Other Desert Cities, and Paranormal Activity. One of the two numbers is wrong.';
  const crash = 'The iPhone app crashed 5 times in about 35 minutes just after midnight on Dec 19, each time while it was opening.';
  const funded = 'The tracker still shows Spring Awakening as funded at $2.8M, but the producers own letter says the show is fully funded at $3M. Tom needs to decide which number is correct and update the tracker.';
  const ret = 'The tracker has no return estimate set for Spring Awakening, even though the producers now expect to recoup by late summer 2027. Tom needs to set that number himself.';
  assert.equal(H.sameProblem(a, b), true);
  assert.equal(H.sameProblem(a, crash), false);
  assert.equal(H.sameProblem(funded, ret), false, 'two different Spring Awakening findings stay separate');
  assert.equal(H.sameProblem('Hamilton recoupment is wrong', 'Wicked recoupment is wrong'), false, 'short texts differing by one name stay separate');
  assert.equal(H.sameProblem('Wicked grosses missing for week 12', 'Wicked grosses missing for week 13'), false);
  assert.equal(H.sameProblem('Gross feed is down', 'The gross feed is down for the Hamilton page since Tuesday and shows stale numbers'), false, 'a vague line does not swallow a detailed one');
  assert.equal(H.sameProblem('Reviews are missing for Spring Awakening from AM New York and Cititour.', 'Reviews are missing for Spring Awakening from AM New York and Cititour'), true, 'a trailing dot does not split a word');
  const kept = H.dedupeProblems([{ text: a, status: 'held' }, { text: b, status: 'filed', card: 'BRO-1' }]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].card, 'BRO-1', 'the copy with a fix card wins');
  const now = new Date('2026-12-19T12:50:00Z');
  const data = {
    v: 1, at: '2026-12-19T09:03:00Z', checked: { reports: 9 }, waiting: [], drafts: [], fixed: [], unjudged: 0, inboxChecked: true, capped: false,
    problems: [{ text: crash, status: 'filed' }, { text: a, status: 'held' }, { text: b, status: 'held' }],
    earlier: { v: 1, at: '2026-12-18T13:39:00Z', checked: { reports: 5 }, waiting: [], drafts: [], fixed: [], unjudged: 0, inboxChecked: true, capped: false,
      problems: [{ text: funded, status: 'filed' }, { text: ret, status: 'filed' }, { text: b, status: 'held' }] },
  };
  const html = H.renderInboxCheckBlock(data, { esc, now });
  assert.equal((html.match(/Buena Vista Social Club/g) || []).length, 1, 'duplicate shown once, and not again under earlier');
  assert.doesNotMatch(html, /Tom needs to/);
  assert.match(html, /funded at \$2\.8M/);
  assert.match(html, /late summer 2027\./);
});


test('live card states replace filing status in current and earlier findings', () => {
  const data = run();
  const plain = H.renderInboxCheckBlock(data, { esc, now: MORNING });
  assert.match(plain, /waiting for a worker/);
  assert.doesNotMatch(plain, /Fix started/);
  assert.match(H.renderInboxCheckBlock(data, { esc, now: MORNING, cardStates: { 'BRO-9529': 'started' } }), /A worker is fixing it now\./);
  assert.match(H.renderInboxCheckBlock(data, { esc, now: MORNING, cardStates: { 'BRO-9529': 'completed' } }), /Its card has been closed as done\./);
  data.earlier = { at: '2026-12-16T13:00:00Z', problems: [{ text: 'Different previous issue about five specific missing Broadway shows', status: 'filed', card: 'BRO-3' }], fixed: [] };
  assert.match(H.renderInboxCheckBlock(data, { esc, now: MORNING, cardStates: { 'BRO-3': 'started' } }), /A worker is fixing it now\./);
  assert.match(H.renderInboxCheckBlock(data, { esc, now: MORNING, cardStates: { 'BRO-9529': 'backlog' } }), /Its card is paused for now\./);
  assert.match(H.renderInboxCheckBlock(data, { esc, now: MORNING, cardStates: { 'BRO-9529': 'canceled' } }), /closed without a fix\./);
});

test('a draft waits on the owner when the subject names the site, and a loose old one does not (BRO-10468)', () => {
  const R = require('../../scripts/lib/inbox-review.js');
  const now = Date.parse('2027-01-02T12:00:00Z');
  const ago = (d) => now - d * 86400e3;
  const draft = { siteThread: false, threaded: true, subject: 'Re: example spreadsheet for BroadwayScorecard', body: "This week's sheet is ready.", at: ago(5) };
  assert.equal(R.countsAsReplyDraft(draft, now), true);
  assert.equal(R.countsAsReplyDraft({ ...draft, at: ago(10) }, now), true);
  assert.equal(R.countsAsReplyDraft({ ...draft, threaded: false, at: ago(10) }, now), false);
  assert.equal(R.countsAsReplyDraft({ ...draft, at: ago(20) }, now), false);
  assert.equal(R.countsAsReplyDraft({ ...draft, subject: 'Re: Bathroom tiles' }, now), false);
});

test('a later wake picks up new drafts and drops answered emails, keeping the findings (BRO-10468)', () => {
  const H = require('../../scripts/lib/inbox-check-handoff.js');
  const R = require('../../scripts/lib/inbox-review.js');
  const url = (id) => `https://mail.google.com/mail/u/0/#inbox/${id}`;
  const last = H.buildHandoff({ problems: [{ plain: 'A count is wrong' }], waiting: [{ url: url('a1'), from: 'A', subject: 's' }, { url: url('b2'), from: 'B', subject: 's' }], drafts: [], checked: { reports: 3 } });
  const next = H.refreshWaiting(last, { drafts: [{ url: 'x', to: 'larry' }], settled: new Set(['a1']) });
  assert.deepEqual(next.waiting.map((w) => w.from), ['B']);
  assert.deepEqual(next.drafts.map((d) => d.to), ['larry']);
  assert.equal(next.at, last.at);
  assert.deepEqual(next.problems, last.problems);
  assert.ok(H.fromDocContent(H.toDocContent(next)));
  assert.equal(R.threadSettled([{ labelIds: ['INBOX'] }]), false);
  assert.equal(R.threadSettled([{ labelIds: ['INBOX'] }, { labelIds: ['SENT'] }]), true);
  assert.equal(R.threadSettled([{ labelIds: ['INBOX'] }, { labelIds: ['DRAFT'] }]), false);
});

test('a reader who writes to the site address is a site thread, whoever sent it (BRO-10468)', () => {
  const { isSiteMessage } = require('../../scripts/lib/inbox-review.js');
  assert.equal(isSiteMessage({ from: 'Reader <r@example.com>', to: 'hi@broadwayscorecard.com' }), true);
  assert.equal(isSiteMessage({ from: 'Broadway Scorecard <hi@broadwayscorecard.com>', to: 'r@example.com' }), true);
  assert.equal(isSiteMessage({ from: 'noreply@formspree.io', to: 'owner@example.com' }), true);
  assert.equal(isSiteMessage({ from: 'Reader <r@example.com>', to: 'owner@example.com' }), false);
});
