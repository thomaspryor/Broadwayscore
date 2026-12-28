'use strict';
/**
 * The dashboard's written parts (BRO-9749): what happened, and what to do next.
 *
 * Fixed rules, no model and no saved text. Every sentence is built from this run's numbers, and a
 * claim of change rests on a verdict (weekly range, trend-judge, or a two-group test), never on a
 * bare percentage. A rule whose source is old or missing stays silent. Money, 28 days, the funnel
 * and accounts always report, moved or not, so the list is never empty.
 */
const { n0, usd, usd2, pc, change, times } = require('./format');
const { sum, div } = require('./model');
const { holidayIn, addDays, dayLong, monLong } = require('./dates');
const { knownWork } = require('../recent-changes');

const state = (k) => (k.wk === 'above' ? 'above usual' : k.wk === 'below' ? 'below usual' : 'normal');
const usualRate = (a, b) => 100 * div(sum(a.s.slice(17, 25)), sum(b.s.slice(17, 25)));

function week({ m }) {
  const { pay, orders, tapped, visitors } = m.k; const c = m.customers; const best = pay.last > Math.max(...pay.s.slice(0, 25));
  const diff = div(pay.last, pay.usual); const size = diff >= 1.85 && diff < 2.2 ? `about double the usual ${usd(pay.usual)}` : `${change(pay.last, pay.usual)} on the usual ${usd(pay.usual)}`;
  const title = best ? `Best commission week in at least six months: ${usd(pay.last)}, ${size}.`
    : pay.wk === 'above' ? `A strong commission week: ${usd(pay.last)}, ${size}.`
      : pay.wk === 'below' ? `A weak commission week: ${usd(pay.last)}, ${size}.` : `A normal commission week: ${usd(pay.last)}, against a usual ${usd(pay.usual)}.`;
  const t = []; const now = 100 * div(orders.last, tapped.last); const usual = usualRate(orders, tapped);
  if (orders.wk !== 'normal' && visitors.wk === 'normal' && tapped.wk === 'normal') t.push(`Visitors and ticket taps were normal. The same traffic produced ${orders.wk === 'above' ? 'more' : 'fewer'} orders: ${n0(now)} for every 100 people who tapped, against a usual ${n0(usual)}.`);
  else if (visitors.wk === 'normal' && tapped.wk === 'normal' && orders.wk === 'normal') t.push(`Visitors, ticket taps and orders were all in their usual range (${times(orders.last, 'order')}, usual ${n0(orders.usual)}).`);
  else t.push(`Visitors were ${state(visitors)}, ticket taps ${state(tapped)} and orders ${state(orders)} (${n0(orders.last)}, usual ${n0(orders.usual)}).`);
  if (pay.last > 0) {
    if (c.biggestBuyer / pay.last >= 0.3) t.push(`One buyer made ${usd(c.biggestBuyer)} of it. Without them the week is ${usd(pay.last - c.biggestBuyer)}.`);
    else if (pay.wk === 'above') t.push(`It was not one big spender: without the largest buyer the week is still ${usd(pay.last - c.biggestBuyer)}.`);
    if (c.weekend >= 0.4 && pay.wk !== 'below') t.push(`${pc(c.weekend, 0)} of it came on Saturday and Sunday.`);
  }
  const h = holidayIn(m.end); const next = holidayIn(addDays(m.end, 7));
  if (h) t.push(`It was ${h}, so read the comparison with care.`);
  else if (next && pay.wk === 'above') t.push(`${next} follows, so do not bank on it repeating.`);
  return { id: 'week', title, text: t.join(' ') };
}

