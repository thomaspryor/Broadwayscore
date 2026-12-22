// BRO-9749: the owner's weekly ticket-commission email (affiliate-weekly-email.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const aff = require('./affiliate-weekly-email.js');

const WEEK = '2026-12-14'; // a Monday
// 5% = new customer, 1% = returning (analyzeTodaytixMix rule).
const act = (id, eventDate, { amount = 100, rate = 0.01, visitor = `v${id}`, app = false, ref } = {}) => ({
  Id: String(id), CampaignName: 'TodayTix', EventDate: eventDate, ReferringDate: ref || eventDate,
  Amount: String(amount), Payout: String(amount * rate), SubId1: visitor, SubId3: app ? 'ios-app' : '', State: 'PENDING',
});

/** 8 earlier weeks of 10 returning orders ($1 each) plus a range of new ones, then this week. */
function fixture({ thisWeek = [], clickRows = [], saleClicks = [], errors = [] } = {}) {
  const actions = [];
  let id = 1;
  for (let w = 1; w <= 8; w++) {
    const monday = aff.addDays(WEEK, -7 * w);
    for (let k = 0; k < 10 + (w % 3); k++) actions.push(act(id++, `${aff.addDays(monday, 2)}T18:00:00Z`));
    for (let k = 0; k < 2 + (w % 2); k++) actions.push(act(id++, `${aff.addDays(monday, 3)}T18:00:00Z`, { rate: 0.05 }));
  }
  return { weekStart: WEEK, actions: [...actions, ...thisWeek], clickRows, saleClicks, errors };
}

test('weeks are Monday to Sunday in New York: a Sunday 11pm NY sale (Monday UTC) counts in that week', () => {
  const late = act(900, '2026-12-21T03:30:00Z', { rate: 0.05 }); // Sun Dec 20, 10:30pm NY
  const next = act(901, '2026-12-21T06:00:00Z', { rate: 0.05 }); // Mon Dec 21, 1am NY: next week
  const r = aff.buildAffiliateReport(fixture({ thisWeek: [late, next] }));
  assert.equal(r.cur.orders, 1);
  assert.equal(r.weekEnd, '2026-12-20');
});

test('the order split adds up: new + returning + other = orders', () => {
  const thisWeek = [
    act(1001, '2026-12-15T18:00:00Z', { rate: 0.05 }),
    act(1002, '2026-12-15T18:00:00Z', { rate: 0.01 }),
    act(1003, '2026-12-15T18:00:00Z', { rate: 0 }), // pays nothing
  ];
  const r = aff.buildAffiliateReport(fixture({ thisWeek }));
  const mix = r.drivers.find((d) => d.kind === 'mix');
  assert.equal(mix.newCount + mix.existingCount + mix.other, r.cur.orders);
  assert.match(aff.buildAffiliateHtml(r), /The other 1 order paid \$0/);
});

test('a big week is judged above the usual range against the 8 weeks before', () => {
  const thisWeek = Array.from({ length: 40 }, (_, i) => act(2000 + i, '2026-12-16T18:00:00Z', { rate: 0.05, amount: 300 }));
  const r = aff.buildAffiliateReport(fixture({ thisWeek }));
  assert.equal(r.verdicts.commission.verdict, 'up');
  assert.equal(r.weeksOfHistory, 8);
  assert.match(aff.buildAffiliateSubject(r), /^Ticket commission, week of Dec 14: \$600, above usual$/);
});

test('a week like the others is normal', () => {
  const thisWeek = [
    ...Array.from({ length: 11 }, (_, i) => act(3000 + i, '2026-12-16T18:00:00Z')),
    ...Array.from({ length: 2 }, (_, i) => act(3100 + i, '2026-12-16T18:00:00Z', { rate: 0.05 })),
  ];
  assert.equal(aff.buildAffiliateReport(fixture({ thisWeek })).verdicts.commission.verdict, 'normal');
});

test('each sale is credited to the visitor\'s latest click to that seller before the referral', () => {
  const sale = act(4000, '2026-12-16T20:00:00Z', { visitor: 'abc', ref: '2026-12-16T19:00:00Z' });
  const t = (iso) => Date.parse(iso);
  const saleClicks = [
    { id: 'abc', platform: 'TodayTix', time: t('2026-12-16T18:00:00Z'), pageType: 'show', show: 'Hamilton' },
    { id: 'abc', platform: 'TodayTix', time: t('2026-12-16T18:50:00Z'), pageType: 'guide', show: 'Wicked' }, // latest before ref
    { id: 'abc', platform: 'TodayTix', time: t('2026-12-16T19:30:00Z'), pageType: 'show', show: 'Chicago' }, // after ref
    { id: 'abc', platform: 'Telecharge', time: t('2026-12-16T18:55:00Z'), pageType: 'show', show: 'Aladdin' }, // other seller
  ];
  const app = act(4001, '2026-12-16T20:00:00Z', { app: true });
  const [a, b] = aff.attributeSales([sale, app], saleClicks);
  assert.deepEqual([a.page, a.show], ['Guides', 'Wicked']);
  assert.deepEqual([b.page, b.show], ['iPhone app', null]);
});

