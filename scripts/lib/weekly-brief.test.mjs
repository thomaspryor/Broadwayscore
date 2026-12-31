import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildBrief, accountWeeks, searchShare, shareChartConfig } = require('./weekly-brief.js');
const { windowSums, gatherTicketWeeks, gatherSearchWeeks } = require('./weekly-brief-gather.js');
const { tilesHtml, briefHtml } = require('./traffic-report-email.js');

const week = { start: '2026-12-14', end: '2026-12-20' };
// Real numbers from the Dec 14-20 week (BRO-9736).
const visits = [8431, 7959, 8402, 10097, 8510, 10005, 8306, 7551, 8537];
const tickets = { weeks: [21, 23, 23, 34, 24, 36, 26, 22, 54], commission: 392.84, allTimeMax: 37 };

function daily(end, days, fn) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.parse(`${end}T00:00:00Z`) - i * 864e5).toISOString().slice(0, 10);
    out.push({ date: d, ...fn(i) });
  }
  return out;
}

test('only a change outside the normal range gets colour and a short-version line', () => {
  const b = buildBrief({ week, visits, tickets });
  const v = b.tiles.find((t) => t.label === 'Real visits');
  const t = b.tiles.find((t) => t.label === 'Ticket sales');
  assert.equal(v.lines[0].tone, null, 'normal visits stay grey');
  assert.equal(t.lines[0].tone, 'up');
  assert.equal(b.bullets.length, 1);
  assert.match(b.bullets[0], /Ticket sales up.*best week yet \(previous best 37\)/);
  assert.equal(b.subject, 'Your week, Dec 14–20: ticket sales up');
  // The renderer colours the up line and leaves the normal one grey.
  const html = tilesHtml(b.tiles);
  assert.match(html, /color:#047857;font-weight:600;">\+\d+%/);
  assert.doesNotMatch(html.split('>Ticket sales<')[0], /#047857|#b91c1c/, 'the normal visits tile has no colour');
});

test('a week with nothing unusual says so instead of inventing an insight', () => {
  const b = buildBrief({ week, visits, tickets: { ...tickets, weeks: [...tickets.weeks.slice(0, 8), 27] } });
  assert.deepEqual(b.bullets, ['Nothing outside its normal range this week.']);
  assert.match(b.subject, /a normal week/);
});

test('signed-in readers come from the daily account rows, a daily share uses the 30-day count', () => {
  const accounts = { daily: daily('2026-12-20', 63, (i) => ({ newAccounts: 6, signedInUsers: i < 7 ? 33 : 24 })), active: { dau: 38, wau: 121, mau: 319 } };
  const w = accountWeeks(accounts.daily, '2026-12-20');
  assert.equal(w.length, 9);
  assert.equal(w[8].newAccounts, 42);
  assert.equal(Math.round(w[8].signedInPerDay), 33);
  const b = buildBrief({ week, visits, accounts });
  assert.deepEqual(b.readers.map((r) => r.value), ['33', '121', '319', '10%']);
});

test('Google share is judged against the 8 weeks before, like every other number', () => {
  const demand = Array(17).fill(500);
  const clicks = [...Array(8).fill(2600), ...[2480, 2520, 2500, 2450, 2550, 2490, 2510, 2500], 1900];
  const labels = clicks.map((_, i) => new Date(Date.parse('2026-08-28T00:00:00Z') + i * 7 * 864e5).toISOString().slice(0, 10));
  const s = searchShare(clicks, demand, labels);
  assert.equal(s.verdict, 'down');
  assert.equal(s.current, 76);
  assert.ok(s.band[0] > 85 && s.band[1] < 115, `tight band, got ${s.band}`);
  assert.ok(shareChartConfig(s).data.datasets.length === 3);
});

test('a page under the click norm for its position becomes a table row and an action; the gate keeps it', () => {
  const b = buildBrief({ week, visits, search: { weeks: Array(9).fill(2500), under: [{ page: 'https://broadwayscorecard.com/show/dolly', position: 6.2, clicks: 107, expected: 214.2, beyondChance: true }] }, pageName: () => 'Dolly page' });
  assert.equal(b.clickRows.length, 1);
  assert.equal(b.clickRows[0].expected, 214);
  assert.equal(b.clickRows[0].page, 'Dolly page');
  assert.match(b.actions[0], /Google titles:.*the page in the table above/);
});

test('app numbers under 20 users get no percentage, and a missing downloads link says so', () => {
  const b = buildBrief({ week, visits, app: { users: 13, signedIn: 4, newUsers: 11, cameBack: 3, ratings: 0, rated: 4, saved: 3, ticketTaps: 3, downloads: null, downloadsError: 'not connected' } });
  assert.deepEqual(b.tiles.find((t) => t.label === 'iPhone app users').lines, ['too few for a % change']);
  assert.equal(b.appTiles[0].lines[0], 'not connected yet');
  assert.match(b.appLine, /4 rated a show in the app/);
  const html = briefHtml(b, { title: 'Your week: Dec 14–20' });
  assert.match(html, /iPhone app/);
});

test('windowSums adds 7-day windows ending on the given day, oldest first', () => {
  const byDate = {};
  for (const r of daily('2026-12-18', 21, () => ({}))) byDate[r.date] = 1;
  byDate['2026-12-18'] = 10;
  assert.deepEqual(windowSums(byDate, '2026-12-18', 3), [7, 7, 16]);
});

test('ticket weeks count each sale once, by Monday week, and know the best week before this one', async () => {
  const acts = [
    { Id: 'a', EventDate: '2026-12-15T10:00:00Z', Payout: '5' },
    { Id: 'a', EventDate: '2026-12-15T10:00:00Z', Payout: '5' }, // repeated across two calls
    { Id: 'b', EventDate: '2026-12-20T23:00:00Z', Payout: '2.5' },
    { Id: 'c', EventDate: '2026-12-08T10:00:00Z', Payout: '1' },
  ];
  const r = await gatherTicketWeeks(week, { fetchRange: async (from, to) => acts.filter((a) => a.EventDate >= from.toISOString() && a.EventDate < to.toISOString()).concat(acts[1]) });
  assert.deepEqual(r.weeks.slice(-2), [1, 2]);
  assert.equal(r.commission, 7.5);
  assert.equal(r.allTimeMax, 1);
});

test('Search Console weeks use final days only and keep the click-rate check', async () => {
  const rows = daily('2026-12-18', 140, () => ({})).map((r) => ({ keys: [r.date], clicks: 350 }));
  const q = async (body) => (body.dimensions[0] === 'date' ? rows : body.startRow ? [] : [{ keys: ['dolly reviews', 'https://broadwayscorecard.com/show/x'], clicks: 1, impressions: 2000, position: 6 }]);
  const r = await gatherSearchWeeks('2026-12-21', { client: q });
  assert.equal(r.lastFinal, '2026-12-18');
  assert.equal(r.weeks.length, 17);
  assert.equal(r.weeks[16], 2450);
});

test('too few Google clicks makes no share claim and the email still renders', () => {
  const b = buildBrief({ week, visits, search: { weeks: Array(17).fill(10), demand: Array(17).fill(500), labels: Array(17).fill('2026-12-18') } });
  assert.equal(b.share, null);
  assert.match(briefHtml(b, { title: 't' }), /The short version/);
});

test('page names are escaped and the subject lists what the body flags', () => {
  const b = buildBrief({ week, visits, tickets, search: { weeks: Array(9).fill(2500), under: [{ page: 'https://x.com/show/a', position: 6, clicks: 1, expected: 100, beyondChance: true }] }, pageName: () => 'A & B <i>' });
  assert.match(briefHtml(b, { title: 't' }), /A &amp; B &lt;i&gt;/);
  assert.equal(b.subject, 'Your week, Dec 14–20: ticket sales up, 1 page to check');
});

test('a growth spurt before the last 8 weeks does not widen the Google band; a range starting at 0 reads "up to"', () => {
  const demand = Array(17).fill(500);
  // Sep-Oct shape: clicks grew 50% in the older weeks, then settled.
  const clicks = [1600, 1700, 1800, 1950, 2100, 2250, 2400, 2500, 2480, 2520, 2500, 2450, 2550, 2490, 2510, 2500, 2460];
  const labels = clicks.map((_, i) => new Date(Date.parse('2026-08-30T00:00:00Z') + i * 7 * 864e5).toISOString().slice(0, 10));
  const s = searchShare(clicks, demand, labels);
  assert.equal(s.verdict, 'normal');
  assert.ok(s.band[1] - s.band[0] < 30, `band ${s.band}`);
  assert.equal(s.refLabel, 'Oct 19 to Dec 13');
  const b = buildBrief({ week, visits, accounts: { daily: daily('2026-12-20', 63, (i) => ({ newAccounts: i >= 14 && i < 21 ? 93 : 6, signedInUsers: 20 })), active: { dau: 1, wau: 1, mau: 1 } } });
  assert.match(b.tiles.find((t) => t.label === 'New accounts').lines[1], /^Normal: up to /);
});

test('the short layout names a holiday in last week only (BRO-10215)', () => {
  const xmas = 'Last week included Christmas: a dip may be the calendar.';
  assert.ok(buildBrief({ week, visits, tickets, calendar: [xmas] }).bullets.includes(xmas));
  assert.ok(!buildBrief({ week, visits, tickets, calendar: ['The comparison weeks included Thanksgiving.'] }).bullets.some((b) => /Thanksgiving/.test(b)));
});
