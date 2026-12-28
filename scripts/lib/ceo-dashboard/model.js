'use strict';
/**
 * The owner's dashboard, the maths (BRO-9749). Pure: rows in, totals out. People and orders are
 * joined here one by one; nothing that leaves carries an id.
 *
 * A series is 26 weeks, oldest first; [25] is the last full week. "Usual" is the 8 weeks before
 * it, its range their lowest and highest. 28 days are compared with the 28 before.
 */
const J = require('../trend-judge');
const { computeFinanceStats } = require('../finance-stats');
const { findCrashRestarts } = require('../app-health-watch');
const { analyzeTodaytixMix } = require('../affiliate-stats');
const { isBroadwayCategory } = require('../venue-classification');
const { WEEKS, APP_FROM, ACCOUNTS_FROM } = require('./sources');
const { dayIndex, nyDay, isoOf, addDays, parseTs } = require('./dates');

const N = WEEKS; const LAST = N - 1;
const zeros = (n = N) => Array(n).fill(0);
const sum = (a) => a.reduce((s, x) => s + (Number(x) || 0), 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const div = (a, b) => (b ? a / b : 0);

/** One weekly number beside its usual level, its 28 days and its trend. */
function level(s, { rate = false, from = 0 } = {}) {
  const last = s[LAST]; const p = s.slice(Math.max(17, from), LAST); const lo = p.length ? Math.min(...p) : null; const hi = p.length ? Math.max(...p) : null;
  const v = from > 0 ? null : J.levelVerdict(s, { rate });
  return { s, from, last, usual: mean(p), lo, hi, wk: p.length < 4 ? null : last > hi ? 'above' : last < lo ? 'below' : 'normal', n28: sum(s.slice(-4)), b28: sum(s.slice(-8, -4)), trend: v && { word: v.word, dir: v.dir } };
}
/** The Monday traffic email's "typical week" lines: the last 4 weeks beside the 8 before, judged. */
function trafficLevels(weeks) {
  const rows = [['Visitors', (w) => w.visitors], ['Returning visitors', (w) => w.returning], ['Visits', (w) => w.visits], ['Page views', (w) => w.pages], ['Pages per visit', (w) => (w.visits ? w.pages / w.visits : NaN), true]];
  return rows.map(([name, f, rate]) => { const v = J.levelVerdict(weeks.map(f), rate ? { rate } : {}); return v && { name, rate: !!rate, now: v.now, before: v.before, longBefore: v.longBefore, word: v.word, dir: v.dir }; }).filter(Boolean);
}
/** Two shares of two groups: how many standard errors apart. */
const zTest = (a, n, b, m) => { if (!n || !m) return 0; const p = (a + b) / (n + m); const se = Math.sqrt(p * (1 - p) * (1 / n + 1 / m)); return se ? (a / n - b / m) / se : 0; };
const step = (a, n, b, m) => ({ now: div(a, n), before: div(b, m), a, n, b, m, z: zTest(a, n, b, m) });

/** TodayTix never says who is new: the rate it paid does. The rule lives in affiliate-stats.js. */
function customerType(action) {
  const m = analyzeTodaytixMix([action]);
  return m.newCount ? 'new' : m.existingCount ? 'existing' : m.promoZeroCount ? 'zero' : 'unknown';
}

const isOpen = (s) => !!s && ['open', 'previews', 'upcoming', 'announced'].includes(s.status);
const marketOf = (s) => (!s ? 'Not known' : s.market === 'west-end' || /west-end/.test(s.category || '') ? 'London' : isBroadwayCategory(s) ? 'Broadway' : s.category === 'off-broadway' ? 'Off-Broadway' : 'Regional and other');
const sellerOf = (p) => (p === 'TodayTix' || p === 'SeatPlan' ? p : /official|website|\.com$|mirvish/i.test(p) ? 'Show websites' : /box office/i.test(p) ? 'Venue box offices' : p);

function buildModel({ end, site, funnel, orders, users, shows, soFar = null, today = addDays(end, 1) }) {
  const E = dayIndex(end);
  const back = (day) => E - dayIndex(day);
  const wkOf = (day) => LAST - Math.floor(back(day) / 7); const perOf = (day) => Math.floor(back(day) / 28);

  // ---- shows
  const byKey = new Map(); for (const s of shows) { byKey.set(s.slug, s); byKey.set(s.id, s); }

  // ---- taps, and each order's tap: Impact's SubId1 is the visitor id our ticket link sent
  const taps = funnel.taps.map(([ts, did, pid, seller, page, show]) => ({ ts: +ts, did, pid, seller: seller || 'Unknown', page, show, day: nyDay(+ts) }));
  const tapsBy = new Map(); for (const t of taps) { if (!tapsBy.has(t.did)) tapsBy.set(t.did, []); tapsBy.get(t.did).push(t); }
  for (const l of tapsBy.values()) l.sort((a, b) => b.ts - a.ts);
  const visits = new Map(); for (const [p, s, src, dev] of funnel.tapperVisits) { if (!visits.has(p)) visits.set(p, []); visits.get(p).push({ s: +s, src, dev }); }
  for (const l of visits.values()) l.sort((a, b) => b.s - a.s);
  const signedIn = new Set(funnel.signedInTappers.map((r) => r[0]));
  const all = orders.filter((a) => a.State !== 'REVERSED').map((a) => {
    const day = nyDay(parseTs(a.EventDate)); const ref = parseTs(a.ReferringDate); const isApp = a.SubId3 === 'ios-app';
    const tap = isApp ? null : (tapsBy.get(a.SubId1) || []).find((t) => t.seller === a.CampaignName && t.ts <= ref + 999) || null;
    const visit = tap && (visits.get(tap.pid) || []).find((v) => v.s <= tap.ts + 6e4);
    return { day, w: wkOf(day), p: perOf(day), type: customerType(a), pay: +a.Payout, amt: +a.Amount, buyer: a.SubId1 || `x${a.Id}`, seller: a.CampaignName, app: isApp, account: signedIn.has(a.SubId1), state: a.State,
      show: tap && tap.show, page: tap && tap.page, src: visit && visit.src, dev: visit && visit.dev, country: a.CustomerCountry, region: a.CustomerRegion, market: marketOf(tap && byKey.get(tap.show)) };
  });
  const O = all.filter((o) => back(o.day) >= 0); const half = O.filter((o) => o.w >= 0);
  const O28 = O.filter((o) => o.p === 0); const B28 = O.filter((o) => o.p === 1);
  const weekly = (f, v = () => 1) => { const a = zeros(); for (const o of half) if (f(o)) a[o.w] += v(o); return a; };
  const totals = (r) => ({ orders: r.length, buyers: new Set(r.map((o) => o.buyer)).size, pay: sum(r.map((o) => o.pay)), amt: sum(r.map((o) => o.amt)), new: r.filter((o) => o.type === 'new').length, known: r.filter((o) => o.type === 'new' || o.type === 'existing').length });
  const splitBy = (rows, key) => { const m = {}; for (const o of rows) (m[o[key] || 'Not known'] = m[o[key] || 'Not known'] || []).push(o); return Object.entries(m).map(([k, r]) => ({ k, ...totals(r) })).sort((a, b) => b.pay - a.pay); };
  const TYPES = ['new', 'existing', 'zero', 'unknown'];
  const pay = weekly(() => 1, (o) => o.pay);
  const lastWeek = half.filter((o) => o.w === LAST); const spend = {}; const times = {};
  for (const o of lastWeek) { spend[o.buyer] = (spend[o.buyer] || 0) + o.pay; times[o.buyer] = (times[o.buyer] || 0) + 1; }
  const customers = {
    now: Object.fromEntries(TYPES.map((k) => [k, totals(O28.filter((o) => o.type === k))])),
    before: Object.fromEntries(TYPES.map((k) => [k, totals(B28.filter((o) => o.type === k))])),
    half: Object.fromEntries(TYPES.map((k) => [k, totals(half.filter((o) => o.type === k))])),
    all: { now: totals(O28), before: totals(B28), half: totals(half), week: totals(lastWeek) },
    weekly: { new: weekly((o) => o.type === 'new'), existing: weekly((o) => o.type === 'existing'), other: weekly((o) => o.type === 'zero' || o.type === 'unknown'), newPay: weekly((o) => o.type === 'new', (o) => o.pay), existingPay: weekly((o) => o.type === 'existing', (o) => o.pay) },
    market: splitBy(half, 'market'), region: splitBy(half.filter((o) => o.country === 'US'), 'region'), country: splitBy(half, 'country'), page: splitBy(half, 'page'),
    market28: splitBy(O28, 'market'),
    biggestBuyer: Math.max(0, ...Object.values(spend)), repeat: Object.values(times).filter((n) => n > 1).sort((a, b) => b - a),
    // Saturday and Sunday, as a share of the week's commission.
    weekend: div(sum(lastWeek.filter((o) => back(o.day) < 2).map((o) => o.pay)), sum(lastWeek.map((o) => o.pay))),
    appWeeks: totals(half.filter((o) => o.app)), app28: totals(O28.filter((o) => o.app)),
  };

  // ---- funnel (website only: the app has no visits here, so its orders are left out)
  const cell = (rows, per, i) => { const r = rows.find((x) => +x[0] === per); return r ? +r[i] : 0; };
  const wk = (i) => zeros().map((_, w) => cell(funnel.weekly, LAST - w, i));
  const periods = [5, 4, 3, 2, 1, 0].map((p) => ({ end: isoOf(E - 28 * p), vis: cell(funnel.monthly, p, 1), show: cell(funnel.monthly, p, 2), tap: cell(funnel.monthly, p, 3), paid: cell(funnel.monthly, p, 4), ...totals(O.filter((o) => o.p === p && !o.app)) }));
  const [was, now] = periods.slice(-2);
  const seg = (rows, key) => {
    const m = {};
    for (const [p, k, v, , t] of rows) { if (+p > 5 || !k) continue; const x = m[k] = m[k] || { k, vis: 0, tap: 0, visB: 0, tapB: 0, vis6: 0 }; if (+p === 0) { x.vis = +v; x.tap = +t; } if (+p === 1) { x.visB = +v; x.tapB = +t; } x.vis6 += +v; }
    return Object.values(m).map((x) => ({ ...x, now: totals(O28.filter((o) => o[key] === x.k)), half: totals(O.filter((o) => o.p <= 5 && o[key] === x.k)), sixMonths: totals(half.filter((o) => o[key] === x.k)) })).sort((a, b) => b.vis - a.vis);
  };
  const taps28 = taps.filter((t) => perOf(t.day) === 0); const sellers = {};
  for (const t of taps28) { const k = sellerOf(t.seller); sellers[k] = (sellers[k] || 0) + 1; }
  const land = (per, src) => sum(funnel.landings.filter((r) => +r[0] === per && (!src || r[1] === src)).map((r) => r[3]));
  const acct = Object.fromEntries(funnel.byAccount.map(([k, n, s, t]) => [k, { people: +n, tapped: +t, ...totals(O28.filter((o) => !o.app && o.account === (k === 'acct'))) }]));

  // ---- shows
  const at = {}; const row = (slug) => (at[slug] = at[slug] || { tappers: new Set(), orders: [] }); const slugOf = (id) => { const s = byKey.get(id); return s ? s.slug : id; };
  for (const t of taps28) row(slugOf(t.show)).tappers.add(t.pid);
  for (const o of O28) if (o.show) row(slugOf(o.show)).orders.push(o);
  const stageOf = (s) => (!s.openingDate || s.openingDate > end ? 'not open yet' : back(s.openingDate) <= 55 ? 'just opened' : 'running');
  const viewers = {}; for (const [path, n] of funnel.showViewers) { const slug = path.replace(/^\/show\//, '').replace(/\/.*$/, ''); viewers[slug] = Math.max(viewers[slug] || 0, +n); }
  const showRows = Object.entries(viewers).filter(([slug]) => byKey.get(slug)).map(([slug, v]) => {
    const s = byKey.get(slug); const x = at[slug] || { tappers: new Set(), orders: [] };
    return { id: s.id, slug, title: s.title, market: marketOf(s), stage: stageOf(s), open: isOpen(s), sells: (s.ticketLinks || []).some((l) => /todaytix/i.test(l.platform)), viewers: v, tapped: x.tappers.size, ...totals(x.orders) };
  });
  const live = showRows.filter((r) => r.open && r.sells); const groups = {};
  for (const r of live) { const g = groups[`${r.market}|${r.stage}`] = groups[`${r.market}|${r.stage}`] || { n: 0, viewers: 0, tapped: 0 }; g.n++; g.viewers += r.viewers; g.tapped += r.tapped; }
  const low = live.filter((r) => r.viewers >= 200 && groups[`${r.market}|${r.stage}`].n >= 6).map((r) => {
    const g = groups[`${r.market}|${r.stage}`]; const b = div(g.tapped - r.tapped, g.viewers - r.viewers);
    return { ...r, similar: r.viewers * b, z: b > 0 && b < 1 ? (r.tapped - r.viewers * b) / Math.sqrt(r.viewers * b * (1 - b)) : 0 };
  }).filter((r) => r.z < -3).sort((a, b) => (b.similar - b.tapped) - (a.similar - a.tapped)).slice(0, 10);
  const marketViewers = {}; for (const r of showRows) marketViewers[r.market] = (marketViewers[r.market] || 0) + r.viewers;

  // ---- active people
  const daily = zeros(N * 7).map((_, i) => cell(funnel.daily, N * 7 - 1 - i, 1));
  const dau = zeros().map((_, w) => mean(daily.slice(w * 7, w * 7 + 7)));
  const accounts = summarizeAccounts({ E, users, days: funnel.accountDays, wkOf });

  // ---- what people do
  const acts = {}; for (const [k, e, n, p] of funnel.actions) { const a = acts[e] = acts[e] || { n: zeros(), people: zeros() }; if (+k >= 0 && +k < N) { a.n[LAST - k] = +n; a.people[LAST - k] = +p; } }

  const w = (k) => site.weeks.map((x) => x[k]); const visitors = w('visitors'); const visitsTotal = w('visits');
  const mix = (g, total) => Object.fromEntries(Object.entries(g).map(([k, s]) => [k, { s, v: J.shareVerdict(s, total) }]));
  const totalOf = (g) => zeros().map((_, i) => sum(Object.values(g).map((s) => s[i])));

  const months = {}; for (const o of all) { const m = months[o.day.slice(0, 7)] = months[o.day.slice(0, 7)] || { pay: 0, orders: 0, pending: 0 }; m.pay += o.pay; m.orders++; if (o.state === 'PENDING') m.pending += o.pay; }

  return {
    end, today, ends: zeros().map((_, i) => isoOf(E - 7 * (LAST - i))), starts: zeros().map((_, i) => isoOf(E - 6 - 7 * (LAST - i))),
    k: {
      pay: level(pay), orders: level(weekly(() => 1)), newOrders: level(customers.weekly.new), existingOrders: level(customers.weekly.existing), newPay: level(customers.weekly.newPay), existingPay: level(customers.weekly.existingPay),
      per1k: level(zeros().map((_, i) => 1000 * div(pay[i], visitors[i])), { rate: true }), visitors: level(visitors), opened: level(wk(2)), tapped: level(wk(3)), paying: level(wk(4)), dau: level(dau),
      signups: level(accounts.signups, { from: Math.max(0, wkOf(ACCOUNTS_FROM)) }), activeAccounts: level(zeros(N - accounts.weeks.length).concat(accounts.weeks.map((x) => x.wau)), { from: N - accounts.weeks.length }),
    },
    customers,
    funnel: { periods, now, was, steps: { show: step(now.show, now.vis, was.show, was.vis), tap: step(now.tap, now.vis, was.tap, was.vis), paid: step(now.paid, now.tap, was.paid, was.tap), buy: step(now.buyers, now.paid, was.buyers, was.paid) }, source: seg(funnel.bySource, 'src'), device: seg(funnel.byDevice, 'dev'), sellers, tapsTotal: taps28.length, sellerOrders: Object.fromEntries(splitBy(O28, 'seller').map((x) => [x.k, x])), landed: { now: land(0), before: land(1), googleNow: land(0, 'Google'), googleBefore: land(1, 'Google') } },
    shows: { top: showRows.filter((r) => r.orders).sort((a, b) => b.pay - a.pay).slice(0, 10), low, groups, marketViewers },
    active: { dau, weekly: visitors, roll: site.roll, cohorts: site.cohorts }, accounts, holders: acct, acts,
    traffic: { visits: visitsTotal, sources: mix(site.sources, visitsTotal), sections: mix(site.sections, totalOf(site.sections)), sectionTotal: totalOf(site.sections), countries: mix(site.countries, totalOf(site.countries)), levels: trafficLevels(site.weeks), months: site.months, pages: site.pages, why: site.why || {} },
    months, soFar: soFar && soFarModel({ ...soFar, all, users }),
  };
}

/** Sign-ups, weekly and monthly active accounts, who stayed, and how many come back. */
function summarizeAccounts({ E, users, days, wkOf }) {
  const born = new Map(users.map((u) => [u.id, dayIndex(nyDay(parseTs(u.created)))]).filter(([, d]) => d <= E));
  const act = new Map([...born].map(([u, d]) => [u, new Set([d])])); // opening an account is being active that day
  for (const [u, d] of days) if (act.has(u) && dayIndex(d) <= E) act.get(u).add(dayIndex(d));
  const activeIn = (a, b) => [...act].filter(([, s]) => [...s].some((d) => d >= a && d <= b)).map(([u]) => u);
  const T0 = dayIndex(ACCOUNTS_FROM); const count = Math.min(N, Math.floor((E - T0 + 1) / 7));
  const weeks = [...Array(count)].map((_, i) => {
    const e = E - 7 * (count - 1 - i); const a = e - 6; const cur = activeIn(a, e); const prev = new Set(activeIn(a - 7, a - 1)); const curSet = new Set(cur);
    let fresh = 0; let kept = 0; let back = 0;
    for (const u of cur) if (born.get(u) >= a) fresh++; else if (prev.has(u)) kept++; else back++;
    return { end: isoOf(e), wau: cur.length, new: fresh, kept, back, prev: prev.size, lost: [...prev].filter((u) => !curSet.has(u)).length, dau: mean([0, 1, 2, 3, 4, 5, 6].map((j) => activeIn(a + j, a + j).length)), mau: e - 27 >= T0 ? activeIn(e - 27, e).length : null };
  });
  const signups = zeros(); for (const d of born.values()) { const w = wkOf(isoOf(d)); if (w >= 0 && w < N) signups[w]++; }
  // One group per calendar month; the newest stops 7 days ago, so everyone in it has had a week to return.
  const cohorts = []; let m = ACCOUNTS_FROM.slice(0, 7);
  while (m <= isoOf(E).slice(0, 7)) {
    const [y, mo] = m.split('-').map(Number); const next = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10);
    const from = Math.max(T0, dayIndex(`${m}-01`)); const monthEnd = dayIndex(next) - 1; const to = Math.min(monthEnd, E - 7);
    const g = [...born].filter(([, d]) => d >= from && d <= to).map(([u, d]) => [act.get(u), d]);
    const back = (a, b) => (to + b <= E ? g.filter(([s, d]) => [...s].some((x) => x - d >= a && x - d <= b)).length : null);
    if (g.length >= 20) cohorts.push({ month: m, from: isoOf(from), to: isoOf(to), whole: to === monthEnd, size: g.length, d1: back(1, 1), d7: back(1, 7), d28: back(8, 28) });
    m = next.slice(0, 7);
  }
  return { total: born.size, weeks, signups, cohorts: cohorts.slice(-4) };
}

/** The iPhone app since its counts became reliable. A month exists only after 28 such days. */
function appModel(end, { days, counts, launch, cold }) {
  const first = new Map(); const byDay = new Map();
  for (const [id, d, fd] of days) { if (d < APP_FROM || d > end) continue; first.set(id, fd); if (!byDay.has(d)) byDay.set(d, new Set()); byDay.get(d).add(id); }
  const between = (a, b) => { const s = new Set(); for (const [d, ids] of byDay) if (d >= a && d <= b) for (const i of ids) s.add(i); return s; };
  const list = []; for (let d = APP_FROM; d <= end; d = addDays(d, 1)) { const ids = byDay.get(d) || new Set(); list.push({ date: d, people: ids.size, fresh: [...ids].filter((i) => first.get(i) === d).length }); }
  const weeks = []; for (let e = end; addDays(e, -6) >= APP_FROM && weeks.length < N; e = addDays(e, -7)) {
    const a = addDays(e, -6); const cur = between(a, e); const prev = between(addDays(a, -7), addDays(a, -1));
    weeks.unshift({ end: e, wau: cur.size, dau: mean([0, 1, 2, 3, 4, 5, 6].map((j) => (byDay.get(addDays(a, j)) || new Set()).size)), new: [...cur].filter((i) => first.get(i) >= a).length, kept: [...cur].filter((i) => first.get(i) < a && prev.has(i)).length, back: [...cur].filter((i) => first.get(i) < a && !prev.has(i)).length, lost: [...prev].filter((i) => !cur.has(i)).length, prev: prev.size, mau: addDays(e, -27) >= APP_FROM ? between(addDays(e, -27), e).size : null });
  }
  if (!weeks.length) return null;
  const from = addDays(end, -6); const active = [...between(from, end)].map((i) => [...byDay].filter(([d, ids]) => d >= from && ids.has(i)).length);
  const t = (v) => { const ms = v ? parseTs(v) : NaN; return Number.isFinite(ms) ? new Date(ms).toISOString() : ''; };
  const crashes = findCrashRestarts(cold.map(([id, person, ts, build, version, prevEvent, prevTs]) => ({ id, person, ts: t(ts), build, version, prevEvent: prevEvent || '', prevTs: t(prevTs) }))).filter((c) => c.prevEvent !== 'Application Opened' && c.prevEvent !== 'Application Became Active');
  return { weeks, days: list, counts: Object.fromEntries(counts.map(([e, , p]) => [e, +p])), severalDays: active.filter((n) => n >= 2).length, launchMs: launch[0] && launch[0][0] != null ? +launch[0][0] : null, crashes: crashes.length, monthFrom: addDays(APP_FROM, 27), soFar: between(addDays(end, -27), end).size };
}

/** This week up to yesterday, beside the same days of the 8 weeks before. */
function soFarModel({ rows, yesterday, days, all, users }) {
  const Y = dayIndex(yesterday); const s = { pay: zeros(9), orders: zeros(9), newOrders: zeros(9), signups: zeros(9), visitors: zeros(9), tapped: zeros(9) };
  const slot = (iso) => { const b = Y - dayIndex(iso); return b >= 0 && b < 63 && b % 7 < days ? 8 - Math.floor(b / 7) : -1; };
  for (const o of all) { const i = slot(o.day); if (i < 0) continue; s.pay[i] += o.pay; s.orders[i]++; if (o.type === 'new') s.newOrders[i]++; }
  for (const u of users) { const i = slot(nyDay(parseTs(u.created))); if (i >= 0) s.signups[i]++; }
  for (const [p, v, t] of rows) if (+p >= 0 && +p < 9) { s.visitors[8 - p] = +v; s.tapped[8 - p] = +t; }
  const out = { from: isoOf(Y - days + 1), to: yesterday, days };
  for (const k in s) { const p = s[k].slice(0, 8); out[k] = { now: s[k][8], usual: mean(p), lo: Math.min(...p), hi: Math.max(...p) }; }
  return out;
}

/** Costs from the receipts, Anthropic overage apart, for the 6 full months before `today` and this one. */
function moneyModel({ expenses, revenue, today }) {
  const month = today.slice(0, 7); const prev = addDays(`${month}-01`, -1).slice(0, 7); const o = { expenses, revenue, monthsBack: 7 };
  const now = computeFinanceStats({ ...o, asOfMonth: month, excludeOverage: true }); const withOver = computeFinanceStats({ ...o, asOfMonth: month }); const last = computeFinanceStats({ ...o, asOfMonth: prev, excludeOverage: true });
  const scraping = {};
  for (const x of expenses) if (x.category === 'scraping') { const m = scraping[String(x.date).slice(0, 7)] = scraping[String(x.date).slice(0, 7)] || {}; m[x.vendor] = (m[x.vendor] || 0) + (x.amountBusiness ?? x.amountUsd ?? 0); }
  const months = now.trend.map((t, i) => ({ month: t.month, cost: t.expense, overage: withOver.trend[i].expense - t.expense, scraping: scraping[t.month] || {} }));
  const pick = (l) => l.map((v) => ({ key: v.vendorKey, vendor: v.vendor, amount: v.amount }));
  return { months, vendorsLast: pick(last.byVendor), vendorsNow: pick(now.byVendor) };
}

/** Google clicks in 26 blocks of 7 days ending on Google's own last finished day. */
function searchModel({ lastFinal, days, under, early, unsure, texts }, end) {
  const stop = lastFinal < end ? lastFinal : end; const S = dayIndex(stop); const b = zeros().map(() => ({ clicks: 0, shown: 0, pos: 0, days: 0 }));
  for (const [d, c, i, p] of days) { const k = LAST - Math.floor((S - dayIndex(d)) / 7); if (dayIndex(d) <= S && k >= 0) { b[k].clicks += c; b[k].shown += i; b[k].pos += p * i; b[k].days++; } }
  return { end: stop, weeks: b.map((x, i) => ({ end: isoOf(S - 7 * (LAST - i)), clicks: x.clicks, position: div(x.pos, x.shown) })), under, early, unsure, texts };
}

module.exports = { N, LAST, sum, mean, div, level, zTest, customerType, buildModel, moneyModel, searchModel, appModel, soFarModel, summarizeAccounts };