function month({ m }) {
  const { now, before, all } = m.customers; const o = [all.now.orders, all.before.orders]; const p = [all.now.pay, all.before.pay];
  if (!o[0] || !p[0]) return null;
  const go = div(o[0], o[1]) - 1; const gp = div(p[0], p[1]) - 1; const per = (x) => usd2(div(x.pay, x.orders));
  const apart = Math.min(...o) >= 30 && Math.abs(go - gp) >= 0.15;
  const title = apart ? `Over 28 days, ${go > gp ? 'orders did better than money' : 'money did better than orders'}: orders ${change(...o)}, commission ${change(...p)}.` : `Over 28 days, commission was ${usd(p[0])}, ${change(...p)}, on ${n0(o[0])} orders, ${change(...o)}.`;
  const t = [`New TodayTix customers placed ${n0(now.new.orders)} orders (was ${n0(before.new.orders)}) that earned ${usd(now.new.pay)} (was ${usd(before.new.pay)}), or ${per(now.new)} each (was ${per(before.new)}).`, `They are ${pc(div(now.new.pay, p[0]), 0)} of what you earned.`];
  const tr = m.k.pay.trend; t.push(tr && tr.dir ? `Weekly commission is ${tr.dir} against its longer level.` : 'Weekly commission has no clear trend beyond its normal swings.');
  return { id: 'month', title, text: t.join(' ') };
}

const STEPS = [
  ['show', 'visitors open a show page', (s) => `${pc(s.now)} of visitors opened one`],
  ['tap', 'visitors tap a ticket link', (s) => `${pc(s.now)} tapped a ticket link`],
  ['paid', 'ticket taps go to a seller that pays you', (s) => `${pc(s.now)} of tappers used a link that pays`],
  ['buy', 'people who tap a paying link buy', (s) => `${pc(s.now)} of those bought`],
];
function funnel({ m }) {
  const s = m.funnel.steps; const [key, name] = [...STEPS].sort((a, b) => Math.abs(s[b[0]].z) - Math.abs(s[a[0]].z))[0]; const x = s[key]; const L = m.funnel.landed;
  if (Math.abs(x.z) < 2) return { id: 'funnel', title: 'The ticket funnel is steady: no step moved beyond normal noise.', text: `${STEPS.map(([k, , f]) => f(s[k])).join(', ')}.` };
  const up = x.now > x.before; const t = [];
  const moved = L.now - L.before; const google = L.googleNow - L.googleBefore; const share = div(google, moved);
  if (key === 'show' && L.before >= 500 && Math.abs(div(moved, L.before)) >= 0.05 && (moved > 0) === up && share >= 0.3 && share <= 1) t.push(`The biggest change is in people whose visit starts on a show page. From Google, that ${up ? 'rose' : 'fell'} from ${n0(L.googleBefore)} to ${n0(L.googleNow)} people, which is ${pc(share, 0)} of the ${up ? 'rise' : 'fall'} in such visitors.`);
  if (key === 'buy') t.push(`${n0(m.funnel.now.buyers)} people bought, against ${n0(m.funnel.was.buyers)} in the 28 days before.`);
  t.push(Math.abs(x.z) >= 3 ? 'That is far more than normal noise.' : 'It is probably real, but not certain yet.');
  return { id: 'funnel', title: `${up ? 'More' : 'Fewer'} ${name}: ${pc(x.now)}, was ${pc(x.before)}.`, text: t.join(' ') };
}

function traffic({ m }) {
  const moved = Object.entries(m.traffic.sources).filter(([, x]) => x.v && x.v.recent && sum(x.s.slice(-4)) >= 200).sort((a, b) => Math.abs(b[1].v.now - b[1].v.before) - Math.abs(a[1].v.now - a[1].v.before))[0];
  if (!moved) return null;
  const [name, { s, v }] = moved; const label = name === 'AI' ? 'AI assistants' : name;
  return { id: 'traffic', title: `${label} is ${v.recent === 'up' ? 'growing' : 'shrinking'} as a source: ${pc(v.now, 0)} of visits, was ${pc(v.before, 0)}.`, text: `That is the last 4 weeks against the 8 before, and it is more than the normal weekly wobble. It sent ${n0(sum(s.slice(-4)))} visits in 28 days, against ${n0(sum(s.slice(-8, -4)))} in the 28 before.` };
}

