// BRO-9749: owner cost emails. Requires the real functions (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildWeeklyCheck, buildMonthlyReport, firstBusinessDay, money } = require('./expense-report.js');
const { buildWeeklyHtml, buildWeeklySubject, buildMonthlyHtml } = require('./expense-report-email.js');

test('BRO-9751: prepaid projections and labels use the account reading date, not yesterday’s spend day', () => {
  const providerDaily = [{ day: '2026-12-20', providers: {
    scrapingdog: { status: 'ok', cycleUsed: 1881881, cap: 5180673, dayCredits: 84559,
      readAt: '2026-12-21T09:02:54.317Z', renewalDate: '2027-01-03' },
    scrapingbee: { status: 'ok', cycleUsed: 100, cap: 1000, dayCredits: 0,
      readAt: '2026-12-21T09:02:54.317Z', renewalDate: '2026-12-24' },
  } }];
  for (let day = 14; day < 20; day++) providerDaily.unshift({
    day: `2026-12-${day}`, providers: structuredClone(providerDaily.at(-1).providers),
  });
  const r = buildWeeklyCheck({ expenses: [], providerDaily, asOf: '2026-12-21' });
  assert.equal(r.scraping.plans[0].projPct, 58); // 13 days, not 14 (59%)
  for (const plan of r.scraping.plans) assert.equal(plan.readingLabel, 'as of 2026-12-21T09:02:54.317Z');
  assert.match(buildWeeklyHtml(r), /36% as of 2026-12-21T09:02:54.317Z/);
});

const row = (date, vendorKey, amt, kind = 'subscription', category = 'hosting', extra = {}) => ({ date, vendorKey, vendor: vendorKey, kind, category, amountUsd: amt, amountBusiness: amt, ...extra });

function ledger() {
  const rows = [];
  for (const m of ['2026-08', '2026-09', '2026-10', '2026-11']) {
    rows.push(row(`${m}-05`, 'host', 20));
    rows.push(row(`${m}-03`, 'llm', 1000, 'usage-recharge', 'llm'));
    rows.push(row(`${m}-17`, 'llm', 1000, 'usage-recharge', 'llm'));
  }
  rows.push(row('2026-09-08', 'stopped', 8)); rows.push(row('2026-10-08', 'stopped', 8)); // stopped before Nov
  return rows;
}

test('weekly: a quiet week has no flags and says so', () => {
  const rows = [...ledger(), row('2026-12-05', 'host', 20), row('2026-12-03', 'llm', 1000, 'usage-recharge', 'llm'), row('2026-12-15', 'host', 0.01, 'usage')];
  const r = buildWeeklyCheck({ expenses: rows, asOf: '2026-12-21' });
  assert.deepEqual(r.flags.map((f) => f.kind), []);
  assert.match(buildWeeklyHtml(r), /Nothing this week/);
});

test('weekly: big charge, new vendor, missed bill, stale reader', () => {
  const rows = [...ledger(), row('2026-12-03', 'llm', 1000, 'usage-recharge', 'llm'), row('2026-12-02', 'host', 80), row('2026-12-04', 'newco', 30)];
  const r = buildWeeklyCheck({ expenses: rows, asOf: '2026-12-07' });
  const kinds = r.flags.map((f) => f.kind).sort();
  assert.ok(kinds.includes('big-charge'), kinds.join());
  assert.ok(kinds.includes('new-vendor'), kinds.join());
  const late = buildWeeklyCheck({ expenses: ledger(), asOf: '2026-12-21' });
  assert.ok(late.flags.some((f) => f.kind === 'missing' && f.vendor === 'host'));
  assert.ok(late.flags.some((f) => f.kind === 'reader'));
  // A plan that already stopped in November is neither missing nor upcoming.
  assert.ok(!late.flags.some((f) => f.vendor === 'stopped'));
  assert.ok(!late.upcoming.some((u) => u.vendor === 'stopped'));
});

