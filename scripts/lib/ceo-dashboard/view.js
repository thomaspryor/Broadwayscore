'use strict';
/**
 * The owner's dashboard as sections, cards and blocks (BRO-9749). Every number, word and verdict is
 * decided here, as plain data; the admin page and the owner emails only draw it. Card ids are
 * stable, so an email can name the cards it carries.
 *
 * Blocks: kpi, chart, table, funnel, split, list, note. A table cell is a string or
 * { v, s: small line under it, p: pill, b: bold }.
 */
const F = require('./format');
const { APP_FROM } = require('./sources');
const { n0, n1, usd, usd2, pc, times, pill, weekPill, trendPill, sharePill, stepPill } = F;
const { sum, mean, div, level, zTest, LAST } = require('./model');
const { whatHappened, whatNext, lastMonth, groupName } = require('./insights');
const { driver, levelVerdict } = require('../trend-judge');
const { costCards, socialSection } = require('./owner-reports');
const { mon, monLong, day, dayLong, addDays } = require('./dates');

/** Addresses added in bulk, so their jump is not read as sign-ups. The list file cannot tell. */
const IMPORTS = [{ week: '2026-12-13', upTo: 143 }];
const MARKETS = ['Broadway', 'Off-Broadway', 'London'];
const COUNTRY = { US: 'United States', GB: 'United Kingdom', CA: 'Canada', IN: 'India', AU: 'Australia', DE: 'Germany', FR: 'France', IE: 'Ireland', JP: 'Japan', BR: 'Brazil', MX: 'Mexico', ES: 'Spain', IT: 'Italy', NL: 'Netherlands' };
const NETWORK = { twitter: 'X', tiktok: 'TikTok', youtube: 'YouTube' };
const PAGE = { show: 'Show pages', guide: 'Guides', showtimes: 'Showtimes', comparison: 'Comparisons', browse: 'Best-of lists' };
const sourceName = (k) => (k === 'AI' ? 'AI assistants' : k);
const few = 'Too few';

const kpi = (label, value, fmt, series, pills, lines, extra = {}) => ({ type: 'kpi', label, value, fmt, series, pills, lines, ...extra });
const chart = (kind, x, series, fmt, label, extra = {}) => ({ type: 'chart', kind, x, series: series.map(([n, d, tone = 'c1']) => ({ n, d, tone })), fmt, label, xn: 'Week of', ...extra });
const table = (head, rows, extra = {}) => ({ type: 'table', head, rows, ...extra });
const note = (text) => ({ type: 'note', text });
const card = (id, title, sub, blocks, extra = {}) => ({ id, title, sub, blocks: blocks.filter(Boolean), ...extra });
const newShare = (r) => (r.known >= 20 ? pc(div(r.new, r.known), 0) : few);
const sumLast = (s) => sum(s.slice(-4)); const sumPrev = (s) => sum(s.slice(-8, -4));