/** The newest group of new accounts that has had a week to come back. */
const newest = (m) => { const c = m.accounts.cohorts.filter((x) => x.d7 != null); return c[c.length - 1] || null; };
const groupName = (c) => (c.whole ? `${monLong(c.from)} sign-ups` : `sign-ups from ${monLong(c.from)} ${+c.from.slice(8)} to ${+c.to.slice(8)}`);
function accounts({ m }) {
  const k = m.k.signups; const w = m.accounts.weeks; const a = w[w.length - 1]; const b = w[w.length - 5]; const c = newest(m); if (!a) return null;
  const g = Math.min(k.n28, k.b28) >= 30 ? div(k.n28, k.b28) - 1 : 0; const far = Math.abs(k.n28 - k.b28) >= 3 * Math.sqrt(k.n28 + k.b28); const rate = c && div(c.d7, c.size);
  const title = `${g > 0.1 && far ? 'Sign-ups are growing' : g < -0.1 && far ? 'Sign-ups are slowing' : 'Sign-ups are steady'}: ${n0(k.n28)} in 28 days, was ${n0(k.b28)}.${c && rate < 0.5 ? ' Most do not come back in week one.' : ''}`;
  const t = []; if (a.mau != null) t.push(`${n0(a.mau)} accounts were active in 28 days${b && b.mau != null ? `, was ${n0(b.mau)}` : ''}.`);
  if (c) {
    const prior = m.accounts.cohorts.slice(0, -1).filter((x) => x.d7 != null).map((x) => div(x.d7, x.size));
    t.push(`Of ${groupName(c)}, ${pc(rate, 0)} came back within 7 days${prior.length ? `, against ${prior.map((x) => pc(x, 0)).join(' and ')} for the ${prior.length > 1 ? 'months' : 'month'} before` : ''}.`);
  }
  return { id: 'accounts', title, text: t.join(' ') };
}

/** The last finished month, commission against costs. */
function lastMonth(m, money) { const x = money.months[money.months.length - 2]; const pay = (m.months[x.month] || { pay: 0 }).pay; return { ...x, pay, gap: x.cost - pay, covered: div(pay, x.cost), coveredAll: div(pay, x.cost + x.overage) }; }
function money({ m, aux }) {
  if (!aux.money || !aux.money.fresh) return null;
  const x = lastMonth(m, aux.money.data); if (!x.cost) return null; const name = monLong(`${x.month}-01`);
  return { id: 'money', title: x.gap > 0 ? `You were ${usd(x.gap)} short of covering running costs in ${name}.` : `Commission covered running costs in ${name}, with ${usd(-x.gap)} over.`, text: `Commission was ${usd(x.pay)} against ${usd(x.cost)}, or ${pc(x.covered, 0)}.${x.overage > 1 ? ` With Anthropic overage counted, it covers ${pc(x.coveredAll, 0)}.` : ''}` };
}

function app({ aux }) {
  const w = aux.app && aux.app.fresh && aux.app.data.weeks; if (!w || w.length < 5) return null;
  const a = w[w.length - 1]; const p = w.slice(-5, -1).map((x) => x.wau); if (a.wau <= Math.max(...p) && a.wau >= Math.min(...p)) return null;
  return { id: 'app', title: `The iPhone app had ${a.wau > Math.max(...p) ? 'its best' : 'its weakest'} week of the last five: ${n0(a.wau)} people.`, text: `The 4 weeks before had ${n0(Math.min(...p))} to ${n0(Math.max(...p))}. ${n0(a.new)} of last week’s people were new.` };
}

