import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildMondayReport, countChange, assertClean } = require('./monday-report.js');
const { shapeSite, siteQueries, gatherSite, nyDay } = require('./monday-report-gather.js');
const { gatherTicketWeeks } = require('./weekly-brief-gather.js');

const week = { start: '2026-12-14', end: '2026-12-20' };
// Rows as PostHog returned them for the week of Dec 14-20 2026 (day 353 = Dec 20).
const rows = {
  roll: [[325, 20910, 19334, 349, 716, 511, 1010, 644], [353, 20370, 18617, 542, 725, 486, 1576, 685]],
  cohorts: [[0, 9000, 1, 1, 0], [1, 19094, 1072, 1558, 273], [2, 16424, 891, 1326, 404]],
  comeback: [['Google', 16939, 1381], ['Email', 233, 73], ['AI', 27, 2]],
  weeks: [[0, 5337, 6911, 19870], [1, 6135, 8186, 24642], [2, 5602, 7119, 18751], [3, 4989, 6300, 16124], [4, 5139, 6779, 18923], [5, 6208, 7933, 22066], [6, 5667, 7084, 17724], [7, 5672, 7173, 18415], [8, 5172, 6690, 17048]],
  months: [['2026-03-01', 4847], ['2026-11-01', 21768], ['2026-12-01', 15172]],
  sources: [0, 1, 2, 3, 4, 5, 6, 7, 8].flatMap((k) => [[k, 'Google', [2434, 2860, 2600, 2199, 2204, 2878, 3121, 2836, 2926][k]], [k, 'AI', [25, 34, 17, 8, 1, 2, 7, 7, 3][k]]]),
  countries: [['US', 22365], ['GB', 3117], ['CA', 764], ['IN', 257]], devices: [['Mobile', 15845], ['Desktop', 12326]],
  pages: [['/', 12851]], showPages: [[40650, 79387]],
  accountWeeks: [[346, 84, 62], [353, 56, 61]], account28: [[167, 295, 60, 230, 5, 30.5]],
};
const site = () => shapeSite(JSON.parse(JSON.stringify(rows)), week.end);
const tickets = { weeks: [25, 19, 23, 35, 23, 36, 27, 21, 57], payWeeks: [135, 142, 225, 343, 195, 228, 227, 131, 400], months: { '2026-11': 1016, '2026-12': 732 } };
const build = (o = {}) => buildMondayReport({ week, site: site(), tickets, app: { users: 14, newUsers: 12, downloads: 22 }, accountTotal: 455, ...o });

test('website comes before the people, with visitors, sources and pages', () => {
  const h = build().html({});
  const at = ['The website', 'Where visits come from', 'Ticket commission', 'What they read', 'Who they are', 'The people', 'Why returning visitors moved', 'Accounts', 'iPhone app'].map((s) => h.indexOf(s));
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
  assert.match(m.html({}), /No unusual swing in visitors, sources, ticket sales or new accounts/);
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
  assert.equal(s.weeks[0].visitors, 5172);
  assert.equal(s.sources.Google.at(-1), 2434);
  assert.equal(s.sources.Google.at(-9), 2926);
  assert.equal(s.sourceEnds.at(-1), '2026-12-20');
  assert.deepEqual([s.cohorts[0].from, s.cohorts[0].to], ['2026-10-26', '2026-11-22']);
});

test('older weeks are not judged with evidence from later weeks', () => {
  const q = siteQueries('2026-12-20', '1=1');
  for (const k of ['weeks', 'sources', 'countries', 'devices']) assert.match(q[k], /q<=353-7\*intDiv\(353-d,7\)/, k);
  assert.match(q.months, /q<=dateDiff\('day',toDate\('2026-01-01'\),toLastDayOfMonth/);
});

test('a hole in the numbers throws instead of printing NaN, and the email falls back to the older layout', async () => {
  assert.throws(() => assertClean('<b>NaN visitors</b>'), /NaN/);
  assert.equal(assertClean('<img alt="null">ok'), '<img alt="null">ok');
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { sendTrafficReportEmail } = require('./traffic-report-email.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monday-'));
  const f = (n, t) => { const p = path.join(dir, n); fs.writeFileSync(p, t); return p; };
  const reportPath = f('r.md', '# Traffic sources — x\n\n## What changed\n\nold layout text\n');
  const broken = { ...site(), roll: [] };
  const keep = { ...process.env }; const realFetch = globalThis.fetch;
  process.env.RESEND_API_KEY = 'x'; process.env.OWNER_EMAIL = 'x@example.com';
  globalThis.fetch = async () => { throw new Error('no network in tests'); };
  try {
    const run = (s) => sendTrafficReportEmail({ reportPath, dryRun: true, extrasPath: f('x.json', JSON.stringify({ builtAt: new Date().toISOString(), week, brief: { tickets, site: s } })) });
    const bad = await run(broken);
    assert.match(bad.html, /old layout text/);
    assert.doesNotMatch(bad.html, /The people/);
    const good = await run(site());
    assert.match(good.html, /The people/);
  } finally { process.env = keep; globalThis.fetch = realFetch; }
});
