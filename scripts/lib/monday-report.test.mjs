import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { trackingNote, buildMondayReport, countChange, assertClean } = require('./monday-report.js');
const { shapeSite, siteQueries, gatherSite, nyDay } = require('./monday-report-gather.js');
const { gatherTicketWeeks, buildBriefData } = require('./weekly-brief-gather.js');

const week = { start: '2026-12-14', end: '2026-12-20' };
const byWeek = (o) => Object.entries(o).flatMap(([name, w]) => w.map((v, i) => [25 - i, name, v]));
// Rows as PostHog returned them for the week of Dec 14-20 2026 (day 353 = Dec 20).
const rows = {
  roll: [[325, 20910, 19334, 349, 716, 511, 1010, 644], [353, 20370, 18617, 542, 725, 486, 1576, 685]],
  cohorts: [[0, 9000, 1, 1, 0], [1, 19094, 1072, 1558, 273], [2, 16424, 891, 1326, 404]],
  comeback: [['Google', 16939, 1381], ['Email', 233, 73], ['AI', 27, 2]],
  weeks: [[0, 5337, 6911, 19870, 860], [1, 6135, 8186, 24642, 900], [2, 5602, 7119, 18751, 850], [3, 4989, 6300, 16124, 830], [4, 5139, 6779, 18923, 840], [5, 6208, 7933, 22066, 860], [6, 5667, 7084, 17724, 800], [7, 5672, 7173, 18415, 780], [8, 5172, 6690, 17048, 700]],
  months: [['2026-03-01', 4847], ['2026-11-01', 21768], ['2026-12-01', 15172]],
  sources: [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((k) => [[k, 'Google', [2434, 2860, 2600, 2199, 2204, 2878, 3121, 2836, 2926][k]], [k, 'AI', [25, 34, 17, 8, 1, 2, 7, 7, 3][k]]]),
  // 26 real weeks, newest last: UK swings, Canada steps up, India steps up because of one person.
  countries: byWeek({ US: [2214, 2181, 2505, 2401, 3110, 2535, 2421, 2397, 2119, 2171, 1813, 1884, 2748, 2684, 3370, 3801, 4378, 5296, 5744, 5650, 6393, 5552, 4818, 5486, 6634, 5375], GB: [614, 611, 311, 262, 549, 453, 330, 295, 370, 405, 403, 458, 440, 975, 803, 1252, 1145, 724, 744, 776, 817, 658, 750, 831, 718, 814], CA: [43, 54, 60, 62, 103, 74, 78, 76, 70, 73, 44, 62, 86, 83, 94, 91, 110, 100, 122, 99, 135, 122, 170, 199, 204, 190], IN: [6, 6, 6, 3, 4, 7, 3, 9, 3, 6, 13, 3, 7, 4, 5, 45, 37, 33, 29, 14, 24, 34, 31, 106, 90, 30] }),
  devices: byWeek({ Mobile: Array(26).fill(3000), Desktop: Array(26).fill(2500) }),
  sections: byWeek({ 'Show pages': Array(26).fill(9000), 'Home page': Array(26).fill(3000) }),
  pages: [['/', 12851, 17749, ...Array(12).fill(2000)]],
  accountWeeks: [[346, 84, 62], [353, 56, 61]], account28: [[167, 295, 60, 230, 5, 30.5]],
};
const WHY = {
  'countries:CA': { now: 763, before: 434, people: 579, topGain: 40, topNow: 43, pages: [['/show/dirty-dancing-tour-2026', 60, 0.5], ['/', 108, 53], ['/show/13-going-on-30', 41, 0.5]] },
  'countries:IN': { now: 257, before: 113, people: 78, topGain: 118, topNow: 118, pages: [['/show/inter-alia', 96, 0]] },
};
const site = () => Object.assign(shapeSite(JSON.parse(JSON.stringify(rows)), week.end), { why: WHY });
const tickets = { weeks: [25, 19, 23, 35, 23, 36, 27, 21, 57], payWeeks: [135, 142, 225, 343, 195, 228, 227, 131, 400], months: { '2026-11': 1016, '2026-12': 732 } };
const perDay = (n) => [...Array(90)].map((_, i) => ({ date: new Date(Date.parse(week.end) - i * 864e5).toISOString().slice(0, 10), newAccounts: n }));
const build = (o = {}) => buildMondayReport({ week, site: site(), tickets, app: { users: 14, newUsers: 12, downloads: 22 }, accountTotal: 455, ...o });

test('website comes before the people, with visitors, sources and pages', () => {
  const h = build().html({});
  const at = ['The website', 'Where visits come from', 'Ticket commission', 'What they read', 'Where they are', 'What they use', 'The people', 'Why returning visitors moved', 'Accounts', 'iPhone app'].map((s) => h.indexOf(s));
  assert.ok(at.every((x, i) => x > 0 && (!i || x > at[i - 1])), String(at));
  assert.match(h, /20,370/);
});

test('new plus returning equals visitors, and the returning accounting adds up', () => {
  for (const r of site().roll) {
    const ret = r.stayed + r.wereNew + r.back;
    assert.equal(ret + r.fresh, r.visitors);
    assert.equal(r.before - (r.before - r.stayed) + r.wereNew + r.back, ret);
  }
});

test('"What moved" lists the unusual ticket week and leaves normal swings (Google -9%) out', () => {
  const m = build();
  assert.equal(m.moved.length, 1);
  assert.match(m.moved[0], /Ticket sales up.*57 last week against a usual 26, the highest in 9 weeks/);
  assert.match(m.subject, /5,337 visitors, ticket sales up$/);
});

test('a quiet week says so', () => {
  const m = build({ tickets: { ...tickets, weeks: [25, 19, 23, 35, 23, 36, 27, 21, 26] } });
  assert.deepEqual(m.moved, []);
  assert.match(m.html({}), /No unusual swing in visitors, the main sources or ticket sales\./);
});

test('small counts show the old number, not a percentage', () => {
  assert.equal(countChange(84, 17), 'was 17');
  assert.equal(countChange(10093, 11039), '−9%');
});

test('the month in progress is marked, a finished month is not', () => {
  const m = build();
  assert.deepEqual(m.charts.visitors.config.data.labels, ['Nov', 'Dec*']);
  assert.match(m.html({}), /\*Dec 1–20 only/);
  const s = site(); s.end = '2027-01-31';
  const j = buildMondayReport({ week: { start: '2027-01-25', end: '2027-01-31' }, site: { ...s, months: [{ month: '2027-01', visitors: 9 }] }, tickets });
  assert.deepEqual(j.charts.visitors.config.data.labels, ['Jan']);
});

test('a chart that failed to render leaves no broken image, and missing sources are named', () => {
  const h = build({ tickets: { error: 'timeout' }, search: { error: 'no key' }, app: { error: 'down' } }).html({});
  assert.doesNotMatch(h, /<img/);
  for (const re of [/Ticket sales did not load.*timeout/, /Google search clicks did not load.*no key/, /App numbers did not load.*down/]) assert.match(h, re);
});

test('one failed website query means no website section at all, never a partial one', async () => {
  let n = 0;
  const r = await gatherSite(week, { realWhere: '1=1', phQuery: async () => { if (++n === 4) throw new Error('boom'); return { results: [[1]] }; } });
  assert.match(r.error, /boom/);
  assert.throws(() => build({ site: r }), /boom/);
});

test('every website query counts New York days up to the Sunday', () => {
  const q = siteQueries('2026-12-20', 'REAL=1');
  for (const [k, sql] of Object.entries(q)) {
    assert.match(sql, /America\/New_York/, k);
    assert.match(sql, /<=toDate\('2026-12-20'\)/, k);
    assert.match(sql, /REAL=1/, k);
    assert.doesNotMatch(sql, /toDate\(timestamp\)/, `${k} uses a UTC day`);
  }
});

test('a Sunday-evening New York ticket sale belongs to that week, not the next (UTC) one', async () => {
  assert.equal(nyDay('2026-12-21T02:30:00Z'), '2026-12-20');
  const sale = { Id: '1', EventDate: '2026-12-21T02:30:00Z', Payout: '5' };
  const monday = { Id: '2', EventDate: '2026-12-21T15:00:00Z', Payout: '7' };
  const r = await gatherTicketWeeks(week, { fetchRange: async (a, b) => [sale, monday].filter((x) => Date.parse(x.EventDate) >= +a && Date.parse(x.EventDate) < +b) });
  assert.equal(r.weeks.at(-1), 1);
  assert.equal(r.payWeeks.at(-1), 5);
  assert.equal(r.months['2026-12'], 5);
});

test('week 0 is the newest week, at the end of every series', () => {
  const s = site();
  assert.equal(s.weeks.at(-1).visitors, 5337);
  assert.equal(s.weeks.length, 26);
  assert.equal(s.weeks.at(-9).visitors, 5172);
  assert.equal(s.sources.Google.at(-1), 2434);
  assert.equal(s.sources.Google.at(-9), 2926);
  assert.equal(s.sourceEnds.at(-1), '2026-12-20');
  assert.deepEqual([s.cohorts[0].from, s.cohorts[0].to], ['2026-10-26', '2026-11-22']);
});

test('older weeks are not judged with evidence from later weeks', () => {
  const q = siteQueries('2026-12-20', '1=1');
  for (const k of ['weeks', 'sources', 'countries', 'devices', 'sections', 'pages']) assert.match(q[k], /q<=353-7\*intDiv\(353-d,7\)/, k);
  assert.match(q.months, /q<=dateDiff\('day',toDate\('2026-01-01'\),toLastDayOfMonth/);
});

test('a hole in the numbers throws instead of printing NaN, and the email falls back to the older layout', async (t) => {
  assert.throws(() => assertClean('<b>NaN visitors</b>'), /NaN/);
  assert.equal(assertClean('<img alt="null">ok'), '<img alt="null">ok');
  const fs = require('fs'); const path = require('path');
  const { sendTrafficReportEmail } = require('./traffic-report-email.js');
  const dir = require('./tmpdir-for-tests.js').makeTmpDir(t, 'monday-');
  const f = (n, text) => { const p = path.join(dir, n); fs.writeFileSync(p, text); return p; };
  const reportPath = f('r.md', '# Traffic sources — x\n\n## What changed\n\nold layout text\n');
  const broken = { ...site(), roll: [] };
  const keep = { ...process.env }; const realFetch = globalThis.fetch;
  process.env.RESEND_API_KEY = 'x'; process.env.OWNER_EMAIL = 'x@example.com';
  globalThis.fetch = async () => { throw new Error('no network in tests'); };
  try {
    const run = (s) => sendTrafficReportEmail({ reportPath, dryRun: true, extrasPath: f('x.json', JSON.stringify({ builtAt: new Date().toISOString(), week, brief: { tickets, site: s } })) });
    const down = await run({ error: 'website analytics did not load (PostHog took over 4 minutes)' });
    assert.match(down.html, /full visitor report is missing this week.*PostHog took over 4 minutes/);
    const bad = await run(broken);
    assert.match(bad.html, /old layout text/);
    assert.doesNotMatch(bad.html, /The people/);
    const good = await run(site());
    assert.match(good.html, /The people/);
  } finally { process.env = keep; globalThis.fetch = realFetch; }
});

test('shares: a wobble is called normal, a real rise says what drove it, one person is ignored', () => {
  const m = build(); const row = (n) => m.trends.countries.find((t) => t.name === n);
  assert.equal(row('UK').dir, null);
  assert.match(row('UK').wobble, /not a clear change/);
  assert.equal(row('Canada').recent, 'up');
  assert.match(row('Canada').note, /763 visits from 579 people.*dirty-dancing-tour-2026/);
  assert.equal(row('India').label, 'One person');
  assert.ok(m.shifts.some((t) => /Canada/.test(t)));
  assert.ok(!m.shifts.some((t) => /India/.test(t)), 'one person never reaches the top box');
});

test('the email stays under the size where Gmail cuts it off', async () => {
  const { enforceTypeFloor } = require('./email-type-floor.js');
  const s = site();
  s.pages = Array(10).fill(s.pages[0]);
  // Worst case: every row swings enough to carry its "not a clear change" sentence.
  const swing = (v) => [...Array(26)].map((_, i) => (i >= 22 ? v * 1.4 : i % 2 ? v * 1.6 : v * 0.4));
  for (const c of 'ABCDE') s.countries[`A${c}`] = swing(200);
  for (let i = 0; i < 7; i++) s.sections[`Part ${i}`] = swing(500);
  for (const k of ['Direct', 'Other search', 'Social', 'Email', 'Other sites']) s.sources[k] = swing(900);
  const long = { sales: Array(26).fill(30), pay: Array(26).fill(200) };
  const html = enforceTypeFloor(build({ site: s, tickets: { ...tickets, long } }).html({}));
  assert.ok((html.match(/not a clear change/g) || []).length >= 10, 'the fixture carries the long notes');
  assert.ok(Buffer.byteLength(html) < 97000, `${Buffer.byteLength(html)} bytes, Gmail clips at 102,000`);
});

test('a hung PostHog costs the new layout, never the email: the gather gives up on its own', async () => {
  const { gatherSite } = require('./monday-report-gather.js');
  const t0 = Date.now();
  const s = await gatherSite({ end: '2026-12-20' }, { phQuery: () => new Promise(() => {}), realWhere: '1=1', limitMs: 40 });
  assert.match(s.error, /took over/);
  assert.ok(Date.now() - t0 < 2000);
});

test('a source error that says "undefined" is named without losing the layout', () => {
  const m = build({ app: { error: "Cannot read properties of undefined (reading 'x')" } });
  assert.match(assertClean(m.html({})), /App numbers did not load/);
});

test('new accounts come from sign-ups, not from who PostHog first saw', () => {
  const s = site(); const signups = perDay(1);
  s.accountWeeks[s.accountWeeks.length - 1].fresh = 500; // old members seen for the first time
  assert.ok(!build({ site: s, signups }).moved.some((l) => /New accounts/.test(l)));
  assert.ok(!build({ site: s }).moved.some((l) => /New accounts/.test(l)), 'no sign-up data, no claim');
  assert.match(build({ site: s, signups }).html({}), /counting new sign-ups \(28 in that time\)/);
});

test('a real-looking move whose cause could not be checked stays out of the top box', () => {
  const s = site(); s.why = {};
  s.sources = { Google: Array(26).fill(3000), AI: [...Array(22).fill(5), ...Array(4).fill(300)] };
  const m = build({ site: s });
  assert.ok(!m.shifts.some((t) => /ChatGPT/.test(t)));
  assert.match(m.trends.sources.find((t) => /ChatGPT/.test(t.name)).note, /could not check/);
  assert.doesNotMatch(m.html({}), /Everything stayed within its normal movement/);
});

test('ticket sales: every week end is fetched two days past Sunday, and a bad date is an error, not a missing sale', async () => {
  for (const end of ['2026-12-20', '2026-12-27', '2027-01-03', '2027-01-10', '2027-01-17']) {
    let last = 0;
    await gatherTicketWeeks({ start: new Date(Date.parse(end) - 6 * 864e5).toISOString().slice(0, 10), end }, { fetchRange: async (a, b) => { last = Math.max(last, +b); return []; } });
    assert.equal((last - Date.parse(end)) / 864e5, 2, end);
  }
  const bad = await gatherTicketWeeks(week, { fetchRange: async () => [{ Id: '1', EventDate: '', Payout: '5' }] });
  assert.match(bad.error, /unreadable date/);
});

test('growth across a tracking change is checked against Google\'s own click count', () => {
  const s = site(); s.sources.Google = [...Array(17).fill(1000), ...Array(9).fill(2500)];
  const at = [{ date: '2026-10-23' }];
  assert.match(trackingNote(s, { long: s.sources.Google.map((v) => v) }, at), /little difference.*100 visits before and 100 since/);
  assert.match(trackingNote(s, { long: Array(26).fill(1000) }, at), /100 visits before and 250 since\. Part of any rise/);
  assert.match(trackingNote(s, { error: 'x' }, at), /could not check/);
  assert.equal(trackingNote(s, null, [{ date: '2026-03-01' }]), '', 'an old change is out of the picture');
});

test('things the page does by itself never make a visitor', () => {
  const re = new RegExp(siteQueries('2026-12-20', '1=1').weeks.match(/match\(event,'([^']+)'\)/)[1]);
  for (const e of ['$web_vitals', '$exception', 'mezzanine_upstream_unavailable', '$feature_flag_called', 'money_gate_bypassed', 'one_tap_not_displayed', 'sign_in_prompt_shown', 'related_shows_ab_exposed', 'ad_slot_rendered', 'welcome_email_sent', '$experiment_exposure', 'experiment_exposure']) assert.match(e, re);
  for (const e of ['$pageleave', '$autocapture', 'ticket_click', 'search_performed', 'watchlist_add', 'rating_editor_opened']) assert.doesNotMatch(e, re);
});

test('a show called "Voyage Into Infinity" is a name, not a broken number', () => {
  const m = build({ pageName: () => 'Voyage Into Infinity' });
  assert.match(assertClean(m.html({})), /Voyage Into I\u200bnfinity/);
});

test('visits our own social posts bring count as social even when the app hides where they came from', () => {
  const q = siteQueries('2026-12-20', '1=1').sources;
  assert.ok(q.indexOf("='social','Social'") > 0 && q.indexOf("='social','Social'") < q.indexOf("'Direct','Other sites'"));
});

test('small ticket sales are shown as too few to judge, never as normal', () => {
  const m = build({ tickets: { ...tickets, weeks: [12, 14, 13, 16, 12, 15, 14, 13, 57] } }).html({});
  assert.match(m, /Ticket sales: 57, 14 in a usual week\. Too few to judge/);
  assert.doesNotMatch(m, /No unusual swing in [^.]*ticket sales/);
});

test('an outage week draws as an empty bar, not a broken one', () => {
  const s = site(); s.weeks[12] = { visitors: 0, visits: 0, pages: 0, returning: 0 };
  const h = build({ site: s }).html({});
  assert.doesNotMatch(h, /NaNpx/);
  assert.ok(Math.max(...[...h.matchAll(/border-bottom:(\d+)px/g)].map((x) => +x[1])) <= 24);
});

test('a week with nothing recorded still sends the new layout', () => {
  const s = site(); s.weeks[25] = { visitors: 0, visits: 0, pages: 0, returning: 0 };
  assert.match(assertClean(build({ site: s }).html({})), /Pages\/visit/);
});

test('few ticket sales get the old number, not a percentage, and Google clicks name their own dates', () => {
  const h = build({ tickets: { ...tickets, weeks: [10, 12, 9, 11, 10, 14, 11, 10, 20] } }).html({});
  assert.match(h, /Ticket sales<\/td>(?:(?!<\/tr>).)*was 42/);
  const m = build({ search: { weeks: [...Array(8).fill(0).map((_, i) => 2600 + i * 10), 3900], lastFinal: '2026-12-18' } });
  assert.ok(m.moved.some((l) => /3,900 in the 7 days to Dec 18/.test(l)));
});

test('the accounts chart adds up to everyone active that week', () => {
  const s = site(); const i = s.accountWeeks.length - 1;
  const signups = perDay(1);
  const [ret, fresh] = build({ site: s, signups }).charts.accounts.config.data.datasets.map((d) => d.data[i]);
  assert.equal(ret + fresh, s.accountWeeks[i].fresh + s.accountWeeks[i].returning);
});

test('lists and social referrers are sorted the way the attached report names them', () => {
  const q = siteQueries('2026-12-20', '1=1');
  const re = (sql, start) => { const at = sql.indexOf(`'${start}`) + 1; return new RegExp(sql.slice(at, sql.indexOf("'", at)).replace(/\\\\/g, '\\')); };
  const lists = re(q.sections, '^/(browse'); const social = re(q.sources, '(reddit');
  for (const x of ['/browse/x', '/best/musicals', '/best-of-2026', '/lists/x', '/rankings']) assert.match(x, lists);
  for (const x of ['/listings', '/show/best']) assert.doesNotMatch(x, lists);
  for (const x of ['x.com', 't.co', 'youtu.be', 'forum.broadwayworld.com', 'com.twitter.android', 'com.facebook.katana', 'www.reddit.com']) assert.match(x, social);
  for (const x of ['netflix.com', 'www.google.com', 'nytimes.com']) assert.doesNotMatch(x, social);
});

test('a source that collapses to nothing is still shown, as falling', () => {
  const s = site();
  s.sources = Object.fromEntries([['Google', 3000], ['Direct', 2500], ['Other search', 2000], ['Social', 200], ['AI', 60], ['Other sites', 50]].map(([k, v]) => [k, [...Array(26)].map((_, i) => v + (i % 2) * 5)]));
  s.sources.Email = [...Array(26)].map((_, i) => (i >= 22 ? 0 : 800 + (i % 2) * 10));
  assert.equal(build({ site: s }).trends.sources.find((t) => t.name === 'Our emails').recent, 'down');
});

test('one failed Impact call is retried before ticket sales are given up', async () => {
  let n = 0;
  const waits = [];
  const r = await gatherTicketWeeks(week, { sleep: async (ms) => { waits.push(ms); }, fetchRange: async () => { if (n++ === 0) throw new Error('HTTP 503'); return []; } });
  assert.equal(r.error, undefined);
  assert.ok(waits.length === 1 && waits[0] >= 10000, 'and only after a pause');
});

test('ticket sales wait for the commission fetch, so Impact is never asked by both at once', async () => {
  const order = [];
  const slow = new Promise((r) => { setTimeout(() => { order.push('commission'); r(); }, 20); });
  await buildBriefData({ win: week, impactFree: slow, gather: { gatherTicketWeeks: async () => { order.push('tickets'); return {}; }, gatherSearchWeeks: async () => ({ error: 'x' }), gatherDemand: async () => ({}), gatherApp: async () => ({}) } });
  assert.deepEqual(order, ['commission', 'tickets']);
});

test('an outage week neither hides a real drop, nor lowers the usual week, nor bends the tracking check', () => {
  const s = site();
  s.weeks = s.weeks.map((w, i) => ({ ...w, visitors: 5000 + (i % 3) * 50, visits: 7000 + (i % 3) * 50, pages: 20000 }));
  s.weeks[22] = { visitors: 0, visits: 0, pages: 0, returning: 0 };
  Object.assign(s.weeks[25], { visitors: 4000 });
  const html = String(build({ site: s }).html(() => 'x'));
  assert.match(html, /Visitors down:<\/b> 4,000 last week against a usual 5,0/);
  assert.match(html, /Tracking was down for a week/);
  const g = s.sources.Google.map(() => 1000); g[22] = 0; s.sources.Google = g;
  assert.match(trackingNote(s, { long: Array(26).fill(1000) }, [{ date: s.sourceEnds[17] }]), /100 visits before and 100 since/);
});

test('return rates start from the day someone first counts, with no filter on who came back', () => {
  const q = siteQueries(week.end, '1');
  for (const k of ['cohorts', 'comeback']) { assert.doesNotMatch(q[k], /WHERE q=ds\[1\]/); assert.match(q[k], /x->x>ds\[1\] AND x-q BETWEEN 1 AND 28/); }
});

test('a single outage week never reads as a rise or a fall in the 4-week and 6-month verdicts', () => {
  const { levelVerdict, shareVerdict } = require('./trend-judge.js');
  for (let k = 0; k < 26; k++) {
    const a = [...Array(26)].map((_, i) => (i === k ? 0 : 5000 + (i % 3) * 80));
    assert.equal(levelVerdict(a).word, 'Normal', `level, week ${k}`);
    assert.equal(shareVerdict(a.map((x) => x * 0.7), a).word, 'Normal', `share, week ${k}`);
  }
});

test('a level number with a 6-month move says both, and no page is shown as a raw address', () => {
  const s = site();
  s.weeks = s.weeks.map((w, i) => ({ ...w, visitors: (i < 18 ? 3000 : 5000) + (i % 3) * 50, visits: 7000, pages: 20000 }));
  const html = build({ site: s }).html({});
  assert.match(html, /earlier: 3,0\d\d<.*?Normal<\/span><br><span[^>]*>▲ 6 months/);
  assert.match(html, /a typical week has gone from 3,0\d\d to 5,0\d\d visitors over 6 months\. The last 4 weeks are within the normal range of the 8 before/);
  assert.doesNotMatch(html, /steady/, 'normal is not the same as steady');
  const { pageName } = require('./traffic-report-human.js');
  for (const p of ['/my-shows', '/tony-awards/2026/predictions', '/rush']) assert.doesNotMatch(pageName(p), /\//);
  assert.equal(pageName('/my-shows'), 'the My Shows page');
});

test('plain differences point to the verdicts, and return rates show their counts', () => {
  const html = build().html({});
  assert.match(html, /plain differences\. The next table says/);
  assert.match(html, /1,558 of 19,094 came back within 28 days/);
  assert.match(html, /in 28 days, from 167/);
});

test('malformed optional expense charts cannot suppress the report or invent amounts', () => {
  const { expenseBars } = require('./private-money-bars.js');
  for (const trend of [{}, [null], [{ cost: 0, byGroup: { source: '12oops' } }]]) {
    assert.equal(expenseBars({ groups: ['source'], trend }), '');
  }
  assert.match(expenseBars({ groups: ['source'], trend: [{ month: 'May', cost: 0, byGroup: {} }] }), /\$0\.00/);
});

test('the local commission chart distinguishes zero orders from an unavailable month', async () => {
  const fromSource = await gatherTicketWeeks(week, {
    fetchRange: async () => [{ Id: 'one', EventDate: '2026-11-16T13:00:00Z', Payout: '10.25' }],
  });
  assert.deepEqual(fromSource.months, { '2026-11': 10.25 });
  const html = build({ tickets: fromSource }).html({});
  const chart = html.slice(html.indexOf('Ticket commission'), html.indexOf('What they read'));
  assert.match(chart, /\$10\.25/);
  assert.match(chart, /\$0\.00/);
  assert.doesNotMatch(chart, /No data/);
  const missing = build({ tickets: { ...tickets, months: undefined } }).html({});
  assert.match(missing, /No data/);
  assert.doesNotMatch(build({ tickets: { error: 'unavailable' } }).html({}), /Ticket commission/);
});

test('a page changed lately is shown as changed, not as work to do; a page judged since its change says so (BRO-10177)', () => {
  const search = (o) => ({ weeks: Array(17).fill(2600), lastFinal: '2026-12-18', ...o });
  const early = build({ search: search({ under: [], early: [{ page: 'https://broadwayscorecard.com/show/dolly', changedOn: '2026-12-22', judgeOn: '2027-01-10' }] }) });
  assert.equal(early.worth, null);
  assert.match(early.html({}), /Already changed<\/b><br>• [^<]*: what Google shows changed on Dec 22\. Too early to judge until about Jan 10\./);
  assert.doesNotMatch(early.html({}), /Most worth doing/);
  const thin = build({ search: search({ early: [{ page: 'https://broadwayscorecard.com/show/dolly', changedOn: '2026-11-22', judgeOn: null }], unsure: [{ page: 'https://broadwayscorecard.com/show/new', judgeOn: '2027-01-14' }] }) });
  assert.match(thin.html({}), /changed on Nov 22\. Too few searches since then to judge\./);
  assert.match(thin.html({}), /Not judged yet: [^<]*\. We have not watched it long enough to know if it just changed\. Fair from about Jan 14\./);
  const again = build({ search: search({ under: [{ page: 'https://broadwayscorecard.com/show/dolly', clicks: 3, expected: 80, beyondChance: true, changedOn: '2026-11-20', since: '2026-11-23' }] }) });
  assert.match(again.worth, /It got 3 clicks since Nov 23 where our other pages at that position would get about 80\. We last changed it on Nov 20, and that was not enough\./);
});

test('a holiday in last week is named beside the numbers, one in the comparison weeks is not (BRO-10215)', () => {
  const { calendarContext, lastFullWeek } = require('./weekly-extras.js');
  const xmas = calendarContext(lastFullWeek(new Date('2026-12-28T12:00:00Z')));
  assert.match(build({ calendar: xmas }).html({}), /Last week included Christmas/);
  const base = calendarContext(lastFullWeek(new Date('2026-12-07T12:00:00Z')));
  assert.doesNotMatch(build({ calendar: base }).html({}), /comparison weeks included/);
});

test('the traffic email hands the holiday calendar to the Monday report (BRO-10215)', () => {
  const src = require('node:fs').readFileSync(new URL('./traffic-report-email.js', import.meta.url), 'utf8');
  assert.match(src, /buildMondayReport\(\{[^}]*calendar: extras\.calendar/);
  assert.match(src, /buildBrief\(\{\s*week: extras\.week, calendar: extras\.calendar/);
});
