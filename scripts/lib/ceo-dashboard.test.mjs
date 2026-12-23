// The owner's dashboard (BRO-9749): the maths, the wording rules, and what happens when a source fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('./ceo-dashboard/dates'); const M = require('./ceo-dashboard/model'); const S = require('./ceo-dashboard/sources'); const I = require('./ceo-dashboard/insights'); const V = require('./ceo-dashboard/view');
const B = require('../build-ceo-dashboard'); const { makeTmpDir } = require('./tmpdir-for-tests');

const END = '2026-12-20'; const E = D.dayIndex(END); const iso = (back) => D.isoOf(E - back); const ms = (back, h = 17) => Date.parse(`${iso(back)}T${h}:00:00Z`);
const SHOWS = [{ id: 'wicked-2003', slug: 'wicked', title: 'Wicked', category: 'broadway', status: 'open', openingDate: '2003-10-30', ticketLinks: [{ platform: 'TodayTix' }] }, { id: 'six-we', slug: 'six-west-end', title: 'SIX', category: 'west-end', market: 'west-end', status: 'open', openingDate: '2019-01-01', ticketLinks: [{ platform: 'TodayTix' }] }];
const order = (id, back, over = {}) => ({ Id: String(id), State: 'APPROVED', EventDate: `${iso(back)}T13:00:00-05:00`, ReferringDate: `${iso(back)}T12:30:00-05:00`, Payout: '5.00', Amount: '100.00', SubId1: `d${id}`, SubId3: '', CampaignName: 'TodayTix', CustomerCountry: 'US', CustomerRegion: 'NY', ...over });
const span = (n, f) => [...Array(n)].map((_, i) => f(i));

function fixture({ orders, quiet = false } = {}) {
  const v = quiet ? 0 : 1; const wk = () => Array(26).fill(500 * v);
  const list = orders || span(26, (w) => [order(`n${w}`, 7 * w + 1), order(`e${w}`, 7 * w + 2, { Payout: '1.00' })]).flat();
  const site = { end: END, weeks: span(26, () => ({ visitors: 500 * v, visits: 600 * v, pages: 900 * v, returning: 50 * v })), sources: { Google: wk(), Direct: wk() }, sections: { 'Show pages': wk() }, countries: { US: wk() }, months: [{ month: '2026-11', visitors: 2000 * v }, { month: '2026-12', visitors: 1300 * v }],
    pages: [{ path: '/show/wicked', now: 9, before: 8 }], roll: [1, 0].map((k) => ({ end: iso(28 * k), visitors: 2000 * v, fresh: 0, stayed: 50 * v, wereNew: 9 * v, back: 5 * v, before: 100 * v, multi: 0 })), cohorts: [{ k: 1, from: '2026-10-26', to: '2026-11-22', n: 900 * v, b7: 40 * v, b28: 70 * v }], why: {} };
  const rows = (n, a) => span(n, (p) => [p, ...a.map((x) => x * v)]); const dim = (k, a) => span(6, (p) => [p, k, ...a.map((x) => x * v)]);
  const funnel = { weekly: rows(26, [500, 350, 40, 35]), monthly: rows(6, [2000, 1400, 160, 140]), bySource: dim('Google', [2000, 1400, 160, 140]), byDevice: dim('Mobile', [2000, 1400, 160, 140]), daily: rows(182, [80, 50, 6, 5]), landings: [[0, 'Google', 900 * v, 600 * v], [1, 'Google', 900 * v, 600 * v]], byAccount: [['acct', 50 * v, 40 * v, 9 * v], ['anon', 1950 * v, 1300 * v, 151 * v]], signedInTappers: [],
    taps: list.filter((o) => o.SubId3 !== 'ios-app').map((o) => [D.parseTs(o.ReferringDate) - 6e4, o.SubId1, `p${o.SubId1}`, 'TodayTix', 'show', 'wicked-2003']), tapperVisits: list.map((o) => [`p${o.SubId1}`, D.parseTs(o.ReferringDate) - 3e5, 'Google', 'Mobile']), showViewers: [['/show/wicked', 400 * v]], accountDays: [['u1', iso(1)], ['u1', iso(8)]], actions: [[0, 'search_performed', 9, 7], [1, 'search_performed', 9, 5]] };
  return { end: END, today: '2026-12-22', site, funnel, orders: list, users: [{ id: 'u1', created: `${iso(8)}T15:00:00Z` }, { id: 'u2', created: `${iso(40)}T15:00:00Z` }], shows: SHOWS };
}
const view = (m, aux = {}) => V.buildView({ m, aux, scores: {}, shows: SHOWS, updated: '2026-12-22T12:00:00Z' });
const text = (v) => JSON.stringify(v);

