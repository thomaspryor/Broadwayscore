// BRO-9530: the daily inbox check lives inside the morning digest, not in its own "BWSC Growth" email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const H = require('../../scripts/lib/inbox-check-handoff.js');
const { fromHeader, sendOwnerEmail } = require('../../scripts/lib/owner-email-send.js');
const { buildHtml } = require('../../scripts/send-morning-digest.js');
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
  assert.match(html, /Fix started today\./);
  assert.match(html, /Queued: the fix starts when/);
  assert.match(html, /1 other problem in those reports already had a fix under way\./);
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
  assert.match(html, /Fix started on Thursday\./);
  assert.doesNotMatch(html, /started today/);
});

test('findings older than 36h are not shown as current', () => {
  const html = H.renderInboxCheckBlock(run(), { esc, now: new Date('2026-12-19T12:50:00Z') });
  assert.match(html, /hasn't run since/);
  assert.doesNotMatch(html, /Nut\/Cracked/);
});

test('isRecent: one panel a morning', () => {
  const d = run();
  assert.equal(H.isRecent(d, { now: new Date('2026-12-17T13:15:00Z'), hours: 16 }), true);
  assert.equal(H.isRecent(d, { now: new Date('2026-12-18T06:15:00Z'), hours: 16 }), false);
  assert.equal(H.isRecent(null, { now: MORNING }), false);
});

test('isVague: counts without names are vague; named lines are not', () => {
  assert.equal(H.isVague('Several shows that opened nearly a week ago have no reviews at all.'), true);
  assert.equal(H.isVague('11 scheduled check-ins are overdue.'), true);
  assert.equal(H.isVague('Eleven items that were due for a scheduled review have passed their due date. They need to be picked up.'), true);
  assert.equal(H.buildHandoff({ problems: [{ plain: 'Shows lag \u2014 That Tap Dance Show has 2 of 9.' }] }).problems[0].text, 'Shows lag, That Tap Dance Show has 2 of 9.');
  assert.equal(H.isVague('Nut/Cracked and LifeView have no reviews after 6 days.'), false);
  assert.equal(H.isVague('Affiliate earnings fell by almost half last week.'), false);
});

test('morning digest renders the section only when fetched, and says so when the read failed', () => {
  const now = MORNING;
  assert.doesNotMatch(buildHtml({ now, loopDeadMsg: null }), /Inbox check/);
  assert.match(buildHtml({ sections: { inboxCheck: run() }, now, loopDeadMsg: null }), /Nut\/Cracked/);
  assert.match(buildHtml({ sections: { inboxCheck: null, inboxCheckReadFailed: true }, now, loopDeadMsg: null }), /couldn't load today's inbox check/);
});

test('the reviewer never re-reads its own section in the next digest (markers kept or lost)', () => {
  const section = H.renderInboxCheckBlock(run(), { esc, now: MORNING });
  const digest = `<p>Morning digest</p>\n${section}\n<p>Last night's openings</p>`;
  const enc = (s) => Buffer.from(s).toString('base64url');
  const msg = (html) => ({ internalDate: '0', payload: { mimeType: 'text/html', body: { data: enc(html) } } });
  for (const html of [digest, digest.split(H.START).join('').split(H.END).join('')]) {
    const text = bodyOf(msg(html));
    assert.match(text, /Morning digest/);
    assert.match(text, /Last night's openings/);
    assert.doesNotMatch(text, /Nut\/Cracked|Inbox check ran/);
  }
});

test('every owner email names its own sender; there is no shared "BWSC Growth" default', async () => {
  assert.equal(fromHeader('BWSC Inbox Check'), 'BWSC Inbox Check <updates@broadwayscorecard.com>');
  assert.throws(() => fromHeader(''), /fromName is required/);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.c', keyPrefix: 'k', weekKey: 'w', apiKey: 'x', post: async () => ({ id: '1' }) }), /fromName is required/);
  let sent;
  await sendOwnerEmail({ fromName: 'BWSC Scraper Costs', subject: 's', html: 'h', to: 'a@b.c', keyPrefix: 'k', weekKey: 'w', apiKey: 'x', post: async (_u, body) => { sent = body; return { id: '1' }; } });
  assert.equal(sent.from, 'BWSC Scraper Costs <updates@broadwayscorecard.com>');
});
