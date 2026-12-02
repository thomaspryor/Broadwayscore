import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const G = require('./growth-brief.js');
const { sendOwnerEmail } = require('./owner-email-send.js');

const win = G.lastFullWeek(new Date('2026-12-02T12:00:00Z'));
const ok = { ok: true, windowLabel: 'x' };

test('lastFullWeek: Mon-Sun UTC week before today, 4 baseline weeks', () => {
  assert.equal(win.start, '2026-11-23'); assert.equal(win.end, '2026-11-29');
  assert.equal(win.baselineStart, '2026-10-26'); assert.equal(win.baselineEnd, '2026-11-22');
  assert.equal(win.weeks.length, 5);
  assert.equal(G.lastFullWeek(new Date('2026-11-30T00:01:00Z')).start, '2026-11-23'); // Monday itself
});

test('rankMovements: ranks by absolute change, new sources have no percent', () => {
  const r = G.rankMovements([
    { label: 'a', current: 100, baseline: 300 }, { label: 'b', current: 500, baseline: 0 },
    { label: 'c', current: 10, baseline: 12 }, { label: 'd', current: 200, baseline: 190 },
  ], { minVolume: 30, topN: 5 });
  assert.deepEqual(r.map((m) => m.label), ['b', 'a', 'd']);
  assert.equal(r[0].isNew, true); assert.equal(r[0].pct, null); assert.equal(r[1].pct, -67);
});

test('attachCauses: show opening is a possible link, otherwise cause unknown', () => {
  const shows = new Map([['x-show', { title: 'X Show', openingDate: '2026-11-25' }]]);
  assert.match(G.attachCauses({ key: '/show/x-show', section: 'page' }, win, { shows })[0], /possible link: X Show opened on 2026-11-25/);
  assert.deepEqual(G.attachCauses({ key: '/show/other', section: 'page' }, win, { shows }), ['cause unknown']);
  const commits = [{ date: '2026-11-26', subject: 'fix sitemap for hamilton' }];
  assert.match(G.attachCauses({ key: '/', section: 'search' }, win, { commits })[0], /possible link: change on 2026-11-26/);
  assert.deepEqual(G.attachCauses({ key: '/', section: 'page' }, win, { commits }), ['cause unknown']);
});

test('buildBrief: prose stays under the 250-word cap even with many long movements', () => {
  const movements = Array.from({ length: 30 }, (_, i) => ({ label: `Page: ${'very long show name '.repeat(3)}${i}`, current: 900 - i, baseline: 100, delta: 800 - i, pct: 800, causes: ['possible link: something opened on 2026-11-25', 'possible link: another thing'] }));
  const b = G.buildBrief({ win, movements, sources: { posthog: ok, affiliate: ok, gsc: ok }, totals: { sessions: 5000, sessionsPct: 5 } });
  assert.ok(b.words <= G.MAX_PROSE_WORDS, `words=${b.words}`);
  assert.ok(b.shown >= 1 && b.shown < 30);
});

test('buildBrief: missing source is named, subject says Partial; no PostHog means cannot send', () => {
  const partial = G.buildBrief({ win, movements: [], sources: { posthog: ok, affiliate: ok, gsc: { ok: false, reason: 'no key' } }, totals: { sessions: 10 } });
  assert.match(partial.subject, /^Partial: /); assert.match(partial.markdown, /gsc: no key/); assert.equal(partial.canSend, true);
  const noPh = G.buildBrief({ win, movements: [], sources: { posthog: { ok: false, reason: 'down' }, affiliate: ok, gsc: ok }, totals: {} });
  assert.equal(noPh.canSend, false);
  const noSecondary = G.buildBrief({ win, movements: [], sources: { posthog: ok, affiliate: { ok: false }, gsc: { ok: false } }, totals: { sessions: 1 } });
  assert.equal(noSecondary.canSend, false);
});

test('buildBrief: em dashes never appear in generated copy', () => {
  const b = G.buildBrief({ win, movements: [{ label: 'L', current: 5, baseline: 50, delta: -45, pct: -90, causes: ['cause unknown'] }], sources: { posthog: ok, affiliate: ok, gsc: { ok: false, reason: 'r' } }, totals: { sessions: 5, sessionsPct: -3 } });
  assert.ok(!b.markdown.includes('—')); assert.ok(!b.subject.includes('—'));
});

test('weeklyByKey buckets by UTC Monday and itemsFromSeries averages 4 baseline weeks', () => {
  const s = G.weeklyByKey([{ date: '2026-11-23', key: 'k', sessions: 3 }, { date: '2026-11-29', key: 'k', sessions: 4 }, { date: '2026-10-26', key: 'k', sessions: 40 }]);
  assert.equal(s.k['2026-11-23'], 7);
  const [it] = G.itemsFromSeries(s, win, { section: 'x' });
  assert.equal(it.current, 7); assert.equal(it.baseline, 10);
});

test('chartConfigs yields at most 3 charts', () => {
  const c = G.chartConfigs({ win, weeklyTotals: win.weeks.map((w) => ({ week: w, value: 1 })), movements: [{ label: 'a', delta: 1 }], secondary: { labels: ['a'], values: [1], title: 't' } });
  assert.ok(Object.keys(c).length <= 3);
});

test('sendOwnerEmail: transactional only, idempotency key, single recipient, id required', async () => {
  const calls = [];
  const post = async (url, body, headers) => { calls.push({ url, body, headers }); return { id: 'em_1' }; };
  const r = await sendOwnerEmail({ subject: 's', html: '<p>x</p>', to: 'a@b.co', keyPrefix: 'growth-brief', weekKey: '2026-11-23', apiKey: 'k', post });
  assert.equal(r.id, 'em_1'); assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.ok(calls[0].headers['Idempotency-Key']); assert.deepEqual(calls[0].body.to, ['a@b.co']);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.co,c@d.co', keyPrefix: 'p', weekKey: 'w', apiKey: 'k', post }), /one recipient/);
  await assert.rejects(sendOwnerEmail({ subject: 's', html: 'h', to: 'a@b.co', keyPrefix: 'p', weekKey: 'w', apiKey: 'k', post: async () => ({}) }), /did not return an email id/);
});

test('class guard: growth brief sources never touch the broadcasts endpoint', () => {
  for (const f of ['./growth-brief.js', './owner-email-send.js', '../weekly-growth-brief.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/\/broadcasts/.test(src), `${f} mentions /broadcasts`);
  }
});