test('weeks run Monday to Sunday in New York', () => {
  assert.deepEqual(D.windowFor(new Date('2026-12-22T10:23:00Z')), { today: '2026-12-22', end: '2026-12-20', yesterday: '2026-12-21', soFar: 1 });
  assert.equal(D.windowFor(new Date('2026-12-21T10:23:00Z')).soFar, 0, 'Monday: no full day of the new week yet');
  assert.equal(D.windowFor(new Date('2026-12-21T04:30:00Z')).end, '2026-12-13', '11:30 PM Sunday in New York is still that Sunday');
  assert.equal(D.windowFor(new Date('2027-01-03T12:00:00Z')).end, '2026-12-27', 'across the year end');
  assert.equal(D.holidayIn('2026-11-29'), 'Thanksgiving week'); assert.equal(D.holidayIn('2026-12-27'), 'Christmas week'); assert.equal(D.holidayIn('2026-12-13'), null);
});

test('customer type comes from the rate TodayTix paid', () => {
  const m = M.buildModel(fixture({ orders: [order(1, 1), order(2, 1, { Payout: '1.00' }), order(3, 1, { Payout: '0.00', PromoCode: 'SAVE' }), order(4, 1, { State: 'REVERSED' })] }));
  assert.deepEqual([m.customers.now.new.orders, m.customers.now.existing.orders, m.customers.now.zero.orders, m.customers.all.now.orders], [1, 1, 1, 3]);
});

test('an app order counts as money but never in the website funnel', () => {
  const m = M.buildModel(fixture({ orders: [order(1, 1), order(2, 1, { SubId3: 'ios-app' })] }));
  assert.equal(m.k.orders.last, 2); assert.equal(m.funnel.now.orders, 1); assert.equal(m.customers.app28.orders, 1);
});

test('orders after the week ends wait for the next one, and belong to the week so far', () => {
  const f = fixture({ orders: [order(1, 1), order(2, -1)] }); f.soFar = { rows: span(9, (p) => [p, 100, 8]), yesterday: '2026-12-21', days: 1 };
  const m = M.buildModel(f);
  assert.equal(m.k.orders.last, 1); assert.equal(m.soFar.orders.now, 1); assert.equal(m.soFar.visitors.now, 100);
});

test('usual is the 8 weeks before, and outside their range is above or below', () => {
  const s = [...Array(17).fill(1), 10, 12, 10, 12, 10, 12, 10, 12]; assert.equal(M.level([...s, 12]).wk, 'normal'); assert.equal(M.level([...s, 13]).wk, 'above'); assert.equal(M.level([...s, 9]).wk, 'below'); assert.equal(M.level([...s, 11]).usual, 11);
  assert.equal(M.level([...Array(24).fill(0), 5, 6], { from: 24 }).wk, null, 'one week of history is no usual');
});

test('Monday is a full page without a week so far', () => { const v = view(M.buildModel(fixture())); assert.ok(!v.sections[0].cards.some((c) => c.id === 'so-far')); });