test('clicks: one number everywhere, and missing clicks are named instead of shown as zero', () => {
  const thisWeek = [act(5000, '2026-12-16T18:00:00Z')];
  const clickRows = [
    { date: '2026-12-15', platform: 'TodayTix', affiliate: true, clicks: 40 },
    { date: '2026-12-16', platform: 'Official Site', affiliate: false, clicks: 5 },
    { date: '2026-12-16', platform: 'Telecharge', affiliate: false, clicks: 3 },
  ];
  const r = aff.buildAffiliateReport(fixture({ thisWeek, clickRows }));
  assert.equal(r.clickInfo.clicks, 48);
  assert.equal(r.allClicks, 48);
  assert.equal(r.unpaidClicks, 8);
  assert.deepEqual(r.unpaid.map((u) => u.platform), ['show websites', 'Telecharge']);

  const none = aff.buildAffiliateReport(fixture({ thisWeek, clickRows: null, errors: ['ticket clicks (PostHog HTTP 504)'] }));
  assert.equal(none.clickInfo, null);
  assert.match(aff.buildAffiliateHtml(none), /Did not load this week: ticket clicks/);
});

test('commission by month reads the finance ledger (affiliate rows only, booked vs pending)', () => {
  const ledger = [
    { month: '2026-11', sourceKey: 'affiliate', amountUsd: 1015, status: 'realized' },
    { month: '2026-12', sourceKey: 'affiliate', amountUsd: 748.6, status: 'pending' },
    { month: '2026-12', sourceKey: 'coffee', amountUsd: 20, status: 'realized' },
  ];
  const r = aff.buildAffiliateReport(fixture({ thisWeek: [act(6000, '2026-12-16T18:00:00Z')] }), { ledger });
  assert.deepEqual(r.months, [{ month: '2026-11', paid: 1015, pending: 0 }, { month: '2026-12', paid: 0, pending: 748.6 }]);
});

test('one email per week: an earlier send skips, a [Preview] copy does not count', async () => {
  const r = aff.buildAffiliateReport(fixture({ thisWeek: [act(7000, '2026-12-16T18:00:00Z')] }));
  process.env.RESEND_API_KEY = 're_test'; process.env.OWNER_EMAIL = 'owner@example.com';
  const noCharts = async () => ({ ok: false, status: 500 });
  let needle; let startsWith;
  const res = await aff.sendAffiliateEmail(r, { fetchImpl: noCharts, findEarlier: async (q) => { needle = q.subjectNeedle; startsWith = q.startsWith; return { id: 'e1' }; } });
  assert.equal(res.alreadySent, true);
  assert.equal(needle, 'Ticket commission, week of Dec 14:');
  assert.equal(startsWith, true);
});

test('lastFullWeek: the Monday before this week, from any day', () => {
  assert.equal(aff.lastFullWeek('2026-12-21'), '2026-12-14'); // Monday
  assert.equal(aff.lastFullWeek('2026-12-27'), '2026-12-14'); // Sunday
  assert.equal(aff.lastFullWeek('2026-12-22'), '2026-12-14'); // Tuesday
});

test('a failed send still reports that it was attempted (so the workflow holds the old report back)', async () => {
  const r = aff.buildAffiliateReport(fixture({ thisWeek: [act(7100, '2026-12-16T18:00:00Z')] }));
  process.env.RESEND_API_KEY = 're_test'; process.env.OWNER_EMAIL = 'owner@example.com';
  const noCharts = async () => ({ ok: false, status: 500 });
  let attempted = 0;
  await assert.rejects(aff.sendAffiliateEmail(r, {
    fetchImpl: noCharts, findEarlier: async () => null, onAttempt: () => { attempted += 1; },
    post: async () => { throw new Error('socket hang up'); },
  }));
  assert.equal(attempted, 1);
  // Already sent: nothing is attempted.
  attempted = 0;
  const res = await aff.sendAffiliateEmail(r, { fetchImpl: noCharts, findEarlier: async () => ({ id: 'e1' }), onAttempt: () => { attempted += 1; } });
  assert.equal(res.alreadySent, true);
  assert.equal(attempted, 0);
});

test('Impact dates without an offset are UTC, and an action with no date is skipped instead of crashing', () => {
  // 2026-12-21T03:30:00 UTC is Sunday Dec 20 in New York, so it belongs to the week of Dec 14.
  const noOffset = { ...act(7200, '2026-12-21T03:30:00', { rate: 0.05 }) };
  const noDate = { ...act(7201, '2026-12-16T18:00:00Z'), EventDate: undefined, CreationDate: undefined };
  const r = aff.buildAffiliateReport(fixture({ thisWeek: [noOffset, noDate] }));
  assert.equal(r.cur.orders, 1);
});
