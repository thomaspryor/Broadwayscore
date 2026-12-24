// LIVE-DATA-LANE: requires send-morning-digest.js, which opens data/audit bot ledgers at load.
// BRO-9871: the morning digest's "iPhone app" section: each alert once, with what was done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('./app-watch-digest.js');
const L = require('./app-health-watch.js');
const { htmlToLines } = require('./inbox-review.js');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const now = new Date('2026-12-24T13:00:00Z');
const card = (identifier, what, createdAt, type, closedAt, key = 'app-watch-2026-12-24-abc') => ({
  identifier, title: `From the inbox: iOS app watch: ${what} (${createdAt.slice(0, 16).replace('T', ' ')} UTC)`, createdAt,
  description: `x\ninbox-review-key: inbox-review:issue:${key}\n`, state: { type }, completedAt: type === 'completed' ? closedAt : null, canceledAt: type === 'canceled' ? closedAt : null,
});
const digestAt = '2026-12-23 12:52:00.000000+00'; // Resend's own time format
const fetchWith = (cards, { comments = {}, state = null, rows = [{ subject: 'Morning digest: all quiet', created_at: digestAt }] } = {}) => D.fetchAppWatch({
  now, state, sentRows: async () => { if (!rows) throw new Error('Resend down'); return rows; },
  linear: { listIssuesByProvenance: async () => cards, listIssueComments: async (ids) => new Map(ids.map((id) => [id, [{ createdAt: '2026-12-24T01:00:00Z', body: `INBOX-RESOLUTION: ${comments[id] || ''}` }]])) },
});

test('a real card title from the watcher reads back as its words', () => {
  const c = L.buildInvestigationCard({ found: { quiet: { quietHours: 24, median: 90 } }, key: 'app-watch-2026-12-24-abc', nowIso: '2026-12-24T01:00:00.000Z' });
  const [a] = D.alertsToShow([{ identifier: 'BRO-1', createdAt: '2026-12-24T01:00:00Z', state: { type: 'started' }, title: c.title, description: c.description }], { sinceMs: 0 });
  assert.equal(a.what, 'no app analytics');
  assert.ok(c.description.includes(D.CARD_MARKER));
});

test('open alerts and those closed since the last digest show; older ones and practice runs do not', async () => {
  const data = await fetchWith([
    card('BRO-1', '1 possible crash', '2026-12-24T09:59:00Z', 'completed', '2026-12-24T11:05:00Z'),
    card('BRO-2', '1 app error', '2026-12-22T10:00:00Z', 'completed', '2026-12-23T10:00:00Z'), // before that digest
    card('BRO-3', '1 app error', '2026-12-21T10:00:00Z', 'started'),
    card('BRO-4', 'a practice run of the alert hand-off', '2026-12-24T09:00:00Z', 'completed', '2026-12-24T09:30:00Z', 'app-watch-drill-1'),
    card('BRO-5', '1 crash', '2026-12-20T10:00:00Z', 'duplicate'),
  ], { comments: { 'BRO-1': 'False <alarm>. Nobody was affected.' } });
  assert.deepEqual(data.alerts.map((a) => a.id), ['BRO-1', 'BRO-3']);
  const text = htmlToLines(D.renderAppWatchBlock(data, { esc, now }));
  assert.match(text, /2 alerts, 1 already handled, 1 still being worked on\. Nothing for you to do/);
  assert.match(text, /1 possible crash Thu 4:59 AM ET/i);
  assert.match(text, /Handled\. False <alarm>\. Nobody was affected\./);
  assert.match(text, /looking into it now\. It is taking longer than it should/);
});

test('a digest that never went out loses nothing; test sends do not count; no answer from Resend means 26 hours', async () => {
  const cards = [card('BRO-1', '1 crash', '2026-12-22T14:00:00Z', 'completed', '2026-12-22T15:00:00Z')];
  assert.equal((await fetchWith(cards)).alerts.length, 0);
  const missed = [{ subject: 'TEST: Morning digest: x', created_at: digestAt }, { subject: 'Morning digest: x', created_at: '2026-12-22 12:50:00+00' }];
  assert.equal((await fetchWith(cards, { rows: missed })).alerts.length, 1);
  assert.equal((await fetchWith(cards, { rows: null })).alerts.length, 0);
});

test('an alert closed or a review found while the last digest was being put together is not lost', async () => {
  const close = '2026-12-23T12:40:00Z'; // 12 minutes before that digest went out
  const data = await fetchWith([card('BRO-1', '1 crash', '2026-12-23T10:00:00Z', 'completed', close)], { state: { news: [{ at: close, reviews: [], rating: { from: 1, to: 2 } }] } });
  assert.equal(data.alerts.length, 1);
  assert.equal(data.news.length, 1);
  // A re-send of today's digest looks back to yesterday's, not to itself.
  assert.equal(D.lastDigestMs([{ subject: 'Morning digest: a', created_at: '2026-12-24 12:50:00+00' }, { subject: 'Morning digest: b', created_at: digestAt }], now.getTime()), Date.parse('2026-12-23T12:52:00Z'));
});