test('a quiet site and missing sources still draw, with no broken numbers', () => {
  for (const f of [fixture(), fixture({ quiet: true }), fixture({ orders: [] })]) {
    const v = view(M.buildModel(f)); assert.equal(v.sections.length, 10); assert.doesNotMatch(text(v), /NaN|Infinity|undefined/);
    assert.ok(v.sections[0].cards.find((c) => c.id === 'happened').blocks[0].items.length >= 3, 'the commentary is never empty');
  }
});

test('card ids are unique: the emails and page anchors use them', () => {
  const ids = view(M.buildModel(fixture())).sections.flatMap((s) => [s.id, ...(s.kpis || []), ...s.cards].map((c) => c.id || c)); assert.equal(new Set(ids).size, ids.length);
});

test('no claim of change without a verdict behind it', () => {
  const m = M.buildModel(fixture()); const t = I.whatHappened({ m, aux: {}, scores: {} });
  assert.match(t[0].title, /^A normal commission week/); assert.match(t.find((x) => x.id === 'funnel').title, /steady/); assert.ok(!t.some((x) => x.id === 'traffic'));
  const f = fixture(); f.funnel.monthly[0][2] = 1100; const moved = I.whatHappened({ m: M.buildModel(f), aux: {}, scores: {} }).find((x) => x.id === 'funnel');
  assert.match(moved.title, /^Fewer visitors open a show page: 55\.0%, was 70\.0%/); assert.doesNotMatch(moved.text, /Google/, 'landings did not move, so Google is not named');
});

test('one buyer behind a big week is named as such', () => {
  const list = span(26, (w) => order(w, 7 * w + 1)); list.push(order('big', 1, { Payout: '200.00', Amount: '4000.00' }));
  assert.match(I.whatHappened({ m: M.buildModel(fixture({ orders: list })), aux: {}, scores: {} })[0].text, /One buyer made \$200 of it\. Without them the week is \$5\./);
});

test('an old source is dated on its card and never feeds the commentary', () => {
  const m = M.buildModel(fixture()); const data = { end: END, weeks: span(26, (i) => ({ end: iso(7 * (25 - i)), clicks: 100, position: 9 })), under: [{ path: '/show/wicked', clicks: 5, usual: 300, shown: 9000 }] };
  const card = (v) => v.sections.flatMap((s) => s.cards).find((c) => c.id === 'google-gaps'); const next = (v) => v.sections[0].cards.find((c) => c.id === 'next').blocks[0].items.some((i) => i.id === 'google');
  const fresh = view(m, { search: { data, fresh: true, asOf: '2026-12-22' } }); const old = view(m, { search: { data, fresh: false, asOf: '2026-12-18' } });
  assert.equal(card(fresh).stale, undefined); assert.ok(next(fresh)); assert.match(card(old).stale, /December 18/); assert.ok(!next(old));
});

test('a failed source keeps its last good copy, and 3 days of failing is reported', async () => {
  const log = []; const jobs = { good: async () => ({ a: 1 }), bad: async () => { throw new Error('Unauthorized: jane@example.com'); }, never: async () => null };
  const one = await B.refresh(jobs, { bad: { asOf: '2026-12-19', data: { old: 1 } } }, '2026-12-20', (l) => log.push(l));
  assert.deepEqual(one.aux.bad, { asOf: '2026-12-19', data: { old: 1 }, since: '2026-12-20', fresh: false }); assert.equal(one.aux.good.fresh, true); assert.equal(one.aux.never.data, null);
  assert.doesNotMatch(log.join('\n'), /jane|Unauthorized/, 'a provider’s text never reaches the public log');
  assert.deepEqual(B.staleSources(one.kept, '2026-12-22'), []); assert.deepEqual(B.staleSources(one.kept, '2026-12-23').sort(), ['bad', 'never']);
  const two = await B.refresh({ bad: async () => ({ now: 1 }) }, one.kept, '2026-12-23', () => {}); assert.deepEqual(two.kept, { bad: { asOf: '2026-12-23', data: { now: 1 } } });
});

