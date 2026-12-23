// The owner emails drawn from the dashboard (BRO-9749): what they must carry, and when they must not go out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildOwnerEmail, chartSource } = require('./ceo-dashboard/email'); const { sendDashboardEmail } = require('./ceo-dashboard/send-email');

const kpi = (id, label, value) => ({ id, title: null, blocks: [{ type: 'kpi', label, value, pills: [{ t: 'Normal week', tone: 'flat' }], lines: ['Usual 5'] }] });
const t = (id, title, rows, head = ['', 'Last week', 'Usual']) => ({ id, title, sub: '', blocks: [{ type: 'table', head, rows }] });
const c = (id) => ({ id, title: id, sub: '', blocks: [{ type: 'chart', x: ['a'], series: [{ n: 'New', d: [1], tone: 'c1' }, { n: 'Existing', d: [2], tone: 'c2' }], fmt: 'usd', label: id }] });
const half = (label, n) => ({ label, value: `$${n}`, sub: 'commission, was $3', rows: [['Orders', String(n)], ['Before', '4']] });
const make = () => ({ end: '2026-12-20', sections: [
  { id: 'score', kpis: [kpi('kpi-commission', 'Ticket commission', '$123'), kpi('kpi-orders', 'Ticket orders', '45')], cards: [
    { id: 'happened', blocks: [{ type: 'list', items: [{ id: 'week', title: 'A <strong> week', text: 'Why.' }, { id: 'accounts', title: 'Sign-ups grew', text: '' }] }] }] },
  { id: 'funnel', cards: [t('funnel-week', 'Last week', [['Visitors', '10', '9']]), { id: 'funnel-steps', title: null, blocks: [{ type: 'funnel', steps: [{ label: 'Bought tickets', now: '12', was: '11', width: 0.006, text: ['9.9%', 'of those'], pill: null }] }] }] },
  { id: 'cust', cards: [{ id: 'new-existing', title: 'Last 28 days', blocks: [{ type: 'split', items: [half('New to TodayTix', 7), half('Existing customers', 9)] }] }, t('new-existing-week', 'Last week', [['New customer orders', '33', '9']]), c('commission-by-type')] },
  { id: 'active', sub: 'How it is counted.', cards: [t('dau-wau-mau', null, [[{ v: 'Website' }, '1', '2', '3'], [{ v: 'iPhone app' }, { v: '7.5' }, { v: '33' }, { v: '34', s: 'since Dec 14' }]])] },
  { id: 'app', sub: 'In the App Store.', cards: [{ ...c('app-daily'), sub: '33 people last week.' }, t('app-actions', 'What people did', [['Came back another day', { v: '5' }], ['Tapped a ticket link', { v: '3' }]]), t('app-quality', 'Quality', [['Crashes', '2']])] },
] });
const MON = Date.parse('2026-12-21T13:00:00Z'); const png = Buffer.from('x');
const run = async (over = {}, kind = 'revenue') => { const sent = []; const r = await sendDashboardEmail(kind, make(), { now: MON, render: async () => png, findEarlier: async () => null, send: async (m) => { sent.push(m); return { id: 'e1' }; }, ...over }); return { r, sent }; };

test('the revenue email splits new from existing and shows the funnel, escaped, without unrelated news', () => {
  const m = buildOwnerEmail('revenue', make());
  for (const s of ['New to TodayTix', 'Existing customers', 'was 4', 'Bought tickets', 'was 11', 'New customer orders', 'A &lt;strong&gt; week']) assert.ok(m.html.includes(s), s);
  assert.ok(!m.html.includes('Sign-ups grew')); assert.equal(m.subject, 'Ticket revenue, week of December 14: $123 from 45 orders');
  assert.ok(!/undefined|NaN|\[object/.test(m.html));
});

test('the app email leads with daily, weekly and monthly active people', () => {
  const m = buildOwnerEmail('app', make());
  for (const s of ['DAU', 'WAU', 'MAU', 'since Dec 14', '5 came back on another day']) assert.ok(m.html.includes(s), s);
  assert.equal(m.subject, 'iPhone app, week of December 14: 33 people, 7.5 a day'); assert.ok(!/undefined|NaN|\[object/.test(m.html));
});

test('without the customer split or the funnel there is no revenue email', () => {
  for (const id of ['new-existing', 'funnel-steps']) { const v = make(); for (const s of v.sections) s.cards = s.cards.filter((x) => x.id !== id); assert.throws(() => buildOwnerEmail('revenue', v), new RegExp(id)); }
});

test('the app email never goes out on old, missing or half-answered app numbers', async () => {
  const card = (v, id) => v.sections.flatMap((s) => s.cards).find((x) => x.id === id);
  const old = make(); card(old, 'app-daily').stale = 'App numbers are from December 13.'; assert.throws(() => buildOwnerEmail('app', old), /not last week/);
  const none = make(); card(none, 'dau-wau-mau').blocks[0].rows.pop(); assert.throws(() => buildOwnerEmail('app', none), /no iPhone app counts/);
  const wait = make(); wait.sections[4].cards.push({ id: 'app-downloads', title: 'Downloads each day', sub: '', blocks: [{ type: 'note', text: 'This source has not answered yet.' }] });
  const m = buildOwnerEmail('app', wait); assert.ok(!m.html.includes('Downloads each day') && !m.html.includes('</strong> .'));
});

test('an old page is never sent as this week, and a week goes out once', async () => {
  process.env.OWNER_EMAIL = 'owner@example.com';
  await assert.rejects(run({ now: MON + 7 * 864e5 }), /not 2026-12-27/);
  const a = await run({ findEarlier: async (q) => { assert.equal(q.subjectNeedle, 'Ticket revenue, week of December 14'); return { id: 'old' }; } });
  assert.equal(a.sent.length, 0); assert.ok(a.r.alreadySent);
  const b = await run(); assert.equal(b.sent.length, 1); assert.equal(b.sent[0].attachments[0].content_id, 'commission-by-type'); assert.match(b.sent[0].html, /cid:commission-by-type/);
});

test('a chart that cannot be drawn is left out, and a preview is marked', async () => {
  const { sent } = await run({ render: async () => null, to: 'x@example.com', findEarlier: async () => { throw new Error('a preview never counts'); } });
  assert.ok(!/<img/.test(sent[0].html)); assert.match(sent[0].subject, /^\[Preview\] /);
});

test('chart code carries its number format as a function', () => { assert.match(chartSource(make().sections[2].cards[2].blocks[0]), /"callback":function\(v\)\{return "\$"/); });