test('weekly: a flat plan billed early in the month is not a pace alarm', () => {
  const rows = [...ledger().filter((r) => r.vendorKey !== 'llm'), row('2026-11-25', 'sd', 50, 'extra-topup', 'scraping')];
  for (const m of ['2026-09', '2026-10', '2026-11', '2026-12']) rows.push(row(`${m}-03`, 'sd', 200, 'subscription', 'scraping'));
  const r = buildWeeklyCheck({ expenses: rows, asOf: '2026-12-14' });
  assert.ok(!r.flags.some((f) => f.kind === 'pace'), JSON.stringify(r.flags));
});

test('weekly: personal mail in the review queue never reaches the email', () => {
  const q = [{ date: '2026-12-16T10:00:00Z', from: 'Some Clinic <billing@clinic.example>', subject: 'Thank you for your payment' }, { date: '2026-12-16T10:00:00Z', from: 'The Buffer Team <hello@buffer.com>', subject: 'Your invoice' }];
  const r = buildWeeklyCheck({ expenses: ledger(), reviewQueue: q, asOf: '2026-12-21' });
  const html = buildWeeklyHtml(r);
  assert.match(html, /Buffer/);
  assert.doesNotMatch(html, /Clinic|clinic/);
  // A missing-from-tracking note is not an "issue": it must not make a normal week read as a problem.
  const real = r.flags.filter((f) => !f.good && !f.note).length;
  assert.ok(r.flags.some((f) => f.note && f.vendor === 'Buffer'));
  assert.match(buildWeeklySubject(r), new RegExp(`, ${real} to look at$`));
});

test('weekly: a consumer news subscription is never assumed to be a business cost', () => {
  const q = [{ date: '2026-12-17T10:00:00Z', from: 'DailyMail+ <noreply@mailsubscriptions.co.uk>', subject: 'Your Subscription Confirmation' }];
  const html = buildWeeklyHtml(buildWeeklyCheck({ expenses: ledger(), reviewQueue: q, asOf: '2026-12-21' }));
  assert.doesNotMatch(html, /Daily ?Mail/i);
});

test('monthly: P&L, coverage and subscriptions', () => {
  const rev = [{ month: '2026-11', sourceKey: 'affiliate', source: 'Affiliate commissions', amountUsd: 500, status: 'realized' }];
  const r = buildMonthlyReport({ expenses: ledger(), revenue: rev, month: '2026-11' });
  assert.equal(r.cost, 2020);
  assert.equal(r.net, -1520);
  assert.equal(r.coverage, 25);
  assert.ok(r.subs.find((s) => s.vendor === 'host').stillActive);
  assert.ok(!r.subs.find((s) => s.vendor === 'stopped').stillActive);
  assert.match(buildMonthlyHtml(r), /Money in and out, November 2026/);
});

test('helpers', () => {
  assert.equal(firstBusinessDay('2027-01-15'), '2027-01-01');
  assert.equal(firstBusinessDay('2026-11-10'), '2026-11-02');
  assert.equal(money(11795.23), '$11.8K');
  assert.equal(money(6.53), '$6.53');
});

test('monthly totals match the finance dashboard math (finance-stats.js)', () => {
  const { computeFinanceStats } = require('./finance-stats.js');
  const expenses = ledger();
  const revenue = [{ date: '2026-11-20', amountUsd: 500, status: 'realized', source: 'Affiliate commissions' }];
  const r = buildMonthlyReport({ expenses, revenue, month: '2026-11' });
  assert.equal(r.revenue, 500, 'the fixture must exercise revenue, not compare 0 with 0');
  const s = computeFinanceStats({ expenses, revenue, asOfMonth: '2026-11', monthsBack: 3 });
  // The email leaves Anthropic overage out of costs (owner, Dec 22); with it added back, totals match.
  assert.equal(Math.round((r.cost + r.overage.month) * 100) / 100, s.current.expense);
  assert.equal(r.revenue, s.current.revenue);
});

