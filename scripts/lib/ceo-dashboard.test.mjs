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

test('iPhone reports follow merged people through sign-in, including the owner and first-use date', () => {
  const q = S.appQueries(END, ['owner']);
  for (const sql of Object.values(q)) {
    assert.match(sql, /person_id NOT IN \(SELECT person_id FROM events.*user_id\) IN \('owner'\)/);
  }
  for (const sql of [q.days, q.counts, q.launch]) assert.doesNotMatch(sql, /\bdistinct_id\b/);
  // Every "previous event" window in the launch query (BRO-10306) stays per phone.
  assert.equal(q.cold.match(/PARTITION BY distinct_id, properties\.\$device_name, properties\.\$device_id ORDER BY/g)?.length, q.cold.match(/PARTITION BY/g).length);
  assert.match(q.days, /DISTINCT person_id AS id.*JOIN \(SELECT person_id AS id.*GROUP BY person_id/);
  assert.match(q.counts, /count\(DISTINCT person_id\)/);
  assert.doesNotMatch(S.appQueries(END, []).days, /user_id/);
});

test('the Monday brief filters the owner on both queries and counts stars like the dashboard', async () => {
  const queries = [];
  const { gatherApp } = require('./weekly-brief-gather');
  await gatherApp({ start: iso(6), end: END }, {
    phQuery: async sql => { queries.push(sql); return { results: [] }; },
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(queries.length, 2);
  for (const sql of queries) {
    // The app and website can have different PostHog people but share a sign-in.
    assert.match(sql, /person_id NOT IN \(SELECT person_id FROM events\s+WHERE properties\.\$lib='posthog-react-native'/);
    assert.match(sql, /user_id\) IN \(SELECT toString\(properties\.user_id\).*?'is_owner'.*?= 'true'/s);
    assert.equal(sql.match(/length\(toString\(properties\.user_id\)\) >= 20/g)?.length, 2);
  }
  for (const sql of [S.appQueries(END, []).counts, S.funnelQueries(END).actions, queries[0]]) {
    assert.match(sql, /toFloat\(properties\.rating\)\s*>=\s*0\.5/);
    assert.doesNotMatch(sql, /post_rating_sheet_action/);
  }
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
  const run = (src) => B.build({ now: new Date('2026-12-22T10:23:00Z'), dataDir: dir, auditDir: dir, src, log: () => {} });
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

// The dashboard is the only output. Never add estimates to receipt totals
// or return the private run IDs, model responses or review content.
function meterFixture(t) {
  const data = makeTmpDir(t, 'dashboard-usage-');
  const put = (key, obj, rows, folder = '2026-12') => {
    const root = path.join(data, 'analytics', 'show-takes', folder);
    fs.mkdirSync(root, { recursive: true });
    if (obj) fs.writeFileSync(path.join(root, key + '.json'), JSON.stringify(obj));
    if (rows) fs.writeFileSync(path.join(root, key + '.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  };
  const log = (run = '123', opts = {}) => ({
    run, attempt: '1', recordedAt: '2026-12-18T16:00:00Z', complete: true, mode: 'observe', model: 'fixture-model',
    usage: { calls: 2, metered: 2, inTok: 100, outTok: 48 }, unmeteredAttempts: 0, made: 1, failed: 0,
    decisions: { critic: { matched: 1, skipped: 0 }, audience: { matched: 0, skipped: 0 } },
    ...opts,
  });
  const price = (runId = '123', opts = {}) => ({
    ts: '2026-12-18T16:00:00Z', runId, provider: 'openai', kind: 'api', script: 'scripts/generate-show-takes.js', model: 'fixture-model',
    calls: 2, unknownCalls: 0, inputTokens: 100, outputTokens: 48, costUsd: 0.8, ...opts,
  });
  return { data, put, log, price };
}

test('private usage reconciles provider rows and counts observation separately from reuse', async t => {
  const { data, put, log, price } = meterFixture(t);
  const { readTakesUsage } = require('./ceo-dashboard/show-takes-usage');
  assert.equal(readTakesUsage(data, '2026-12-21'), null);
  const part = { calls: 1, inputTokens: 50, outputTokens: 24, costUsd: 0.4 };
  put('123-1', log(), [price('123', part), price('123', part)]);
  put('123-2', log('123', { attempt: '2', mode: 'reuse', made: 0,
    usage: { calls: 0, metered: 0, inTok: 0, outTok: 0 },
    decisions: { critic: { matched: 1, skipped: 1 }, audience: { matched: 2, skipped: 2 } } }));
  const summary = readTakesUsage(data, '2026-12-21');
  assert.deepEqual(summary, { from: '2026-12-15', to: '2026-12-21', days: 1, jobs: 2, priced: 2, calls: 2, made: 1,
    matched: 1, skipped: 3, failed: 0, gaps: 0, usd: 0.8 });
  const m = M.buildModel(fixture());
  const page = args => V.buildView({ m, aux: {}, scores: {}, shows: SHOWS, updated: '2026-12-22T12:00:00Z', ...args });
  const before = page({});
  const after = page({ takes: summary });
  const money = after.sections.find(s => s.id === 'money');
  const card = money.cards.find(c => c.id === 'money-takes');
  assert.match(text(card), /\$0\.80/);
  assert.match(text(card), /Reused/);
  assert.match(text(card), /Matching lists selected for refresh/);
  assert.doesNotMatch(text(card), /123|saved \$|\.js/);
  money.cards = money.cards.filter(c => c.id !== 'money-takes');
  assert.deepEqual(after, before, 'neither receipts nor any other figures change');
  // Run the actual build with the ordinary inputs stubbed. It must not put
  // any private raw values in either the view or the carry-forward cache.
  const f = fixture();
  fs.writeFileSync(path.join(data, 'shows.json'), JSON.stringify({ shows: SHOWS }));
  const src = { ...S, gatherUsers: async () => ({ users: f.users, ownerIds: [] }),
    gatherOrders: async () => f.orders, gatherSite: async () => f.site,
    runQueries: async q => q.soFar ? { soFar: [] } : f.funnel };
  for (const k of ['gatherSearch', 'gatherEmailClicks', 'gatherSocial', 'gatherSubscribers', 'gatherAppStore']) {
    src[k] = async () => { throw new Error('HTTP 500'); };
  }
  const full = await B.build({ now: new Date('2026-12-22T10:00:00Z'), dataDir: data, auditDir: data, src, log: () => {} });
  assert.match(full.text, /money-takes/);
  assert.doesNotMatch(full.text, /"runId"|"usage"|"decisions"|"attempt"|generate-show-takes/);
});

test('empty reporting folders and non-report files do not imply free usage', t => {
  const { data, put } = meterFixture(t);
  put('not-a-run', { malformed: true }, []);
  assert.equal(require('./ceo-dashboard/show-takes-usage').readTakesUsage(data, '2026-12-21'), null);
  for (const invalid of ['2026-02-30', '../2026-12', undefined]) {
    assert.equal(require('./ceo-dashboard/show-takes-usage').readTakesUsage(data, invalid), null);
  }
});

test('unknown price, orphan, canceled run, duplicate meter or token mismatch never becomes a zero bill', t => {
  const { readTakesUsage } = require('./ceo-dashboard/show-takes-usage');
  for (const mode of ['unpriced', 'partial', 'missing', 'orphan', 'duplicate', 'wrong ID', 'drift', 'missing call',
    'wrong model', 'no usage', 'bad decisions', 'wrong date', 'no date', 'negative', 'in flight', 'duplicate month']) {
    const { data, put, log, price } = meterFixture(t);
    const manifest = log();
    let rows = [price()];
    if (mode === 'unpriced') rows[0].costUsd = null;
    if (mode === 'partial') manifest.complete = false;
    if (mode === 'missing') rows = undefined;
    if (mode === 'duplicate') rows.push(price());
    if (mode === 'wrong ID') rows[0].runId = '456';
    if (mode === 'drift') rows[0].inputTokens++;
    if (mode === 'missing call') { manifest.usage.metered--; manifest.unmeteredAttempts++; }
    if (mode === 'wrong model') rows[0].model = 'other';
    if (mode === 'no usage') delete manifest.usage;
    if (mode === 'bad decisions') manifest.decisions.critic.matched = 20;
    if (mode === 'wrong date') rows[0].ts = '2026-09-21T12:02:00Z';
    if (mode === 'no date') rows[0].ts = null;
    if (mode === 'negative') rows[0].costUsd = -0.01;
    if (mode === 'in flight') manifest.inFlight = 1;
    put('123-1', mode === 'orphan' ? null : manifest, rows);
    if (mode === 'duplicate month') {
      const ts = '2026-12-31T04:59:59Z';
      put('123-1', log('123', { recordedAt: ts }), [price('123', { ts })]);
      put('123-1', log('123', { recordedAt: ts }), null, '2027-01');
    }
    const summary = readTakesUsage(data, mode === 'duplicate month' ? '2026-12-31' : '2026-12-21');
    assert.equal(summary.gaps, 1, mode);
    assert.equal(summary.usd, null, mode);
    assert.equal(summary.priced, 0, mode);
    assert.equal(summary.calls, 0, mode);
    assert.equal(summary.matched, 0, mode);
    const view = V.buildView({ m: M.buildModel(fixture()), aux: {}, scores: {}, shows: SHOWS,
      updated: '2026-12-22T12:00:00Z', takes: summary });
    const card = view.sections.find(s => s.id === 'money').cards.find(c => c.id === 'money-takes');
    assert.match(text(card), /cost is unknown/i);
    assert.doesNotMatch(text(card), /\$0|estimated usage for 0/i);
  }
});

test('meter accepts only the requested model or its dated snapshot within the job and final flush', t => {
  const { readTakesUsage } = require('./ceo-dashboard/show-takes-usage');
  const alias = 'fixture-model';
  const snapshot = alias + '-2026-02-28';
  for (const [requested, resolved, ts, valid] of [
    [alias, snapshot, '16:00:00.001', true],
    [alias, alias, '16:00:30.000', true],
    [snapshot, snapshot, '15:40:00.000', true],
    [alias, snapshot, '16:00:30.001', false],
    [alias, alias, '15:39:59.999', false],
    [alias, alias + '-2026-02-29', '16:00:00', false],
    [alias, alias + '-mini-2026-02-28', '16:00:00', false],
    [snapshot, alias + '-2026-03-01', '16:00:00', false],
    [snapshot, snapshot + '-2026-03-01', '16:00:00', false],
    [alias, null, '16:00:00', false],
  ]) {
    const { data, put, log, price } = meterFixture(t);
    put('123-1', log('123', { model: requested }), [price('123', { model: resolved, ts: '2026-12-18T' + ts + 'Z' })]);
    const summary = readTakesUsage(data, '2026-12-21');
    assert.equal(summary.usd, valid ? 0.8 : null, [requested, resolved, ts].join(' '));
    assert.equal(summary.gaps, valid ? 0 : 1);
  }
});

test('report uses complete New York days across UTC month changes and excludes older runs', t => {
  const { readTakesUsage } = require('./ceo-dashboard/show-takes-usage');
  const { data, put, log, price } = meterFixture(t);
  for (const [key, ts] of [['1', '2026-12-25T04:59:59Z'], ['2', '2026-12-25T05:00:00Z'],
    ['3', '2027-01-01T04:59:59Z'], ['4', '2027-01-01T05:00:00Z']]) {
    put(key + '-1', log(key, { recordedAt: ts }), [price(key, { ts })], ts.slice(0, 7));
  }
  // Shell starts in December, process reports in January.
  put('5-1', null, [price('5', { ts: '2027-01-01T00:00:04Z' })]);
  put('5-1', log('5', { recordedAt: '2027-01-01T00:00:04Z' }), null, '2027-01');
  const summary = readTakesUsage(data, '2026-12-31');
  assert.equal(summary.jobs, 3);
  assert.equal(summary.days, 2);
  assert.equal(summary.gaps, 0);
  assert.equal(summary.usd, 2.4);
});

test('private dashboard counts linked usage once and distinguishes incomplete readings from zero', t => {
  const { sessionCoverage, readSessionCoverage } = require('./ceo-dashboard/session-coverage');
  const id = n => 'session_' + String(n).padStart(24, 'A');
  const changes = (i, n, date = END) => ({ sha: String(i).padStart(40, 'a'), landedDay: date,
    source: 'cloud', session: n == null ? null : 'https://claude.ai/code/' + id(n) });
  const price = (n, costUsd, date = END) => ({ session: id(n), costUsd, date, model: 'opus', cards: ['BRO-11111'], origin: 'private-string' });
  const lines = values => values.map(v => JSON.stringify(v)).join('\n');
  const merges = lines([
    changes(1, 1), changes(2, 1, iso(6)), changes(1, 1), changes(3, 2), changes(4, 3),
    changes(5, 4), changes(6, null), changes(7, 5, iso(7)), changes(8, 6, iso(-1)),
    { ...changes(9, 7), source: 'mac' }, { marker: 'audit-ran', auditDay: iso(-1) },
  ]);
  const prices = lines([
    price(1, 4, iso(7)), price(1, 9, iso(6)), price(1, 10, iso(2)), price(1, 9, iso(2)),
    price(1, 150, iso(-1)), price(2, 0), price(3, 32, iso(7)), price(4, 44, iso(-1)), price(7, 40),
  ]);
  const actual = sessionCoverage(merges, prices, END);
  assert.deepEqual(actual, { from: '2026-12-14', to: '2026-12-20', sessions: 4, priced: 2, changes: 6,
    unlinked: 1, never: 1, older: 2, daysWithAudit: 1, usd: 6 });
  const dir = makeTmpDir(t, 'coverage-');
  const write = (changeRows, ledger) => {
    fs.writeFileSync(path.join(dir, 'landed-change-proof.jsonl'), changeRows);
    fs.writeFileSync(path.join(dir, 'claude-session-cost.jsonl'), ledger);
    return readSessionCoverage(dir, END);
  };
  assert.equal(readSessionCoverage(dir, END).unavailable, true);
  assert.equal(write(merges, '').usd, null);
  assert.equal(write(merges, lines([price(2, 0)])).usd, 0);
  assert.deepEqual(write(merges, prices), actual);
  const link = path.join(makeTmpDir(t, 'dashboard-link-'), 'audit');
  fs.symlinkSync(dir, link, 'dir');
  assert.deepEqual(readSessionCoverage(link, END), { unavailable: true });
  assert.equal(write(merges, lines([price(1, 1, iso(7)), price(1, 3, iso(6)), price(1, 4, END), price(1, 10, iso(-1))])).usd, 3);
  assert.deepEqual(write(merges + '\n' + lines([changes(1, 2)]), prices), { unavailable: true, conflict: true });
  assert.deepEqual(write(merges, prices + '\n{"private":"not complete"'), { unavailable: true });
  assert.deepEqual(write(merges, lines([price(1, 23, '2026-02-30')])), { unavailable: true });
  const m = M.buildModel(fixture());
  const page = args => V.buildView({ m, aux: {}, scores: {}, shows: SHOWS, updated: '2026-12-22T12:00:00Z', ...args });
  const before = page({});
  const after = page({ coverage: actual });
  const money = after.sections.find(s => s.id === 'money');
  const card = money.cards.find(c => c.id === 'money-sessions');
  assert.match(text(card), /2 of 4/);
  assert.match(text(card), /\$6\.00/);
  assert.match(text(card), /Credit purchases stay separate/);
  assert.doesNotMatch(text(after), /session_|claude\.ai|private-string|BRO-11111|aaaaaaa/);
  money.cards = money.cards.filter(c => c.id !== 'money-sessions');
  assert.deepEqual(before, after);
});

test('private traffic check compares like weekdays, requires two days and withholds groups with ticket interest', async () => {
  const { trafficQuery, trafficWatch, readTrafficWatch } = require('./ceo-dashboard/traffic-watch');
  const daily = () => span(35, i => [D.addDays(END, i - 34), 2000, 2000, 0, 0, 0, 240]);
  const flag = (rows, i, count = 100) => { rows[i][3] = count; rows[i][4] = 60; };
  const rows = daily(); flag(rows, 31);
  assert.equal(trafficWatch(rows, END).latest, null);
  flag(rows, 33);
  assert.equal(trafficWatch(rows, END).latest, null, 'separated spikes');
  flag(rows, 32);
  rows[34][5] = 150;
  const result = trafficWatch(rows, END);
  assert.deepEqual(result, { from: iso(6), to: END, latest: { from: iso(3), to: iso(1) },
    checked: 7, total: 14000, measured: 14000, flagged: 300, spread: 60, withheld: 150 });
  const gap = structuredClone(rows); gap[32][6] = 0;
  assert.equal(trafficWatch(gap, END).checked, 6);
  assert.equal(trafficWatch(gap, END).flagged, 200);
  assert.equal(trafficWatch(gap, END).latest, null);
  const historic = structuredClone(rows); historic[4][2] = 850;
  assert.deepEqual(trafficWatch(historic, END), result);
  historic[11][2] = 850;
  assert.equal(trafficWatch(historic, END).latest, null, 'only two previous weekdays with enough detail');
  for (const i of [4, 11, 18]) flag(rows, i);
  assert.equal(trafficWatch(rows, END).latest, null, 'normal for this weekday');
  const sql = trafficQuery(END);
  assert.match(sql, /America\/New_York/);
  assert.match(sql, /2026-11-16 00:00:00/);
  assert.match(sql, /2026-12-21 00:00:00/);
  assert.match(sql, /LIMIT 36$/);
  assert.match(sql, /visits>=75/);
  assert.match(sql, /routes>=30/);
  assert.match(sql, /pattern AND active=0/);
  assert.match(sql, /ticket_click' AND domain\(properties\.\$current_url\)/);
  assert.match(sql, /PARTITION BY distinct_id, dt/);
  assert.match(sql, /properties\.is_owner/);
  assert.doesNotMatch(sql.split('FROM')[0], /user_agent|session_id|os|width|route,|distinct_id/);
  assert.throws(() => trafficQuery("2027-02-26'"), /invalid/);
  assert.deepEqual(await readTrafficWatch(END, async () => { throw new Error('provider returned sensitive information'); }), { unavailable: true });
  assert.deepEqual(await readTrafficWatch(END, async () => ({ watch: rows })), trafficWatch(rows, END));
  const withRunner = results => readTrafficWatch(END, queries =>
    S.runQueries(queries, { phQuery: async () => ({ results }) }));
  assert.deepEqual(await withRunner(rows), trafficWatch(rows, END));
  assert.deepEqual(await withRunner([...rows, rows[0]]), { unavailable: true });
  for (const invalid of [undefined, null, { watch: null }, { watch: { results: rows } },
    { watch: rows.map(r => ({ date: r[0] })) }]) {
    assert.deepEqual(await readTrafficWatch(END, async () => invalid), { unavailable: true });
  }
  for (const end of ['2026-03-09', '2026-11-02']) {
    const dates = rows.map((r, i) => [D.addDays(end, i - 34), ...r.slice(1)]);
    const query = input => S.runQueries(input, { phQuery: async () => ({ results: dates }) });
    assert.equal((await readTrafficWatch(end, query)).checked, 7);
    dates[32][0] = dates[31][0];
    assert.deepEqual(await readTrafficWatch(end, query), { unavailable: true });
  }
  for (const damage of [
    a => a.pop(), a => a.push(a[34]), a => { a[3] = a[2]; }, a => { a[5][1] = 'bad'; },
    a => a.slice(-3).forEach(row => { row[6] = 0; }), a => { a[32][3] = 74; },
    a => { a[33][4] = 29; }, a => a[0].push('secret'), a => a.forEach(row => { row[1] = row[2] = 400; }),
  ]) {
    const bad = structuredClone(rows); damage(bad);
    assert.deepEqual(trafficWatch(bad, END), { unavailable: true });
  }
  const m = M.buildModel(fixture());
  const page = watch => V.buildView({ m, aux: {}, scores: {}, shows: SHOWS, updated: '2026-12-22T12:00:00Z', watch });
  const baseline = page();
  const after = page({ ...result, user_agent: 'secret', estimateRevenue: 123456.7 });
  const traffic = after.sections.find(s => s.id === 'traffic');
  const report = traffic.cards.find(c => c.id === 'traffic-watch');
  assert.match(text(report), /Check hosting logs/);
  assert.match(text(report), /blocks nobody/);
  assert.doesNotMatch(text(report), /123456|secret|revenue|user_agent|distinct_id|\$/);
  traffic.cards = traffic.cards.filter(c => c !== report);
  assert.deepEqual(after, baseline, 'all other metrics and wording are unchanged');
  assert.match(text(page({ unavailable: true })), /No comparison/);
});

// ---- last week's costs and social, from the same reports as the emails
const O = require('./ceo-dashboard/owner-reports'); const allCards = (v) => v.sections.flatMap((s) => s.cards); const plain = (x) => JSON.parse(JSON.stringify(x));
const bill = (date, over = {}) => ({ date, vendor: 'Host', vendorKey: 'host', kind: 'usage', amountUsd: 100, amountBusiness: 100, category: 'hosting', ...over });
const costWeek = () => plain(O.costWeekModel({ end: END, reviewQueue: [], providerDaily: span(63, (i) => ({ day: iso(i), providers: { brightdata: { cost: i < 7 ? 50 : 2, serpReqs: 1, unlockerReqs: 1 } } })), expenses: [...span(9, (w) => bill(iso(7 * w + 2))), bill(iso(1), { vendor: 'Anthropic (API)', vendorKey: 'anthropic', kind: 'usage-recharge', amountUsd: 900, amountBusiness: 900 })] }));

test('last week’s costs match the cost email, leave out Anthropic overage, and flag a scraping spike', () => {
  const d = costWeek(); assert.equal(d.total, 100); assert.equal(d.overage.week, 900); assert.equal(d.weeks.length, 9);
  const v = view(M.buildModel(fixture()), { costWeek: { data: d, fresh: true, asOf: '2026-12-22' } }); const get = (id) => allCards(v).find((c) => c.id === id);
  assert.match(text(get('cost-week')), /Anthropic overage, left out above: \$900/); assert.match(text(get('scraping-week')), /Above usual/); assert.match(text(get('cost-flags')), /Bright Data/); assert.doesNotMatch(text(get('cost-flags')), /this week/);
  assert.doesNotMatch(text(v), /NaN|Infinity|undefined/);
  const old = view(M.buildModel(fixture()), { costWeek: { data: d, fresh: false, asOf: '2026-12-18' } }); assert.match(allCards(old).find((c) => c.id === 'cost-week').stale, /December 18/);
  assert.ok(allCards(view(M.buildModel(fixture()), { costWeek: { data: null, fresh: false } })).some((c) => c.id === 'cost-week'), 'a source that never answered still shows its card');
});

test('the social report takes its own section, a silent week is never normal, and an old report says so', () => {
  const { buildChannelsReport } = require('./social-channels-report'); const now = Date.parse('2026-12-22T14:00:00Z');
  const posts = span(8, (w) => span(4, (i) => ({ id: `${w}-${i}`, service: 'twitter', lane: 'score', title: 'A post', link: 'https://x.com/a/status/1234567890123456789', sentAt: `${iso(7 * w + 9)}T12:00:00Z`, metrics: [{ type: 'impressions', value: 100 }] }))).flat();
  const d = plain(O.socialModel(buildChannelsReport({ posts, now }).report)); assert.equal(B.privacyProblem(text(d)), null, 'post links stay out');
  const v = view(M.buildModel(fixture()), { socialWeek: { data: d, fresh: true, asOf: END } }); const week = allCards(v).find((c) => c.id === 'social-week');
  assert.match(week.sub, /^No automatic posts went out/); assert.match(text(week), /No posts/); assert.equal(week.stale, undefined);
  assert.ok(!allCards(v).some((c) => c.id === 'social'), 'the simple card gives way'); assert.doesNotMatch(text(v), /NaN|Infinity|undefined/);
  assert.match(O.socialSection(d, '2026-12-27').cards[0].stale, /week of December 14/);
});

test('a new receipt or social report makes a page out of date, and a bad or old report never stops the build', async (t) => {
  const dir = makeTmpDir(t, 'ceo-'); const f = fixture(); const put = (n, d) => { fs.mkdirSync(path.dirname(path.join(dir, n)), { recursive: true }); fs.writeFileSync(path.join(dir, n), JSON.stringify(d)); };
  put('shows.json', { shows: SHOWS });
  const src = { ...S, gatherUsers: async () => ({ users: f.users, ownerIds: [] }), gatherOrders: async () => f.orders, gatherSite: async () => f.site, runQueries: async (q) => (q.soFar ? { soFar: [] } : f.funnel), gatherScores: async () => ({}) };
  for (const k of ['gatherSearch', 'gatherEmailClicks', 'gatherSocial', 'gatherSubscribers', 'gatherAppStore']) src[k] = async () => { throw new Error('HTTP 500'); };
  const at = async (day) => JSON.parse((await B.build({ now: new Date(`${day}T12:00:00Z`), dataDir: dir, auditDir: dir, src, log: () => {} })).text);
  const page = { ...(await at('2026-12-22')), cache: {} }; const today = '2026-12-22';
  assert.equal(B.isCurrent(page, dir, today), true);
  put('data/finances/expense-ledger.json', [{ date: '2026-12-21', amount: 5 }]); assert.equal(B.isCurrent(page, dir, today), false, 'a new receipt');
  fs.rmSync(path.join(dir, 'data'), { recursive: true }); assert.equal(B.isCurrent(page, dir, today), true);
  put('analytics/social-history.json', { lastReport: { week: '2026-12-14' } }); assert.equal(B.isCurrent(page, dir, today), false, 'a new social report');
  const broken = await at('2026-12-22'); assert.equal(broken.view.sections.some((s) => s.id === 'social'), false); assert.equal(broken.cache.socialWeek.since, today, 'a report it cannot read is counted as failing');
  for (const bad of [{}, { week: 7 }, { ...require('./social-channels-report').buildChannelsReport({ posts: [], now: Date.parse('2026-12-22T14:00:00Z') }).report, funnel: [{ group: 'posts' }] }]) { put('analytics/social-history.json', { lastReport: bad }); const p = await at('2026-12-22'); assert.equal(p.view.sections.some((s) => s.id === 'social'), false); }
  put('analytics/social-history.json', { lastReport: { week: '2026-12-07' } }); assert.ok((await at('2026-12-23')).cache.socialWeek.since);
  put('analytics/social-history.json', { lastReport: { week: '2026-11-30' } }); assert.equal((await at('2026-12-23')).cache.socialWeek, undefined, 'an old report gives way to the daily card');
});

test('a kept social report the page cannot draw gives way to the daily social card', () => {
  const daily = { data: { X: { views: span(8, () => 10), posts: span(8, () => 1), likes: span(8, () => 2) } }, fresh: true, asOf: END };
  for (const bad of [{ funnel: [{}] }, {}, { week: '2026-12-14' }]) {
    const v = view(M.buildModel(fixture()), { socialWeek: { data: bad, fresh: false, asOf: '2026-12-15' }, social: daily });
    assert.equal(v.sections.some((s) => s.id === 'social'), false); assert.ok(allCards(v).some((c) => c.id === 'social'), 'the daily card is back');
  }
});

test('the Google pages idea and table say when a page was already changed, and name the ones to wait on (BRO-10177)', () => {
  const m = M.buildModel(fixture()); const base = { end: END, weeks: span(26, (i) => ({ end: iso(7 * (25 - i)), clicks: 100, position: 9 })) };
  const data = { ...base, under: [{ path: '/show/wicked', clicks: 5, usual: 300, shown: 9000, changedOn: '2026-12-01', since: '2026-12-04' }], early: [{ path: '/show/a', changedOn: '2026-12-18', judgeOn: '2027-01-06' }], unsure: [{ path: '/show/b', judgeOn: null }] };
  const text = JSON.stringify(view(m, { search: { data, fresh: true, asOf: '2026-12-22' } }));
  assert.match(text, /counted since December 4\. What Google shows for it already changed on December 1, and that was not enough/);
  assert.match(text, /Already changed, too early to judge: /); assert.match(text, /Not judged, because we have not watched them long enough/);
});