test('nothing with an email or an id is ever published', () => {
  assert.equal(B.privacyProblem('{"a":"Wicked, 5,198 visitors","b":0.123456789012345678}'), null);
  for (const bad of ['jane@example.com', '0198c2d1-7a51-7c3e-9d2b-1234567890ab', '1234567890123456', '{"a":NaN}']) assert.ok(B.privacyProblem(bad), bad);
});

test('a missing required source publishes nothing', async (t) => {
  const dir = makeTmpDir(t, 'ceo-'); fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify({ shows: SHOWS })); const f = fixture();
  const ok = { ...S, gatherUsers: async () => ({ users: f.users, ownerIds: [] }), gatherOrders: async () => f.orders, gatherSite: async () => f.site, runQueries: async (q) => (q.soFar ? { soFar: span(9, (p) => [p, 100, 8]) } : q.days ? { days: [], counts: [], launch: [], cold: [] } : f.funnel), gatherScores: async () => ({}) };
  for (const k of ['gatherSearch', 'gatherEmailClicks', 'gatherSocial', 'gatherSubscribers', 'gatherAppStore']) ok[k] = async () => { throw new Error('HTTP 500'); };
  const run = (src) => B.build({ now: new Date('2026-12-22T10:23:00Z'), dataDir: dir, src, log: () => {} });
  const good = await run(ok); const p = JSON.parse(good.text); assert.equal(p.day, '2026-12-22'); assert.equal(p.view.sections.length, 10, 'every optional source down still gives a page');
  await assert.rejects(run({ ...ok, gatherSite: async () => ({ error: 'x' }) }), /required source: website/); await assert.rejects(run({ ...ok, gatherOrders: async () => { throw new Error('no orders'); } }), /required source: orders/);
});

test('an empty answer from a query that always has rows is a failure, not a zero', async () => {
  await assert.rejects(S.runQueries({ taps: 'x' }, { phQuery: async () => ({ results: [] }) }), /query taps came back empty/);
  assert.deepEqual(await S.runQueries({ cold: 'x' }, { phQuery: async () => ({ results: [] }) }), { cold: [] });
});

test('a full page of orders is asked for again in halves, and each order counts once', async () => {
  const calls = []; const full = span(100, (i) => ({ Id: String(i) }));
  const got = await S.gatherOrders('2026-12-01', new Date('2026-12-20T00:00:00Z'), { fetchRange: async (a, b) => { calls.push((b - a) / 864e5); return calls.length === 1 ? full : full.slice(0, 60); } });
  assert.equal(calls.length, 3); assert.equal(got.length, 60);
});

test('a page is named by its show, and a closed production says so', () => {
  const name = V.pageNamer([...SHOWS, { slug: 'dolly-regional', title: 'Dolly', status: 'closed' }]);
  assert.equal(name('/show/wicked'), 'Wicked'); assert.equal(name('/show/dolly-regional'), 'Dolly (closed)'); assert.equal(name('/'), 'Home page'); assert.equal(name('/browse/best-off-broadway-shows'), 'Best Off-Broadway Shows');
});

test('answers cut short by a row limit are refused, except in top lists', async () => {
  const rows = (n) => ({ phQuery: async () => ({ results: span(n, (i) => [i]) }) });
  await assert.rejects(S.runQueries({ taps: 'SELECT x LIMIT 30' }, rows(30)), /query taps came back cut short/);
  assert.equal((await S.runQueries({ taps: 'SELECT x LIMIT 30' }, rows(29))).taps.length, 29);
  assert.equal((await S.runQueries({ showViewers: 'SELECT x LIMIT 30' }, rows(30))).showViewers.length, 30);
  for (const [n, q] of Object.entries(S.funnelQueries(END))) assert.ok(+(/LIMIT (\d+)$/.exec(q) || [0, 99999])[1] <= 50000, `${n} asks for more than PostHog returns`);
  await assert.rejects(S.gatherOrders('2026-12-01', new Date('2026-12-20T00:00:00Z'), { fetchRange: async () => span(100, (i) => ({ Id: String(i) })) }), /incomplete/);
});