test('Anthropic overage is never in costs, but the Claude Max plan is', () => {
  const base = ledger();
  const extra = [
    { date: '2026-11-10', vendorKey: 'anthropic', vendor: 'Anthropic (Claude API)', category: 'llm', kind: 'usage-recharge', amountUsd: 1500, amountBusiness: 1500, businessPct: 100 },
    { date: '2026-11-12', vendorKey: 'anthropic-max', vendor: 'Anthropic (Claude Max)', category: 'llm', kind: 'subscription', amountUsd: 206, amountBusiness: 103, businessPct: 50 },
  ];
  const without = buildMonthlyReport({ expenses: base, month: '2026-11' });
  const withIt = buildMonthlyReport({ expenses: [...base, ...extra], month: '2026-11' });
  assert.equal(withIt.cost - without.cost, 103);
  assert.equal(withIt.overage.month, 1500);
  const wk = buildWeeklyCheck({ expenses: [...base, ...extra], asOf: '2026-11-16' });
  assert.ok(!wk.topVendors.some((v) => /Claude API/.test(v.vendor)));
  assert.equal(wk.overage.week, 1500);
});

test('a plan whose latest charge was refunded counts as cancelled', () => {
  const rows = [
    { date: '2026-10-17', vendorKey: 'cmux', vendor: 'cmux', category: 'other', kind: 'subscription', amountUsd: 50, amountBusiness: 50 },
    { date: '2026-11-17', vendorKey: 'cmux', vendor: 'cmux', category: 'other', kind: 'subscription', amountUsd: 50, amountBusiness: 50 },
    { date: '2026-11-17', vendorKey: 'cmux', vendor: 'cmux', category: 'other', kind: 'refund', amountUsd: -50, amountBusiness: -50 },
  ];
  const m = buildMonthlyReport({ expenses: rows, month: '2026-11' });
  const sub = m.subs.find((x) => x.vendor === 'cmux');
  assert.equal(sub.stillActive, false);
  assert.equal(sub.refundedOn, '2026-11-17');
  const w = buildWeeklyCheck({ expenses: rows, asOf: '2026-12-21' });
  assert.ok(!w.flags.some((f) => f.kind === 'missing'));
  assert.ok(!w.upcoming.some((u) => u.vendor === 'cmux'));
});

test('scraping section: judged per metric, flags a spike and a plan running out', () => {
  const days = [];
  const start = Date.parse('2026-10-19T00:00:00Z');
  for (let i = 0; i < 63; i++) {
    const day = new Date(start + i * 86400000).toISOString().slice(0, 10);
    const spike = day >= '2026-12-14';
    days.push({ day, providers: {
      brightdata: { cost: spike ? 20 : 2, serpReqs: 10, unlockerReqs: 100 },
      browserbase: { cost: 1, minutes: 50 },
      scrapingdog: { dayCredits: spike ? 400000 : 90000, cycleUsed: 3000000 + i * 10, cap: 5000000, renewalDate: '2027-01-03' },
      scrapingbee: { dayCredits: 0, cycleUsed: 100, cap: 250000, renewalDate: '2026-12-24' },
    }, llmScoring: { cost: 2 } });
  }
  const r = buildWeeklyCheck({ expenses: ledger(), providerDaily: days, asOf: '2026-12-21' });
  const bd = r.scraping.metrics.find((m) => m.key === 'brightdata');
  assert.equal(bd.value, 140);
  assert.equal(bd.judge.verdict, 'up');
  assert.equal(r.scraping.metrics.find((m) => m.key === 'browserbase').judge.verdict, 'normal');
  assert.ok(r.flags.some((f) => f.kind === 'scraping-up' && /Bright Data cost/.test(f.text)));
  assert.ok(r.flags.some((f) => f.kind === 'scraping-plan' && /Scrapingdog/.test(f.text)));
  assert.ok(!r.flags.some((f) => /ScrapingBee/.test(f.text)));
  assert.match(buildWeeklyHtml(r), /Plan allowances/);
});

test('--auto: Monday that is the first business day sends both reports; other days pick one or none', async () => {
  const { autoModes } = require('./expense-report.js');
  assert.deepEqual(autoModes('2027-02-01'), ['monthly', 'weekly']); // Monday Feb 1
  assert.deepEqual(autoModes('2026-12-28'), ['weekly']);
  assert.deepEqual(autoModes('2027-01-01'), ['monthly']); // Friday Jan 1
  assert.deepEqual(autoModes('2026-12-23'), []);
});