test('a long answer stops at a whole sentence', async () => {
  const c = card('BRO-1', '1 crash', '2026-12-24T09:00:00Z', 'completed', '2026-12-24T10:00:00Z');
  const html = D.renderAppWatchBlock(await fetchWith([c], { comments: { 'BRO-1': `False alarm. ${'It was a page view logged early. '.repeat(20)}` } }), { esc, now });
  assert.match(html, /logged early\. <a /);
  assert.doesNotMatch(html, /\.\.\./);
});

test('the summary line agrees with the rows', async () => {
  const line = async (cards, comments) => htmlToLines(D.renderAppWatchBlock(await fetchWith(cards, { comments }), { esc, now })).split('\n').find((l) => /alert/.test(l));
  const c = (id, type) => card(id, '1 crash', '2026-12-24T09:00:00Z', type, '2026-12-24T10:00:00Z');
  assert.match(await line([c('BRO-1', 'completed')], { 'BRO-1': 'Fixed.' }), /^1 alert, already handled\./);
  assert.match(await line([c('BRO-1', 'completed'), c('BRO-2', 'canceled'), c('BRO-3', 'started')], { 'BRO-1': 'Fixed.' }), /^3 alerts, 1 already handled, 1 closed, 1 still being worked on\./);
  assert.match(await line([c('BRO-1', 'canceled')]), /^1 alert, closed\./);
  assert.match(await line([c('BRO-1', 'started'), c('BRO-2', 'unstarted')]), /^2 alerts, both still being worked on\./);
});

test('only says handled when a card closed with a written answer', () => {
  const s = (state, extra) => D.statusOf({ state, open: !['completed', 'canceled', 'duplicate'].includes(state), at: '2026-12-24T10:00:00Z', ...extra }, now).word;
  assert.equal(s('completed', { answer: 'x' }), 'Handled');
  for (const st of ['completed', 'canceled', 'unstarted', 'started', 'backlog', 'triage']) assert.notEqual(s(st), 'Handled');
});

test('quiet days say nothing, a failed read says so, an unfiled alert is not hidden', async () => {
  assert.equal(D.renderAppWatchBlock(undefined, { esc, now }), '');
  assert.equal(D.renderAppWatchBlock(await fetchWith([]), { esc, now }), '');
  assert.match(D.renderAppWatchBlock(null, { esc, now, readFailed: true }), /couldn't load the app alerts/);
  const html = D.renderAppWatchBlock(await fetchWith([], { state: { unfiled: [{ key: 'k', card: { what: '1 crash' } }] } }), { esc, now });
  assert.match(html, /1 alert, still being worked on/);
  assert.match(html, /couldn't start on this yet/);
  const off = D.renderAppWatchBlock(await fetchWith([], { state: { news: [{ at: '2026-12-24T09:00:00Z', reviews: [], rating: null, uninvestigated: '3 crashes' }] } }), { esc, now });
  assert.match(off, /3 crashes.*switched off/s);
  assert.doesNotMatch(off, /Nothing for you to do/);
});

test('reviews and star counts since the last digest show, escaped; old ones do not', async () => {
  const r = (at, title) => ({ at, reviews: [{ country: 'us', rating: 5, title, body: 'So <good>' }], rating: { from: 1, to: 2, average: 5 } });
  const html = D.renderAppWatchBlock(await fetchWith([], { state: { news: [r('2026-12-22T00:00:00Z', 'Old one'), r('2026-12-24T00:00:00Z', 'Love it')] } }), { esc, now });
  assert.match(html, /Love it<\/b> So &lt;good&gt;/);
  assert.doesNotMatch(html, /Old one|Nothing for you to do/);
  assert.match(html, /1 before, 2 now, average 5\.0 stars/);
});

// The inbox reviewer reads the digest the next day: a handled alert there must not become a new card.
test('the inbox reviewer never sees this section, with or without its markers', async () => {
  const data = await fetchWith([card('BRO-1', '1 possible crash', '2026-12-24T09:59:00Z', 'completed', '2026-12-24T11:05:00Z')], { comments: { 'BRO-1': 'A false alarm.' } });
  const html = `<p>Before</p>\n${D.renderAppWatchBlock(data, { esc, now })}\n<p>After</p>`;
  for (const text of [htmlToLines(D.stripOwnSection(html)), D.stripOwnText(htmlToLines(html.replace(/<!--[\s\S]*?-->/g, '')))]) {
    assert.match(text, /Before/); assert.match(text, /After/);
    assert.doesNotMatch(text, /crash|false alarm|iPhone app/);
  }
  const src = require('node:fs').readFileSync(new URL('../inbox-review.js', import.meta.url), 'utf8');
  assert.match(src, /stripHandledText\(R\.htmlToLines\(stripHandledHtml\(n\.html\)\)\)/);
  assert.match(src, /\? stripHandledText\(body\) : body/);
});

test('the digest puts the section in the email body', async () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  const appWatch = await fetchWith([card('BRO-1', '1 possible crash', '2026-12-24T09:59:00Z', 'completed', '2026-12-24T11:05:00Z')], { comments: { 'BRO-1': 'A false alarm.' } });
  assert.match(buildHtmlParts({ sections: { appWatch }, now }).body, /A false alarm\./);
  assert.doesNotMatch(buildHtmlParts({ sections: {}, now }).body, /iPhone app/);
});