/** How a page is named to the owner: a show by its title, a closed production marked as such. */
function pageNamer(shows) {
  const by = new Map(shows.map((s) => [s.slug, s])); const FIXED = { '/': 'Home page', '/off-broadway': 'Off-Broadway', '/west-end': 'West End', '/my-shows': 'My Shows', '/biz': 'Money pages' };
  return (path) => {
    const p = path.replace(/[?#].*$/, '').replace(/(.)\/$/, '$1'); const show = /^\/show\/([^/]+)$/.exec(p); const s = show && by.get(show[1]);
    if (s) return s.status === 'closed' ? `${s.title} (closed)` : s.title;
    if (show) return p; // no such show: its address, never a title guessed from it
    return FIXED[p] || p.split('/').pop().replace(/-/g, ' ').replace(/(^|\s)(?!(?:of|the|in|on|and|for)\b)\w/g, (c) => c.toUpperCase()).replace(/^\w/, (c) => c.toUpperCase()).replace('Off Broadway', 'Off-Broadway');
  };
}

/** A card over an optional source: says so when its numbers are not from today, or missing. */
function from(source, build) {
  if (!source) return null;
  if (!source.data) return { missing: true };
  const c = build(source.data);
  return source.fresh ? c : { ...c, stale: `These numbers are from ${dayLong(source.asOf)}. They could not be updated since.` };
}
function optional(id, title, source, build) {
  const c = from(source, build);
  return !c || c.missing ? card(id, title, '', [note('This source has not answered yet, so there is nothing to show.')]) : c;
}

function buildView({ m, aux, scores, shows, updated, takes, coverage, watch }) {
  const social = socialReport(aux, m.end); const ctx = { m, aux, scores, social, pageName: pageNamer(shows) }; const K = m.k; const x = m.starts.map(day); const fn = m.funnel; const { now, was } = fn; const C = m.customers;
  const bar = (s, fmt, label, extra) => chart('bar', x, [[label, s]], fmt, label, extra);
  const P = fn.periods; const px = P.map((p) => day(p.end)); const per28 = { xn: '28 days to' };

  // ---- 1 scoreboard
  const weekly = (id, label, k, fmt, [a, b], { trend = true, note: extra } = {}) => card(id, null, null, [kpi(label, F.FORMATS[fmt](k.last), fmt, { x, xn: 'Week of', d: k.s, from: k.from }, [weekPill(k), trend && k.trend !== undefined ? trendPill(k.trend) : null].filter(Boolean), [k.lo == null ? 'Too new for a usual level' : `Usual ${F.FORMATS[fmt](k.usual)}, range ${F.FORMATS[fmt](k.lo)} to ${F.FORMATS[fmt](k.hi)}`, `28 days: ${a}, was ${b}`, extra].filter(Boolean), { band: k.lo == null ? null : [k.lo, k.hi] })]);
  const weeksA = m.accounts.weeks; const ac = weeksA[weeksA.length - 1]; const ac4 = weeksA[weeksA.length - 5]; const mau = (w) => (w && w.mau != null ? n0(w.mau) : 'not tracked');
  const plain = (k) => ({ ...k, trend: undefined });
  const kpis = [
    weekly('kpi-commission', 'Ticket commission', K.pay, 'usd', [usd(K.pay.n28), usd(K.pay.b28)]),
    weekly('kpi-orders', 'Ticket orders', K.orders, 'int', [n0(K.orders.n28), n0(K.orders.b28)]),
    weekly('kpi-new-customers', 'Orders from new TodayTix customers', K.newOrders, 'int', [n0(K.newOrders.n28), n0(K.newOrders.b28)]),
    weekly('kpi-per-1000', 'Commission per 1,000 visitors', K.per1k, 'usd2', [usd2(1000 * div(K.pay.n28, now.vis)), usd2(1000 * div(K.pay.b28, was.vis))]),
    weekly('kpi-visitors', 'Weekly website visitors', K.visitors, 'int', [n0(now.vis), n0(was.vis)]),
    weekly('kpi-tappers', 'People who tapped a ticket link', K.tapped, 'int', [n0(now.tap), n0(was.tap)]),
    weekly('kpi-active-accounts', 'Active accounts', plain(K.activeAccounts), 'int', [mau(ac), mau(ac4)]),
    weekly('kpi-signups', 'New accounts', plain(K.signups), 'int', [n0(K.signups.n28), n0(K.signups.b28)]),
    weekly('kpi-daily', 'Daily active people on the website', K.dau, 'int', [`${n0(K.dau.n28 / 4)} a day`, n0(K.dau.b28 / 4)]),
    subscribersKpi(aux.subscribers), appKpi(aux.app, aux.appStore), coveredKpi(m, aux.money),
  ].filter(Boolean);
  const list = (items, tone) => ({ type: 'list', tone, items });
  const score = { id: 'score', nav: 'Scoreboard', title: 'How the business is doing', sub: 'Each bar is one week, 26 weeks in all. The light band is the usual range.', kpis, cards: [
    m.soFar && soFarCard(m.soFar),
    card('happened', 'What happened, and why', '', [list(whatHappened(ctx), 'gold')]),
    card('next', 'What I would do next', '', [list(whatNext(ctx), 'blue')]),
  ].filter(Boolean) };
  if (score.cards.length === 3) score.cards[0].wide = true;

  // ---- 2 funnel
  const S = fn.steps; const ratio = (a, b) => P.map((p) => div(p[a], p[b])); const max = now.vis || 1;
  const step = (label, key, text, s, series, fmt) => ({ label, now: n0(now[key]), was: n0(was[key]), width: Math.max(0.006, now[key] / max), text, pill: s ? stepPill(s) : null, series: { x: px, xn: '28 days to', d: series }, fmt });
  const of = (s, what) => [`${pc(s.now)}`, `of ${what}, was ${pc(s.before)}`];
  const rateNote = (s, n, what) => `${pc(s.before)} to ${pc(s.now)} ${Math.abs(s.z) >= 3 ? 'is a real change.' : Math.abs(s.z) >= 2 ? `is probably a real change, but on ${n0(n)} ${what} it is not certain yet.` : 'is within normal noise.'}`;
  const share = (a, b, min = 10) => (a < min ? 'too few' : pc(div(a, b)));
  const segment = (r, label) => [{ v: label, s: `${n0(r.vis)} visitors, was ${n0(r.visB)}` }, { v: pc(div(r.tap, r.vis)), s: `was ${share(r.tapB, r.visB)}` }, { v: n0(r.now.orders), s: `${n0(r.now.new)} new` }, { v: usd(r.now.pay), s: r.half.orders >= 30 ? `${usd2(1000 * div(r.half.pay, r.vis6))} per 1,000` : 'too few to rate' }];
  const unmatched = now.orders - sum(fn.source.map((s) => s.now.orders));
  const rate = (t) => div(t.pay, t.amt); const newValue = (o) => div(o.new.amt, sum(Object.values(o).map((t) => t.amt)));
  const pays = (fn.sellers.TodayTix || 0) + (fn.sellers.SeatPlan || 0);
  const weekRow = (label, k, f) => [{ v: label, p: weekPill(k) }, f(k.last), { v: k.usual < 100 && f === n0 ? n1(k.usual) : f(k.usual), s: `${f(k.lo)} to ${f(k.hi)}` }];
  const funnel = { id: 'funnel', nav: 'Ticket funnel', title: 'From visitor to paid ticket', sub: `The 28 days to ${dayLong(m.end)} against the 28 days before. Website only. The small line on each step is its rate over six 28-day periods.`, cards: [
    card('funnel-steps', null, null, [{ type: 'funnel', steps: [
      step('Visited the site', 'vis', ['', 'Everyone who came'], null, P.map((p) => p.vis), 'int'),
      step('Opened a show page', 'show', of(S.show, 'visitors'), S.show, ratio('show', 'vis'), 'pct1'),
      step('Tapped a ticket link', 'tap', of(S.tap, 'visitors'), S.tap, ratio('tap', 'vis'), 'pct1'),
      step('Tapped a link that pays us', 'paid', of(S.paid, 'tappers'), S.paid, ratio('paid', 'tap'), 'pct1'),
      step('Bought tickets', 'buyers', of(S.buy, 'those'), S.buy, ratio('buyers', 'paid'), 'pct1'),
    ] }, note(`${times(now.buyers, 'buyer')} placed ${times(now.orders, 'order')} (was ${n0(was.orders)}) worth ${usd(now.amt)} and earned ${usd(now.pay)} (was ${usd(was.pay)}). That is ${usd2(div(now.pay, now.paid))} for each person who tapped a paying link (was ${usd2(div(was.pay, was.paid))}), and ${usd2(div(now.pay, now.orders))} an order (was ${usd2(div(was.pay, was.orders))}).`)], { wide: true }),
    card('funnel-week', 'Last week', 'Monday to Sunday, beside the usual week.', [table(['', 'Last week', 'Usual'], [weekRow('Visitors', K.visitors, n0), weekRow('Opened a show page', K.opened, n0), weekRow('Tapped a ticket link', K.tapped, n0), weekRow('Tapped a link that pays us', K.paying, n0), weekRow('Ticket orders', K.orders, n0), weekRow('Commission', K.pay, usd)])]),
    card('tap-rate', 'Share of visitors who tap a ticket link', `Six 28-day periods, by end date. ${rateNote(S.tap, now.tap, 'people')}`, [chart('line', px, [['Tapped a ticket link', ratio('tap', 'vis')]], 'pct1', 'Share of visitors who tap a ticket link', per28)]),
    card('buy-rate', 'Share of paying-link tappers who buy', `Same six periods. ${rateNote(S.buy, now.buyers, 'buyers')}`, [chart('line', px, [['Bought', ratio('buyers', 'paid')]], 'pct1', 'Share of tappers who buy', per28)]),
    card('orders-weekly', 'Orders each week', '', [bar(K.orders.s, 'int', 'Orders')]),
    card('tappers-weekly', 'People tapping a ticket link each week', '', [bar(K.tapped.s, 'int', 'People')]),
    card('funnel-source', 'The funnel by where people came from', '28 days for visitors, taps and orders. “New” is orders from people new to TodayTix. “Per 1,000” is commission per 1,000 visitors over 24 weeks, because 28 days is too few orders to compare.', [table(['Source', 'Tapped a link', 'Orders', 'Commission'], fn.source.filter((s) => s.vis >= 60).map((s) => segment(s, sourceName(s.k)))), note(`“Direct” means typed in, bookmarked, or a source the browser hid.${unmatched > 0 ? ` ${times(unmatched, 'order')} could not be tied to a source.` : ''}`)], { wide: true }),
    card('funnel-device', 'The funnel by device', '28 days, with 24 weeks for commission per 1,000 visitors.', [table(['Device', 'Tapped a link', 'Orders', 'Commission'], fn.device.filter((s) => s.k === 'Mobile' || s.k === 'Desktop').map((s) => segment(s, s.k)))]),
    card('sellers', 'Sellers', 'Taps in 28 days. Only TodayTix and SeatPlan pay you. The small percentage is commission as a share of the ticket price.', [
      table(['Seller', 'Taps', 'Orders', 'Earned'], Object.entries(fn.sellers).filter(([k, v]) => k !== 'Unknown' && v >= 10).sort((a, b) => b[1] - a[1]).map(([k, v]) => { const o = fn.sellerOrders[k] || { orders: 0, pay: 0, amt: 0 }; return [k, n0(v), ...(k === 'TodayTix' || k === 'SeatPlan' ? [n0(o.orders), o.amt ? { v: usd(o.pay), s: pc(rate(o)) } : usd(0)] : ['–', 'Does not pay'])]; })),
      note(`${C.app28.orders ? `The TodayTix orders include ${n0(C.app28.orders)} from the iPhone app that earned ${usd(C.app28.pay)}. ` : ''}Across all orders you earned ${pc(rate(C.all.now))} of the ticket price, was ${pc(rate(C.all.before))}. New customers, who pay you more, were ${pc(newValue(C.now), 0)} of sales by value, was ${pc(newValue(C.before), 0)}. ${pc(1 - div(pays, fn.tapsTotal), 0)} of all taps go to sellers that do not pay you.`)]),
  ] };

  // ---- 3 customers
  const half = (label, k) => { const a = C.now[k]; const b = C.before[k]; const h = C.half[k]; const each = (t, f = usd2) => (t.orders ? f(div(t.pay, t.orders)) : '–'); const sale = (t) => (t.orders ? usd(div(t.amt, t.orders)) : '–'); return { label, value: usd(a.pay), sub: `commission, was ${usd(b.pay)}`, rows: [['Orders', n0(a.orders)], ['Before', n0(b.orders)], ['Per order', each(a)], ['Before', each(b)], ['26 weeks', each(h)], ['Avg sale', sale(a)], ['Before', sale(b)]] }; };
  const ns = (o) => div(o.new.orders, o.new.orders + o.existing.orders); const z = zTest(C.now.new.orders, C.now.new.orders + C.now.existing.orders, C.before.new.orders, C.before.new.orders + C.before.existing.orders);
  const place = (r, name) => [{ v: name, s: times(r.orders, 'order') }, newShare(r), usd(r.pay), usd2(div(r.pay, r.orders))];
  const ny = C.region.find((r) => r.k === 'NY' || r.k === 'New York'); const gb = C.country.find((r) => r.k === 'GB' || r.k === 'United Kingdom');
  const customers = { id: 'cust', nav: 'Customers', title: 'New and existing TodayTix customers', sub: 'TodayTix pays 5% when the buyer is new to them and 1% when they are not. So new customers drive your revenue.', cards: [
    card('new-existing', 'Last 28 days', '', [{ type: 'split', items: [half('New to TodayTix', 'new'), half('Existing customers', 'existing')] },
      note(`New customers were ${pc(ns(C.now), 0)} of orders where we can tell, against ${pc(ns(C.before), 0)} before and ${pc(ns(C.half), 0)} over 26 weeks: ${Math.abs(z) >= 3 ? 'a real change' : Math.abs(z) >= 2 ? 'probably a real change' : 'steady'}. Another ${times(C.now.zero.orders, 'order')} worth ${usd(C.now.zero.amt)} paid you nothing, usually because of a promo code (${times(C.half.zero.orders, 'order')} and ${usd(C.half.zero.amt)} of sales in 26 weeks)${C.now.unknown.orders ? `, and ${n0(C.now.unknown.orders)} have no type yet` : ''}.`)]),
    card('new-existing-week', 'Last week', 'Monday to Sunday, beside the usual week.', [table(['', 'Last week', 'Usual'], [weekRow('New customer orders', K.newOrders, n0), weekRow('Existing customer orders', K.existingOrders, n0), weekRow('New customer commission', K.newPay, usd), weekRow('Existing customer commission', K.existingPay, usd)]), note(`${K.orders.last > K.newOrders.last + K.existingOrders.last ? `Another ${times(K.orders.last - K.newOrders.last - K.existingOrders.last, 'order')} paid nothing or ${K.orders.last - K.newOrders.last - K.existingOrders.last === 1 ? 'has' : 'have'} no type yet. ` : ''}${C.repeat.length ? `${times(C.repeat.length, 'buyer')} placed more than one order last week. The most was ${n0(C.repeat[0])}.` : 'Nobody placed more than one order last week.'}`)]),
    card('orders-by-type', 'Orders each week', '', [chart('stack', x, [['New', C.weekly.new], ['Existing', C.weekly.existing, 'c2'], ['Paid nothing or unknown', C.weekly.other, 'gray']], 'int', 'Orders by customer type each week')]),
    card('commission-by-type', 'Commission each week', '', [chart('stack', x, [['New', C.weekly.newPay], ['Existing', C.weekly.existingPay, 'c2']], 'usd', 'Commission by customer type each week')]),
    card('by-market', 'By market', '26 weeks. “Not known” is an order we could not match to a tap.', [table(['Market', 'New share', 'Earned', 'Per order'], C.market.map((r) => place(r, r.k)))]),
    card('by-source', 'By source', '26 weeks. Orders we could not tie to a visit are left out.', [table(['Source', 'New share', 'New orders', 'Earned'], fn.source.filter((s) => s.sixMonths.orders >= 6).sort((a, b) => b.sixMonths.new - a.sixMonths.new).map((s) => [{ v: sourceName(s.k), s: times(s.sixMonths.orders, 'order') }, newShare(s.sixMonths), n0(s.sixMonths.new), usd(s.sixMonths.pay)]))]),
    card('by-place', 'By where the buyer lives', `26 weeks.${ny ? ` ${pc(div(ny.orders, C.all.half.orders), 0)} of orders come from New York State.` : ''} Places with few orders are not a ranking.`, [table(['Place', 'New share', 'Earned', 'Per order'], [...[...C.region].filter((r) => r.k !== 'Not known').sort((a, b) => b.orders - a.orders).slice(0, 5).map((r) => place(r, r.k === 'NY' ? 'New York' : r.k)), ...(gb ? [place(gb, 'United Kingdom')] : [])])]),
    card('by-page', 'By page they tapped from', '26 weeks. Pages with 20 or more orders.', [table(['Page', 'New share', 'Earned', 'Per order'], C.page.filter((r) => r.orders >= 20).map((r) => place(r, PAGE[r.k] || r.k)))]),
  ] };

  // ---- 4 money
  const money = moneySection(m, aux.money, K);
  addCostWeek(money.cards, aux.costWeek);
  if (takes) money.cards.push(takesCard(takes));
  if (coverage) money.cards.push(usageCoverageCard(coverage));

  // ---- 5 shows
  const g = m.shows.groups; const cellOf = (k) => { const t = g[k]; return t && t.viewers >= 100 ? { v: n1(100 * div(t.tapped, t.viewers)), s: `${n0(t.viewers)} viewers` } : few; };
  const showsSec = { id: 'shows', nav: 'Shows', title: 'Which shows earn', sub: '28 days, open shows. Viewers are people who opened the show page on the website.', cards: [
    card('top-shows', 'Top earners', 'Most rest on a handful of orders, so read this as a list of what sold, not a ranking. “Tapped” is people who tapped that show’s ticket link anywhere on the site.', [table(['Show', 'Tapped', 'Orders', 'New', 'Earned'], m.shows.top.map((r) => [{ v: r.title, s: `${r.market}, ${n0(r.viewers)} viewers` }, n0(r.tapped), n0(r.orders), n0(r.new), usd(r.pay)]))], { wide: true }),
    card('low-shows', 'Many viewers, few ticket taps', '“Score” is our Critic Score. Compared with shows in the same market at the same stage (opened in the last 8 weeks, or running longer). “Similar shows” is how many taps those shows would get from the same viewers. Every gap here is well beyond normal noise.', [m.shows.low.length ? table(['Show', 'Score', 'Viewers', 'Tapped', 'Similar shows'], m.shows.low.map((r) => [{ v: r.title, s: `${r.market}, ${r.stage}` }, scores[r.id] != null ? n0(scores[r.id]) : '–', n0(r.viewers), n0(r.tapped), n0(r.similar)])) : note('No show stands out this time.'), note('A show’s opening night brings review readers who are not buying, which explains part of a new show’s gap.')], { wide: true }),
    card('interest', 'Ticket interest by market and stage', 'People tapping its ticket link for every 100 people who opened the show page, 28 days.', [table(['Market', 'Just opened', 'Running longer'], MARKETS.map((k) => [k, cellOf(`${k}|just opened`), cellOf(`${k}|running`)]))], { wide: true }),
  ] };

  const view = { version: 1, end: m.end, today: m.today, updated, sub: `Week of ${dayLong(addDays(m.end, -6))} to ${dayLong(m.end)}, ${m.end.slice(0, 4)}. “Usual” is the 8 weeks before. You and test accounts are left out.`,
    sections: [score, funnel, customers, money, showsSec, activeSection(m, aux), trafficSection(m, aux, ctx, x, watch), social, accountsSection(m, x), appSection(m, aux), aboutSection(m, aux)].filter(Boolean) };
  return view;
}

function soFarCard(s) {
  const span = s.days === 1 ? dayLong(s.to) : `${dayLong(s.from)} to ${dayLong(s.to)}`; const f = { usd, n0: (v) => n0(v) };
  const row = (label, k, fmt) => { const v = s[k]; return [{ v: label, p: v.now > v.hi ? pill('▲ Above usual', 'good') : v.now < v.lo ? pill('▼ Below usual', 'bad') : pill('Normal') }, fmt(v.now), { v: v.usual < 20 && fmt === f.n0 ? n1(v.usual) : fmt(v.usual), s: `${fmt(v.lo)} to ${fmt(v.hi)}` }]; };
  return card('so-far', 'This week so far', `${span}, beside the same ${s.days === 1 ? 'day' : 'days'} in the 8 weeks before. Recent orders can still arrive late.${s.days === 1 ? ' One day is little to go on.' : ''}`, [table(['', 'So far', 'Usual by now'], [row('Ticket commission', 'pay', usd), row('Ticket orders', 'orders', f.n0), row('Orders from new customers', 'newOrders', f.n0), row('Website visitors', 'visitors', f.n0), row('People who tapped a ticket link', 'tapped', f.n0), row('New accounts', 'signups', f.n0)])]);
}

const imported = (end, days) => { const n = sum(IMPORTS.filter((i) => i.week <= end && i.week > addDays(end, -days)).map((i) => i.upTo)); return n ? n0(n) : null; };
function subscribersKpi(src) {
  if (!src || !src.data) return null;
  const keys = Object.keys(src.data).sort(); const t = keys.map((k) => src.data[k].us + src.data[k].we); const n = t.length - 1; const d = (a, b) => { const v = t[a] - t[b]; return `${v < 0 ? '−' : '+'}${n0(Math.abs(v))}`; }; const imp = imported(keys[n], 28);
  return card('kpi-subscribers', null, null, [kpi('Email subscribers', n0(t[n]), 'int', { x: keys.map(day), xn: 'Week to', d: t }, [pill(`${d(n, n - 1)} last week`)], [`28 days: ${d(n, n - 4)}, was ${d(n - 4, n - 8)}`, imp && `Up to ${imp} of those were imported`].filter(Boolean))], { stale: src.fresh ? undefined : `From ${day(src.asOf)}` });
}
/** Last week's downloads in words. Apple reports a day or two late, so a week that is not all in says so. */
function downloads(store, end) {
  const days = store && store.data && store.fresh ? Object.entries(store.data.byDate).filter(([d]) => d > addDays(end, -7)).sort() : []; if (!days.length) return null;
  const upTo = days[days.length - 1][0]; const n = times(sum(days.filter(([d]) => d <= end).map((e) => e[1])), 'download');
  return upTo < end ? `${n} last week to ${day(upTo)}` : `${n} last week`;
}
function appKpi(src, store) {
  if (!src || !src.data) return null;
  const { weeks, days } = src.data; const w = weeks[weeks.length - 1]; const many = weeks.length >= 5; const k = many && level(Array(26 - weeks.length).fill(0).concat(weeks.map((a) => a.wau)), { from: 26 - weeks.length });
  const dl = downloads(store, w.end);
  return card('kpi-app', null, null, [kpi('People using the iPhone app', n0(w.wau), 'int', many ? { x: weeks.map((a) => day(addDays(a.end, -6))), xn: 'Week of', d: weeks.map((a) => a.wau) } : { x: days.map((a) => day(a.date)), xn: 'Day', d: days.map((a) => a.people) }, [many ? weekPill(k) : pill(weeks.length === 1 ? 'First full week' : `Week ${weeks.length}`)], [dl, many ? `Usual ${n0(k.usual)}, range ${n0(k.lo)} to ${n0(k.hi)}` : `Bars are days, from ${dayLong(days[0].date)}`].filter(Boolean))], { stale: src.fresh ? undefined : `From ${day(src.asOf)}` });
}
function coveredKpi(m, src) {
  if (!src || !src.data) return null;
  const L = lastMonth(m, src.data); const full = src.data.months.slice(0, -1); if (!L.cost) return null; const name = monLong(`${L.month}-01`);
  return card('kpi-covered', null, null, [kpi('Running costs covered by commission', pc(L.covered, 0), 'pct0', { x: full.map((t) => mon(`${t.month}-01`)), xn: 'Month', d: full.map((t) => div((m.months[t.month] || { pay: 0 }).pay, t.cost)) }, [pill(name)], [L.gap > 0 ? `${usd(L.gap)} short` : `${usd(-L.gap)} over`, `${pc(L.coveredAll, 0)} with Anthropic overage. Bars are months`])], { stale: src.fresh ? undefined : `From ${day(src.asOf)}` });
}

function usageCoverageCard(g) {
  const name = 'Claude usage for merged work';
  if (g.unavailable) return card('money-sessions', name, '', [note(g.conflict
    ? 'Two records disagree about the same change. Usage is unknown.'
    : 'Usage records are missing or could not be checked.')]);
  const range = day(g.from) + ' to ' + day(g.to) + ' by the dates in the work and usage records.';
  return card('money-sessions', name, range, [
    g.sessions > 0 && table(['Cloud sessions', 'Recorded'], [
      ['With a price that week', n0(g.priced) + ' of ' + n0(g.sessions)],
      ['No reading by the end of the week', n0(g.never)],
      ['Last reading before the last merge day', n0(g.older)],
      ['Usage recorded that week', g.usd == null ? 'Unknown' : usd2(g.usd)],
    ]),
    g.sessions > 0 && note('One session can land several changes. Usage comes from increases in cumulative session readings and can include work from earlier days. Missing or early readings can understate it. Credit purchases stay separate.'),
    g.unlinked > 0 && note(n0(g.unlinked) + ' of ' + n0(g.changes) + ' cloud changes could not be linked to a session.'),
    g.daysWithAudit < 7 && note('Merge checks covered ' + g.daysWithAudit + ' of 7 days.'),
    !g.sessions && note('No linked sessions found. Usage is unknown.'),
  ]);
}

function takesCard(t) {
  const range = day(t.from) + ' to ' + day(t.to);
  if (!t.priced) return card('money-takes', 'Critic and audience lists', range, [
    note('No runs had complete usage and price records. Weekly cost is unknown.'),
  ]);
  const price = t.usd > 0 && t.usd < 0.01 ? 'Under $0.01' : usd2(t.usd);
  return card('money-takes', 'What the critic and audience lists cost',
    range + '. Only runs with complete records count here. Credit purchases stay separate.', [
      table(['Measure', 'Recorded'], [
        ['Days with complete records', t.days + ' of 7'], ['Model requests', n0(t.calls)], ['Lists written', n0(t.made)],
        ['Matching lists selected for refresh', n0(t.matched)],
        ['Reused without a model call', n0(t.skipped)],
        ['Estimated usage for ' + n0(t.priced) + (t.priced === 1 ? ' run' : ' runs'), price],
      ]),
      t.gaps > 0 && note(n0(t.gaps) + (t.gaps === 1 ? ' run has' : ' runs have') +
        ' incomplete records. All figures exclude them.'),
      t.failed > 0 && note(n0(t.failed) + (t.failed === 1 ? ' list could not be generated.' : ' lists could not be generated.')),
    ]);
}

/** Last week's costs after the monthly picture, and last week's scraping beside the monthly scraping. */
function addCostWeek(cards, src) {
  if (!src) return;
  const mine = src.data ? costCards(src.data) : [card('cost-week', 'Costs last week', '', [note('This source has not answered yet, so there is nothing to show.')])];
  if (src.data && !src.fresh) for (const c of mine) c.stale = `These costs are from ${dayLong(src.asOf)}. They could not be updated since.`;
  const after = (id, list) => { const i = cards.findIndex((c) => c.id === id); cards.splice(i < 0 ? cards.length : i + 1, 0, ...list); };
  after('money-scraping', mine.filter((c) => c.id === 'scraping-week')); after('money-months', mine.filter((c) => c.id !== 'scraping-week'));
}

function moneySection(m, src, K) {
  const sec = { id: 'money', nav: 'Money', title: 'Commission against costs', sub: 'Commission counts in the month the ticket sold, paid out or not. Costs come from your receipts and leave out Anthropic overage.' };
  if (!src || !src.data) return { ...sec, cards: [card('money-months', 'Month by month', '', [note('Costs have not answered yet, so there is nothing to show.')])] };
  const M = src.data; const pay = (k) => (m.months[k] || { pay: 0, pending: 0 }); const name = (k) => mon(`${k}-01`); const long = (k) => monLong(`${k}-01`); const last = M.months[M.months.length - 2]; const cur = M.months[M.months.length - 1]; const L = lastMonth(m, M); const isCur = (t) => t === cur;
  const stale = src.fresh ? undefined : `Costs are from ${dayLong(src.asOf)}. They could not be updated since.`; const C2 = (...a) => { const c = card(...a); if (stale) c.stale = stale; return c; };
  const top = M.vendorsLast.slice(0, 8); const nowOf = (k) => (M.vendorsNow.find((v) => v.key === k) || { amount: 0 }).amount; const month = K.pay.usual * 52 / 12; const newMonth = K.newOrders.usual * 52 / 12;
  const scr = M.months.map((t) => sum(Object.values(t.scraping))); const full = scr.slice(0, -1); const s1 = full[full.length - 1]; const before = full.slice(0, -1); const suppliers = [...new Set([...Object.keys(last.scraping), ...Object.keys(cur.scraping)])];
  const paid = M.months.filter((t) => pay(t.month).pay > 0); const waiting = (t) => pay(t.month).pending; const settled = (t) => pay(t.month).pay - pay(t.month).pending; const group = (l) => (l.length > 1 ? `${long(l[0].month)} to ${long(l[l.length - 1].month)}` : long(l[0].month)); const pend = paid.filter((t) => waiting(t) >= 0.5); const conf = paid.filter((t) => settled(t) >= 0.5);
  return { ...sec, cards: [
    C2('money-chart', 'Commission and running costs by month', `${long(cur.month)} is not finished, and some of its bills have not arrived.`, [chart('bar', M.months.map((t) => name(t.month)), [['Commission', M.months.map((t) => pay(t.month).pay)], ['Running costs', M.months.map((t) => t.cost), 'c2']], 'usd', 'Commission and running costs by month', { xn: 'Month', partialLast: true })]),
    C2('money-months', 'Month by month', '', [table(['Month', 'Commission', 'Running costs', 'Gap', 'Covered', 'Anthropic overage'], [...M.months].reverse().map((t) => { const p = pay(t.month).pay; return [isCur(t) ? { v: name(t.month), s: 'Some bills still to come' } : name(t.month), usd(p), usd(t.cost), isCur(t) ? 'Too early' : p >= t.cost ? `+${usd(p - t.cost)}` : `−${usd(t.cost - p)}`, isCur(t) ? '' : pc(div(p, t.cost), 0), usd(t.overage)]; }), { min: 440 })]),
    C2('money-pending', 'Confirmed or still pending', 'TodayTix confirms orders weeks after the sale.', [table(['Sold in', 'Commission', 'Status'], [pend.length && [group(pend), usd(sum(pend.map(waiting))), 'Pending'], conf.length && [group(conf), usd(sum(conf.map(settled))), 'Confirmed']].filter(Boolean))]),
    C2('money-suppliers', 'Where the money goes', `Biggest running costs, by receipt date. A $0 means the ${long(cur.month)} bill has not arrived.`, [table(['Supplier', long(last.month), `${long(cur.month)} so far`], [...top.map((v) => [v.vendor.replace(/ \(.*/, ''), usd(v.amount), usd(nowOf(v.key))]), ['Everything else', usd(last.cost - sum(top.map((v) => v.amount))), usd(cur.cost - sum(top.map((v) => nowOf(v.key))))]])]),
    C2('money-scraping', 'Scraping costs', `${usd(s1)} in ${long(last.month)}, ${pc(div(s1, last.cost), 0)} of running costs. ${s1 > Math.max(...before) ? 'That is the highest of the last six months.' : s1 < Math.min(...before) ? 'That is the lowest of the last six months.' : `Inside its usual range: ${usd(Math.min(...before))} to ${usd(Math.max(...before))} a month in the five months before.`} ${long(cur.month)} is not finished.`, [chart('bar', M.months.map((t) => name(t.month)), [['Scraping', scr]], 'usd', 'Scraping costs by month', { xn: 'Month', partialLast: true }), table(['Supplier', long(last.month), `${long(cur.month)} so far`], suppliers.map((v) => [v, usd(last.scraping[v] || 0), usd(cur.scraping[v] || 0)]))]),
    month > 0 && C2('money-break-even', 'What it would take to break even', `At ${long(last.month)} cost levels and your usual week of the last two months.`, [table(['', ''], [['Running costs a month', usd(L.cost)], ['Commission in a usual month', usd(month)], ['Commission needed', `${n1(div(L.cost, month))} times usual`], ['New customer orders in a usual month', n0(newMonth)], ['New customer orders needed a month', n0(newMonth * div(L.cost, month))]]), note('Assumes existing customers grow in step. Overage is left out.')]),
  ].filter(Boolean) };
}

function activeSection(m, aux) {
  const A = m.active; const W = m.accounts.weeks; const a = W[W.length - 1]; const b = W[W.length - 2]; const c = W[W.length - 5]; const R = A.roll[A.roll.length - 1]; const Q = A.roll[A.roll.length - 2]; const x = m.starts.map(day); const ret = (r) => r.stayed + r.wereNew + r.back;
  const st = (p, q) => (q ? pc(p / q, 0) : '–'); const app = aux.app && aux.app.data; const aw = app && app.weeks[app.weeks.length - 1]; const bw = app && app.weeks[app.weeks.length - 2]; const was = (v, f = n0) => (v == null ? undefined : `was ${f(v)}`); const g = ret(R) - ret(Q); const real = Math.abs(g) >= 3 * Math.sqrt(ret(R) + ret(Q));
  const signs = (rows) => rows.map(([l, p, q, pn, qn]) => [l, pn ? { v: `+${n0(p)}`, s: `${st(p, pn)} of them` } : `+${n0(p)}`, qn ? { v: `+${n0(q)}`, s: `${st(q, qn)} of them` } : `+${n0(q)}`]);
  const co = A.cohorts || []; const f = co[co.length - 1]; const l = co[0]; const cz = f && l && l !== f ? zTest(l.b28, l.n, f.b28, f.n) : 0;
  const ag = m.accounts.cohorts; const done = ag.filter((k) => k.d7 != null); const lastA = done[done.length - 1]; const firstMonth = app && app.monthFrom;
  return { id: 'active', nav: 'Active people', title: 'Daily, weekly and monthly active people', sub: `Daily is the average day last week. Monthly is the last 28 days. “Was” is the week before for daily and weekly, and the 28 days before for monthly. DAU ÷ MAU shows how often people come back.${app && aw.mau == null ? ` The app’s first full month ends ${dayLong(firstMonth)}.` : ''}`, cards: [
    card('dau-wau-mau', null, null, [table(['', 'Daily (DAU)', 'Weekly (WAU)', 'Monthly (MAU)'], [
      [{ v: 'Website', s: `DAU ÷ MAU ${st(A.dau[LAST], R.visitors)}` }, { v: n0(A.dau[LAST]), s: was(A.dau[LAST - 1]) }, { v: n0(A.weekly[LAST]), s: was(A.weekly[LAST - 1]) }, { v: n0(R.visitors), s: was(Q.visitors) }],
      a && [{ v: 'Accounts', s: a.mau ? `DAU ÷ MAU ${st(a.dau, a.mau)}` : undefined }, { v: n0(a.dau), s: was(b && b.dau) }, { v: n0(a.wau), s: was(b && b.wau) }, a.mau == null ? 'Too new' : { v: n0(a.mau), s: was(c && c.mau) }],
      aw && [{ v: 'iPhone app', s: aw.mau ? `DAU ÷ MAU ${st(aw.dau, aw.mau)}` : undefined }, { v: n1(aw.dau), s: was(bw && bw.dau, n1) }, { v: n0(aw.wau), s: was(bw && bw.wau) }, aw.mau == null ? app.soFar == null ? 'Too new' : { v: n0(app.soFar), s: `since ${day(APP_FROM)}` } : { v: n0(aw.mau) }],
    ].filter(Boolean))], { wide: true }),
    card('website-daily', 'Website: daily active people', 'Average day in each week.', [chart('line', x, [['Daily average', A.dau]], 'int', 'Website daily active people')]),
    card('accounts-active', 'Accounts: weekly and monthly active', '', [chart('line', W.map((w) => day(w.end)), [['Monthly', W.map((w) => w.mau)], ['Weekly', W.map((w) => w.wau), 'c2']], 'int', 'Accounts weekly and monthly active', { xn: 'Week to' })]),
    card('website-regulars', 'Website: are regulars growing?', `${real ? (g > 0 ? 'Yes.' : 'No, they are shrinking.') : 'Steady: the change is within normal noise.'} Returning visitors are people first seen before the 28 days began.`, [table(['', 'Last 28 days', '28 days before'], [['Regulars at the start', n0(R.before), n0(Q.before)], ...signs([['Stayed', R.stayed, Q.stayed, R.before, Q.before], ['Were new last time', R.wereNew, Q.wereNew], ['Back after a longer gap', R.back, Q.back]]), [{ v: 'Returning visitors now', b: true }, { v: n0(ret(R)), b: true }, { v: n0(ret(Q)), b: true }]])]),
    a && b && card('accounts-stayed', 'Accounts: who joined, stayed and left', 'Weekly active accounts.', [table(['', 'Last week', 'Week before'], [['Active the week before', n0(a.prev), n0(b.prev)], ...signs([['Stayed', a.kept, b.kept, a.prev, b.prev], ['New', a.new, b.new], ['Back after a gap', a.back, b.back]]), ['Did not come back', `−${n0(a.lost)}`, `−${n0(b.lost)}`], [{ v: 'Active now', b: true }, { v: n0(a.wau), b: true }, { v: n0(b.wau), b: true }]])]),
    co.length > 0 && card('website-return', 'Do new visitors come back?', 'Share of first-time website visitors who returned. A minimum, because Safari hides some returns.', [table(['First visit', 'People', 'Within 7 days', 'Within 28 days'], co.map((k) => [`${day(k.from)} to ${day(k.to)}`, n0(k.n), pc(div(k.b7, k.n)), pc(div(k.b28, k.n))])), note(`${cz >= 3 ? 'Rising' : cz <= -3 ? 'Falling' : 'Steady'}: ${pc(div(f.b28, f.n))} came back within 28 days in the oldest group, ${pc(div(l.b28, l.n))} in the newest.`)]),
    ag.length > 0 && card('accounts-return', 'Do new accounts come back?', 'Share of new accounts active again.', [table(['Joined', 'Next day', 'Within 7 days', 'Days 8 to 28'], ag.map((k) => [{ v: k.whole ? monLong(k.from) : `${day(k.from)} to ${day(k.to)}`, s: times(k.size, 'account') }, ...[k.d1, k.d7, k.d28].map((d) => (d == null ? 'Not yet' : st(d, k.size)))])), lastA && note(`Of ${groupName(lastA)}, ${st(lastA.d7, lastA.size)} came back within a week.${done.length > 1 && done.slice(0, -1).every((k) => zTest(lastA.d7, lastA.size, k.d7, k.size) >= 2) ? ' That is better than every group before it.' : done.length > 1 ? ' With groups this small, gaps of up to about 10 points can be luck.' : ''}`)]),
  ].filter(Boolean) };
}

function trafficWatchCard(w) {
  const title = 'Unusual browsing';
  if (w.unavailable) return card('traffic-watch', title, '', [note('Too little traffic, missing dates or incomplete page and ticket tracking. No comparison this week.')]);
  const dates = day(w.from) + ' to ' + day(w.to) + ' in New York. Measured before the usual traffic filters, excluding visits tagged as the owner.';
  const result = w.latest
    ? 'Last sustained rise in this window ran from ' + day(w.latest.from) + ' to ' + day(w.latest.to) + '. Check hosting logs for those dates.'
    : 'No sustained rise on the days checked.';
  return card('traffic-watch', title, dates, [
    note(result),
    w.checked < 7 && note('Only ' + w.checked + ' of 7 days had enough traffic, ticket tracking and comparable weekdays. Totals exclude the other days.'),
    table(['Page views', w.checked + ' days checked'], [
      ['Enough detail to check', n0(w.measured) + ' of ' + n0(w.total)],
      ['Unusual browsing pattern', n0(w.flagged) + ' (' + pc(div(w.flagged, w.measured), 1) + ')'],
      ['Set aside because of ticket interest', n0(w.withheld)],
    ]),
    w.spread > 0 && note('One group reached ' + n0(w.spread) + ' different pages in a day.'),
    note('The check looks for groups with mostly direct, single-page visits across many pages. It sets aside any group with a ticket tap from the same browser that day. A rise must last two days and at least double the usual share for those weekdays in the prior four weeks, up at least two percentage points.'),
    note('Page tracking can miss readers, clicks and automated downloads. It cannot prove scraping or show the load on the server. This check blocks nobody.'),
  ]);
}

function trafficSection(m, aux, ctx, x, watch) {
  const T = m.traffic; const tot = [sumLast(T.visits), sumPrev(T.visits)]; const secTot = [sumLast(T.sectionTotal), sumPrev(T.sectionTotal)];
  const mix = (group, total, min, name = (k) => k, dim) => Object.entries(group).filter(([, r]) => sumLast(r.s) >= min).sort((a, b) => sumLast(b[1].s) - sumLast(a[1].s)).map(([k, { s, v }]) => {
    const a = sumLast(s); const b = sumPrev(s); const d = div(a, total[0]) < 0.1 ? 1 : 0; const why = v && v.recent && T.why[`${dim}:${k}`] ? driver(T.why[`${dim}:${k}`], v.recent) : null;
    return [{ v: name(k), p: why && why.kind === 'one-person' ? pill('One heavy user') : sharePill(v) }, { v: n0(a), s: `was ${n0(b)}` }, { v: pc(div(a, total[0]), d), s: `was ${pc(div(b, total[1]), d)}` }];
  });
  const src = T.sources; const main = ['Google', 'Direct', 'Other search'].filter((k) => src[k]); const rest = x.map((_, i) => sum(Object.keys(src).filter((k) => !main.includes(k)).map((k) => src[k].s[i]))); const months = T.months.slice(-9); const lastDay = +m.end.slice(8); const partial = addDays(m.end, 1).slice(0, 7) === m.end.slice(0, 7);
  const email = m.funnel.source.find((s) => s.k === 'Email'); const social = src.Social;
  return { id: 'traffic', nav: 'Traffic', title: 'Where visitors come from', sub: 'Visits over 28 days beside the 28 before. “Was” is the 28 days before. The label under each name is the longer trend: whether its share of the total has really moved.', cards: [
    card('visits-by-source', 'Visits by source each week', '', [chart('stack', x, [...main.map((k, i) => [k, src[k].s, `c${i + 1}`]), ['Everything else', rest, 'gray']], 'int', 'Visits by source each week')]),
    T.levels.length > 0 && card('traffic-levels', 'Is traffic growing?', 'A typical week. “Now” is the last 4 weeks, “Before” the 8 before those, and “Earlier” is 2 to 6 months ago.', [table(['', 'Now', 'Before', 'Earlier'], T.levels.map((v) => [{ v: v.name, p: trendPill(v) }, (v.rate ? n1 : n0)(v.now), (v.rate ? n1 : n0)(v.before), v.longBefore == null ? '–' : (v.rate ? n1 : n0)(v.longBefore)]))]),
    card('sources', 'Sources', '', [table(['Source', 'Visits', 'Share'], mix(src, tot, 60, sourceName, 'sources'))]),
    ...(watch ? [trafficWatchCard(watch)] : []),
    card('visitors-monthly', 'Visitors each month', partial ? `${monLong(m.end)} is the 1st to the ${lastDay}${lastDay % 10 === 1 && lastDay !== 11 ? 'st' : lastDay % 10 === 2 && lastDay !== 12 ? 'nd' : lastDay % 10 === 3 && lastDay !== 13 ? 'rd' : 'th'} only.` : '', [chart('bar', months.map((t) => mon(`${t.month}-01`)), [['Visitors', months.map((t) => t.visitors)]], 'int', 'Visitors each month', { xn: 'Month', partialLast: partial })]),
    optional('search-clicks', 'Google search clicks each week', aux.search, (d) => { const c = d.weeks.map((w) => w.clicks); const k = level(c); return card('search-clicks', 'Google search clicks each week', `Google finishes counting a few days late, so these weeks end on ${dayLong(d.end)}. The latest had ${n0(k.last)} clicks, usual ${n0(k.usual)}. Average position ${n1(d.weeks[LAST].position)}, was ${n1(mean(d.weeks.slice(17, 25).map((w) => w.position)))}. Lower is better.`, [chart('bar', d.weeks.map((w) => day(w.end)), [['Clicks', c]], 'int', 'Google clicks each week', { xn: 'Week to' })]); }),
    card('sections', 'What people read', 'Page views.', [table(['Section', 'Views', 'Share'], mix(T.sections, secTot, 300, (k) => (k === 'Best-of and browse lists' ? 'Best-of lists' : k), 'sections'))]),
    card('top-pages', 'Top pages', 'Page views in 28 days, beside a usual 28 days.', [table(['Page', 'Views', 'Usual'], T.pages.map((p) => [ctx.pageName(p.path), n0(p.now), n0(p.before)]))]),
    card('countries', 'Countries', 'Visits.', [table(['Country', 'Visits', 'Share'], mix(T.countries, [sumLast(T.visits), sumPrev(T.visits)], 150, (k) => COUNTRY[k] || k, 'countries'))]),
    optional('google-gaps', 'Google pages below their potential', aux.search, (d) => card('google-gaps', 'Google pages below their potential', '28 days. “Usual” is what a page in that Google position normally gets. Some searches may be about a person or a different production, so treat these as leads.', [d.under.length ? table(['Page', 'Clicks', 'Usual', 'Shown'], d.under.map((r) => [r.changedOn ? { v: ctx.pageName(r.path), s: `changed ${day(r.changedOn)}, counted since ${day(r.since)}` } : ctx.pageName(r.path), n0(r.clicks), n0(r.usual), n0(r.shown)])) : note('No page stands out this time.'), (d.early || []).length > 0 && note(`Already changed, too early to judge: ${d.early.map((r) => `${ctx.pageName(r.path)} (${day(r.changedOn)}${r.judgeOn ? `, fair from ${day(r.judgeOn)}` : ', too few searches since'})`).join(', ')}.`), (d.unsure || []).length > 0 && note(`Not judged, because we have not watched them long enough to know if they changed: ${d.unsure.map((r) => ctx.pageName(r.path)).join(', ')}.`)].filter(Boolean))),
    optional('email-clicks', 'Email clicks', aux.emailClicks, (d) => card('email-clicks', 'Email clicks', 'Share of people who got each email and clicked it. Opens are not tracked, to protect delivery.', [table(['Email', 'Delivered', 'Clicked'], d.slice(0, 8).map((e) => [{ v: e.subject, s: day(e.date) }, n0(e.got), pc(div(e.clicked, e.got))])), email && note(`Emails brought ${n0(email.vis)} visitors, ${times(email.now.orders, 'order')} and ${usd(email.now.pay)} in 28 days.`)])),
    optional('email-list', 'Email list', aux.subscribers, (d) => { const k = Object.keys(d).sort(); const imp = IMPORTS.filter((i) => k.includes(i.week)); return card('email-list', 'Email list', `Newsletter subscribers.${imp.map((i) => ` The jump in the week to ${dayLong(i.week)} includes up to ${n0(i.upTo)} imported names.`).join('')}`, [chart('line', k.map(day), [['Broadway list', k.map((w) => d[w].us)], ['London list', k.map((w) => d[w].we), 'c2']], 'int', 'Email list size', { xn: 'Week to' })]); }),
    !ctx.social && optional('social', 'Social posts', aux.social, (d) => { const nets = Object.entries(d).sort((a, b) => b[1].views[7] - a[1].views[7]); const r = (s) => { const p = s.slice(0, 7); return { v: n0(s[7]), s: `${n0(Math.min(...p))} to ${n0(Math.max(...p))}` }; }; return card('social', 'Social posts', 'Automatic posts only. Each number is last week, with the lowest and highest of the 7 weeks before under it. Your own Reddit posts are not counted.', [chart('bar', x.slice(18), [['Views, all networks', x.slice(18).map((_, i) => sum(nets.map(([, o]) => o.views[i])))]], 'int', 'Social views each week'), table(['Network', 'Views', 'Likes and replies'], nets.map(([k, o]) => [{ v: NETWORK[k] || F.cap(k), s: times(o.posts[7], 'post') }, k === 'bluesky' ? 'Not shared' : r(o.views), r(o.likes)])), social && note(`Social sent ${n0(sumLast(social.s))} visits in 28 days, ${pc(div(sumLast(social.s), tot[0]))} of the total.`)]); }),
  ].filter(Boolean) };
}

function accountsSection(m, x) {
  const none = { people: Array(26).fill(0) }; const act = (k) => { const s = (m.acts[k] || none).people; const i = s.findIndex((v) => v > 0); return level(s, { from: i < 0 ? 26 : i }); };
  const row = (label, k, bad) => [{ v: label, p: k.lo == null ? pill('Too new to judge') : weekPill(k, bad) }, n0(k.last), k.lo == null ? '–' : { v: n0(k.usual), s: `${n0(k.lo)} to ${n0(k.hi)}` }];
  const prompt = act('sign_in_prompt_shown'); const pt = levelVerdict((m.acts.sign_in_prompt_shown || none).people); const crash = act('page_crash'); const cf = Math.min(crash.from, 18); const H = m.holders; const hold = (label, h) => [{ v: label, s: `${n0(h.people)} people` }, pc(div(h.tapped, h.people)), { v: n0(h.buyers), s: times(h.orders, 'order') }, { v: usd(h.pay), s: h.orders ? `${usd2(div(h.pay, h.orders))} an order` : undefined }]; const from = Math.min(m.k.signups.from, 18); const old = H.acct ? H.acct.known - H.acct.new : 0;
  return { id: 'acct', nav: 'Accounts', title: 'What signed-up people do', sub: `${n0(m.accounts.total)} accounts in all.`, cards: [
    card('signups', 'New accounts each week', '', [chart('bar', x.slice(from), [['New accounts', m.k.signups.s.slice(from)]], 'int', 'New accounts each week')]),
    H.acct && H.anon && card('holders', 'Are account holders worth more?', `Website, last 28 days.${H.acct.known ? ` ${n0(old)} of the ${n0(H.acct.known)} account holder orders we can type came from existing TodayTix customers, who pay you less.` : ''} People who sign up are keener to begin with, so signing up may not be the cause of any difference.`, [table(['', 'Tapped a link', 'Bought', 'Earned'], [hold('Account holders', H.acct), hold('Everyone else', H.anon)])]),
    card('sign-in', 'From sign-in prompt to signed in', 'People, last week.', [table(['Step', 'Last week', 'Usual'], [row('Saw a sign-in prompt', prompt), row('Started', act('sign_in_started')), row('Finished', act('sign_in_completed'))]), note(`Finished includes people signing back in.${pt && pt.dir ? ` The prompt is being shown to ${pt.dir === 'up' ? 'more' : 'fewer'} people than it was.` : ''}`)]),
    card('actions', 'What people did', 'People, last week.', [table(['Action', 'Last week', 'Usual'], [['Saved a show', 'watchlist_add'], ['Rated a show', 'rating_submitted'], ['Searched the site', 'search_performed'], ['Joined the email list', 'email_captured'], ['Unlocked the money pages', 'money_gate_unlocked']].map(([l, k]) => row(l, act(k))))]),
    card('health', 'Site health', 'People whose page crashed, each week. Fewer is better.', [chart('bar', x.slice(cf), [['People', crash.s.slice(cf)]], 'int', 'People hitting a page crash'), { type: 'note', text: crash.lo == null ? `Last week ${n0(crash.last)}.` : `Last week ${n0(crash.last)}, usual ${n0(crash.usual)}.`, pill: crash.lo == null ? undefined : weekPill(crash, true) }]),
  ].filter(Boolean) };
}

function appSection(m, aux) {
  const sec = { id: 'app', nav: 'iPhone app', title: 'iPhone app', sub: 'In the App Store since December 12, 2026. Usage counts are reliable from December 14.' };
  if (!aux.app || !aux.app.data) return { ...sec, cards: [card('app-daily', 'People using the app', '', [note('App numbers have not answered yet, so there is nothing to show.')])] };
  const A = aux.app.data; const w = A.weeks[A.weeks.length - 1]; const d = A.days.slice(-28); const p = (k) => A.counts[k] || 0; const week = A.days.slice(-7); const top = Math.max(...week.map((r) => r.people)); const store = aux.appStore && aux.appStore.data; const stale = aux.app.fresh ? undefined : `App numbers are from ${dayLong(aux.app.asOf)}. They could not be updated since.`;
  const C2 = (...a) => { const c = card(...a); if (stale) c.stale = stale; return c; }; const appOrders = m.customers.appWeeks;
  return { ...sec, cards: [
    C2('app-daily', 'People using the app each day', `${n0(w.wau)} people last week, ${n1(w.dau)} on an average day, busiest day ${n0(top)}.`, [chart('stack', d.map((r) => day(r.date)), [['First day', d.map((r) => r.fresh)], ['Came back', d.map((r) => r.people - r.fresh), 'c2']], 'int', 'People using the app each day', { xn: 'Day' })]),
    optional('app-downloads', 'Downloads each day', aux.appStore, (s) => { const all = Object.entries(s.byDate).filter(([k]) => k >= '2026-12-12').sort(); const week = downloads(aux.appStore, w.end); const r = []; if (all.length) for (let k = all[0][0]; k <= all[all.length - 1][0]; k = addDays(k, 1)) r.push([k, s.byDate[k] || 0]); r.splice(0, r.length - 28); /* Apple leaves out a day with no downloads */ return card('app-downloads', 'Downloads each day', `${week ? `${week}, ` : ''}${n0(sum(all.map((e) => e[1])))} since launch. First-time downloads, from Apple.`, [chart('bar', r.map(([k]) => day(k)), [['Downloads', r.map((e) => e[1])]], 'int', 'Downloads each day', { xn: 'Day' })]); }),
    A.weeks.length >= 2 && C2('app-stayed', 'Who joined, stayed and left', 'Weekly active people.', [table(['', 'Last week', 'Week before'], [['Active the week before', 'prev'], ['Stayed', 'kept'], ['New', 'new'], ['Back after a gap', 'back'], ['Did not come back', 'lost'], ['Active now', 'wau']].map(([l, k]) => [l, n0(w[k]), n0(A.weeks[A.weeks.length - 2][k])]))]),
    C2('app-actions', `What the ${n0(w.wau)} people did`, 'Last week, and the share of everyone who used the app.', [table(['Action', 'People'], [['Opened a show', p('show_detail_viewed')], ['Came back another day', A.severalDays], ['Searched', p('search_performed')], ['Saved a show', p('watchlist_add')], ['Signed in', p('sign_in_completed')], ['Tapped a ticket link', p('ticket_tapped')], ['Rated a show', p('rating_submitted')]].sort((a, b) => b[1] - a[1]).map(([l, v]) => [l, { v: n0(v), s: pc(div(v, w.wau), 0) }]))]),
    C2('app-quality', 'Quality', 'Last week.', [table(['', ''], [['Crashes', n0(A.crashes)], ['Typical start-up time', A.launchMs == null ? 'Not known' : `${n1(A.launchMs / 1000)} seconds`], [{ v: 'App Store ratings', s: store && !aux.appStore.fresh ? `From ${day(aux.appStore.asOf)}` : undefined }, !store || !store.ratings ? 'Not known' : store.ratings.count ? `${n1(store.ratings.average)} from ${n0(store.ratings.count)}` : 'None yet'], [`App ticket orders ${m.starts[0] <= '2026-12-12' ? 'so far' : 'in 26 weeks'}`, n0(appOrders.orders)]])]),
  ].filter(Boolean) };
}

/** The saved weekly report's section, or null (then the daily social card shows): one it cannot draw must not take the page down. */
const socialReport = (aux, end) => { try { return aux.socialWeek && aux.socialWeek.data ? socialSection(aux.socialWeek.data, end) : null; } catch { return null; } };
const SOURCE_NAMES = { money: 'Costs', costWeek: 'Weekly cost check', search: 'Google search', emailClicks: 'Email clicks', subscribers: 'Email list', social: 'Social posts', socialWeek: 'Weekly social report', app: 'iPhone app usage', appStore: 'App Store downloads' };
function aboutSection(m, aux) {
  const month = aux.app && aux.app.data && aux.app.data.weeks[aux.app.data.weeks.length - 1].mau == null ? ` The iPhone app has no full month of counts until ${dayLong(aux.app.data.monthFrom)}.` : '';
  return { id: 'about', nav: 'About', title: 'How to read this page', sub: '', cards: [
    card('verdicts', 'What the labels mean', '', [note('“Above usual” and “Below usual” compare last week with the highest and lowest of the 8 weeks before.'), note('“Up” or “Down” on a trend compares the last 4 weeks with the 8 before, or the last 8 with the 18 before. It shows only when the change is at least three times the normal weekly wobble.'), note('“Really up” or “Really down” on a funnel step means chance is very unlikely to explain it. “Probably” means a swing this big would show up by luck less than 1 time in 20.'), note('We cannot see sales at sellers that do not pay you, or followers on Threads, Facebook and X. TodayTix does not label customers, so new or existing is worked out from the rate it paid.' + month)]),
    card('freshness', 'How fresh each source is', '', [table(['Source', 'Updated'], [['Website, orders and accounts', day(m.today)], ...Object.entries(SOURCE_NAMES).filter(([k]) => k !== 'socialWeek' || aux.socialWeek).map(([k, n]) => [n, !aux[k] || !aux[k].data ? { v: 'No data yet', p: pill('Not answering', 'bad') } : aux[k].fresh ? day(aux[k].asOf) : { v: day(aux[k].asOf), p: pill('Not updating', 'bad') }])])]),
  ] };
}

module.exports = { buildView, pageNamer, SOURCE_NAMES };