test('an Anthropic refund counts as overage, so it never lowers costs', () => {
  const { isAnthropicOverage } = require('./finance-stats.js');
  assert.equal(isAnthropicOverage({ vendorKey: 'anthropic', kind: 'refund' }), true);
  assert.equal(isAnthropicOverage({ vendorKey: 'anthropic-max', kind: 'refund' }), false);
});

test('a week is not called "up" against an all-zero history', () => {
  const { buildWeeklyCheck } = require('./expense-report.js');
  const r = buildWeeklyCheck({ expenses: [{ date: '2026-12-16', vendorKey: 'x', vendor: 'X', amountUsd: 50, businessPct: 100, kind: 'subscription', category: 'other' }], providerDaily: [], reviewQueue: [], asOf: '2026-12-21' });
  assert.notEqual(r.weekJudge.verdict, 'up');
});

test('a real send is skipped when Resend already has this period\'s email', async () => {
  const { buildWeeklyCheck } = require('./expense-report.js');
  const { sendExpenseEmail } = require('./expense-report-email.js');
  const r = buildWeeklyCheck({ expenses: [{ date: '2026-12-16', vendorKey: 'x', vendor: 'X', amountUsd: 50, businessPct: 100, kind: 'subscription', category: 'other' }], providerDaily: [], reviewQueue: [], asOf: '2026-12-21' });
  const old = { k: process.env.RESEND_API_KEY, o: process.env.OWNER_EMAIL };
  process.env.RESEND_API_KEY = 'test'; process.env.OWNER_EMAIL = 'owner@example.com';
  let needle;
  try {
    const res = await sendExpenseEmail(r, { findEarlier: async (q) => { needle = q.subjectNeedle; return { id: 'e1' }; }, fetchImpl: async () => { throw new Error('no network'); } });
    assert.equal(res.sent, false); assert.equal(res.alreadySent, true);
    assert.equal(needle, 'Costs, week of Dec 14:');
    assert.ok(res.subject.startsWith(needle));
  } finally { process.env.RESEND_API_KEY = old.k || ''; if (!old.k) delete process.env.RESEND_API_KEY; if (old.o) process.env.OWNER_EMAIL = old.o; else delete process.env.OWNER_EMAIL; }
});

test('Resend sent-list lookup: startsWith ignores a [Preview] copy of the same subject', async () => {
  const { findEarlierSend } = require('./owner-email-send.js');
  const list = [{ id: 'p', subject: '[Preview] Costs, week of Dec 14: $482', to: ['o@x.com'], created_at: '2026-12-22T10:00:00Z', last_event: 'delivered' }];
  const fetchFn = async () => ({ ok: true, json: async () => ({ data: list }) });
  assert.equal(await findEarlierSend({ subjectNeedle: 'Costs, week of Dec 14:', to: 'o@x.com', startsWith: true, apiKey: 'k', fetchFn }), null);
  assert.deepEqual(await findEarlierSend({ subjectNeedle: 'Costs, week of Dec 14:', to: 'o@x.com', apiKey: 'k', fetchFn }), { id: 'p', last_event: 'delivered' });
});

test('scraping with no readings this week raises an issue instead of looking quiet', () => {
  const { buildWeeklyCheck } = require('./expense-report.js');
  const providerDaily = [];
  for (let i = 0; i < 70; i++) { const d = new Date(Date.UTC(2026, 9, 12) + i * 864e5).toISOString().slice(0, 10); if (d < '2026-12-14') providerDaily.push({ day: d, providers: { brightdata: { cost: 3, serpReqs: 100 } } }); }
  const r = buildWeeklyCheck({ expenses: [{ date: '2026-12-16', vendorKey: 'x', vendor: 'X', amountUsd: 50, businessPct: 100, kind: 'subscription', category: 'other' }], providerDaily, reviewQueue: [], asOf: '2026-12-21' });
  assert.ok(r.flags.some((f) => f.kind === 'scraping-nodata'), JSON.stringify(r.flags));
});