test('a shared reader cannot print into the public log, and the console comes back', async () => {
  const seen = []; const real = { log: console.log, error: console.error }; console.log = (x) => seen.push(x); console.error = (x) => seen.push(x);
  try {
    await B.muted(async (log) => { console.error('PostHog API 500: jane@example.com'); console.log('raw'); log('ours'); });
    await assert.rejects(B.muted(async () => { console.error('jane'); throw new Error('x'); })); console.error('after');
  } finally { Object.assign(console, real); }
  assert.deepEqual(seen, ['ours', 'after']);
});

test('an old downloads report is a failed source, and a refused request says its status', async () => {
  const api = (created) => async () => new Response(JSON.stringify({ artifacts: [{ expired: false, created_at: created, archive_download_url: 'https://x' }] }));
  await assert.rejects(S.gatherAppStore({ token: 't', fetchImpl: api('2026-01-01T00:00:00Z') }), /no recent report/);
  await assert.rejects(S.gatherAppStore({ token: 't', fetchImpl: async () => new Response('{}', { status: 403 }) }), /HTTP 403/);
});

test('email clicks stop at 30 days instead of reading every email ever sent', async () => {
  let calls = 0; const at = (days) => new Date(Date.now() - days * 864e5).toISOString();
  const page = () => { calls++; const d = calls === 1 ? 1 : 40; return new Response(JSON.stringify({ has_more: true, data: span(100, (i) => ({ id: `${calls}-${i}`, created_at: at(d), subject: `s${calls}`, last_event: i ? 'delivered' : 'clicked' })) })); };
  const got = await S.gatherEmailClicks({ env: { RESEND_API_KEY: 'k' }, sleep: async () => {}, fetchImpl: async () => page() }); assert.equal(calls, 2); assert.equal(got[0].clicked, 1);
});

test('New York midnight in winter and summer', () => { assert.equal(D.nyMidnight('2026-12-21'), '2026-12-21T05:00:00Z'); assert.equal(D.nyMidnight('2026-07-06'), '2026-07-06T04:00:00Z'); assert.equal(D.nyMidnight('2027-03-14'), '2027-03-14T05:00:00Z'); assert.equal(D.nyMidnight('2027-03-15'), '2027-03-15T04:00:00Z'); });

test('a month with both kinds of commission is split, not labelled by the bigger half', () => {
  const list = [order(1, 1, { Payout: '60.00' }), order(2, 1, { Payout: '40.00', State: 'PENDING' })]; const m = M.buildModel(fixture({ orders: list }));
  const months = span(7, (i) => ({ month: `2026-${String(6 + i).padStart(2, '0')}`, cost: 100, overage: 0, scraping: {} }));
  const v = view(m, { money: { fresh: true, asOf: '2026-12-22', data: { months, vendorsLast: [], vendorsNow: [] } } }); assert.doesNotMatch(text(v), /NaN|Infinity|undefined/);
  assert.deepEqual(v.sections.flatMap((s) => s.cards).find((c) => c.id === 'money-pending').blocks[0].rows, [['December', '$40', 'Pending'], ['December', '$60', 'Confirmed']]);
});

test('six months on, the sign-ups chart still shows its weeks', () => {
  const END2 = '2027-06-06'; const f = fixture(); const site = { ...f.site, end: END2 };
  const v = view(M.buildModel({ ...f, end: END2, today: '2027-06-07', site })); const c = v.sections.flatMap((s) => s.cards).find((x) => x.id === 'signups'); assert.equal(c.blocks[0].series[0].d.length, 26);
});