// ---- what to do next
function betterMarket({ m }) {
  const c = m.customers; const r = ['Broadway', 'Off-Broadway', 'London'].map((k) => { const x = c.market28.find((y) => y.k === k); const v = m.shows.marketViewers[k] || 0; return x && v >= 1000 && x.orders >= 10 ? { k, per: 1000 * div(x.pay, v), each: div(x.pay, x.orders) } : null; }).filter(Boolean).sort((a, b) => b.per - a.per);
  if (r.length < 2 || r[0].per < 1.5 * r[1].per) return null;
  return { id: 'market', title: `Test putting ${r[0].k} shows first in “you may also like” spots.`, text: `For every 1,000 people who opened a show page in the last 28 days, ${r.map((x) => `${x.k} earned ${usd(x.per)}`).join(', ')}. In the same days an order paid ${r.map((x) => `${usd2(x.each)} for ${x.k}`).join(', ')}. Judge the test on commission per 1,000 visitors.` };
}
function googlePages({ aux, pageName }) {
  if (!aux.search || !aux.search.fresh) return null;
  const u = aux.search.data.under; const lost = sum(u.map((x) => x.usual - x.clicks)); if (lost < 100) return null;
  const top = [...u].sort((a, b) => (b.usual - b.clicks) - (a.usual - a.clicks))[0];
  return { id: 'google', title: `Win back clicks on ${u.length === 1 ? 'one Google page' : `${u.length} Google pages`}.`, text: `${u.length === 1 ? 'It gets' : 'Together they get'} about ${n0(lost)} fewer clicks in 28 days than ${u.length === 1 ? 'its position usually brings' : 'their positions usually bring'}. The biggest gap is ${pageName(top.path)}: ${times(top.clicks, 'click')}, where ${n0(top.usual)} would be usual${top.changedOn ? `, counted since ${dayLong(top.since)}. What Google shows for it already changed on ${dayLong(top.changedOn)}, and that was not enough` : ''}. The list is under Traffic.` };
}
function comeBack({ m }) {
  const c = newest(m); if (!c || div(c.d7, c.size) >= 0.5) return null;
  return { id: 'return', title: 'Give new accounts a reason to come back in week one.', text: `The number to beat is ${pc(div(c.d7, c.size), 0)} back within 7 days.` };
}
const named = (r) => { const t = r.slice(0, 3).map((x) => x.title); return t.length > 1 ? `${t.slice(0, -1).join(', ')} and ${t[t.length - 1]}` : t[0]; };
function lowShows({ m, scores }) {
  const l = m.shows.low.filter((r) => scores[r.id] != null && scores[r.id] < 65); if (!l.length) return null; const x = l.slice(0, 3);
  return { id: 'weak-shows', title: 'On poorly reviewed shows, suggest a better one.', text: `${named(x)} had ${n0(sum(x.map((r) => r.viewers)))} viewers and ${times(sum(x.map((r) => r.tapped)), 'ticket tap')}, where similar shows would get about ${n0(sum(x.map((r) => r.similar)))}. ${x.length > 1 ? 'All score' : 'It scores'} below 65, so readers may simply be deciding not to go. A better-reviewed show on ${x.length > 1 ? 'those pages' : 'that page'} is worth testing.` };
}
function goodShows({ m, scores }) {
  const l = m.shows.low.filter((r) => scores[r.id] >= 75).slice(0, 3); if (!l.length) return null;
  return { id: 'strong-shows', title: `Find out why ${named(l)} ${l.length > 1 ? 'get' : 'gets'} so few ticket taps.`, text: `${l.length > 1 ? 'They have' : 'It has'} good reviews and ${n0(sum(l.map((r) => r.viewers)))} viewers, but ${times(sum(l.map((r) => r.tapped)), 'tap')} where similar shows would get about ${n0(sum(l.map((r) => r.similar)))}. Look at the ticket button, the price and whether it is sold out.` };
}
function unpaid({ m }) {
  const pays = (m.funnel.sellers.TodayTix || 0) + (m.funnel.sellers.SeatPlan || 0); const s = 1 - div(pays, m.funnel.tapsTotal); if (s < 0.2 || m.funnel.tapsTotal < 200) return null;
  return { id: 'unpaid', title: 'Move more ticket taps to sellers that pay you.', text: `${pc(s, 0)} of ${n0(m.funnel.tapsTotal)} taps in 28 days went to sellers that pay nothing.` };
}

const run = (rules, ctx, max) => rules.map((f) => f(ctx)).filter(Boolean).slice(0, max);
const whatHappened = (ctx) => run([week, month, funnel, traffic, app, accounts, money], ctx, 7);
// Every recommendation passes knownWork: what we already did about it, and whether that can be judged yet (BRO-10177).
const NEXT = [betterMarket, googlePages, goodShows, comeBack, lowShows, unpaid];
const whatNext = (ctx) => run(NEXT.map((f) => (c) => knownWork(f(c), c.m.today)), ctx, 5);

module.exports = { NEXT, whatHappened, whatNext, lastMonth, newest, groupName };
