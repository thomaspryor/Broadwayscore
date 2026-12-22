'use strict';
/**
 * affiliate-weekly-email.js (BRO-9749): the owner's weekly ticket-commission email.
 *
 * Replaces the plain dump that scripts/affiliate-report.js sends. Same look and rules as the
 * cost emails (expense-report-email.js): a lead sentence, tiles that say whether each number is
 * inside its normal range (judge(): last week against the 8 weeks before), one trend chart, then
 * what moved it. Owner-only transactional send, never a broadcast (CLAUDE.md rule 17).
 *
 * Sources, all already used elsewhere:
 *   - getAffiliateStats (affiliate-stats.js): last week's totals, customer mix, sales by page.
 *   - Impact actions since tracking began: the weekly history (same Pacific-day weeks).
 *   - PostHog ticket clicks, real-visitor lens (fetchPosthogDailyClicks).
 *   - revenue-ledger.json (finance dashboard): commission by month, paid or not yet.
 */
const { escapeHtml, FONT } = require('./email-templates');
const { sendOwnerEmail, findEarlierSend } = require('./owner-email-send');
const { renderChartPng } = require('./quickchart');
const { judge, money } = require('./expense-report');
const { analyzeTodaytixMix } = require('./affiliate-stats');

const FROM_NAME = 'BWSC Revenue';
const GREEN = '#047857';
const RED = '#b91c1c';
const GREY = '#6b7280';
const INK = '#111827';
const BAR = '#4f46e5';
const DAY = 864e5;
const TRACKING_SINCE = '2026-03-30'; // first week of Impact data (weekly-brief-gather.js)
const HISTORY_WEEKS = 8;             // weeks judge() compares against
const CHART_WEEKS = 26;

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const attr = (v) => escapeHtml(v).replace(/"/g, '&quot;');
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthLabel = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
const n0 = (v) => Math.round(Number(v) || 0).toLocaleString('en-US');
const cents = (v) => `$${(Number(v) || 0).toFixed(2)}`;

// ---------------------------------------------------------------- gather (network)
//
// Weeks are Monday to Sunday in New York, the same weeks the Monday traffic email counts ticket
// sales in (weekly-brief-gather.js gatherTicketWeeks), so the two emails show the same numbers.

const TZ = 'America/New_York';
const nyDay = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: TZ });
const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7));
/** Monday of the last full week before `today` (a New York YYYY-MM-DD). */
const lastFullWeek = (today) => addDays(mondayOf(today), -7);
// Impact dates without an offset are UTC (affiliate-surfaces.js instant()).
const instant = (v) => { const t = String(v || ''); return t ? Date.parse(/Z|[+-]\d\d:?\d\d$/.test(t) ? t : `${t}Z`) : NaN; };
// New York day of an Impact action, or null when it has no usable date (never throws).
const actionDay = (a) => { const t = instant(a.EventDate || a.CreationDate); return Number.isFinite(t) ? nyDay(t) : null; };
const sqlStr = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function posthogQuery(hogql, { timeoutMs, fetchImpl = fetch } = {}) {
  const key = process.env.POSTHOG_PERSONAL_API_KEY; const project = process.env.POSTHOG_PROJECT_ID;
  if (!key || !project) throw new Error('PostHog credentials missing');
  const res = await fetchImpl(`https://us.posthog.com/api/projects/${project}/query/`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: hogql } }), signal: AbortSignal.timeout(timeoutMs || 60000),
  });
  if (!res.ok) throw new Error(`PostHog HTTP ${res.status}`);
  const data = await res.json();
  // An incomplete result must not pass as a complete week (affiliate-surfaces.js does the same).
  if (!Array.isArray(data.results) || data.error || (data.query_status && data.query_status.complete === false)) throw new Error('PostHog returned an incomplete result');
  return data.results;
}

/**
 * Everything the email needs for the week starting `weekStart` (a New York Monday): every
 * Impact sale since tracking began (history and this week from one set), real-visitor ticket
 * clicks by day and seller, and the click each sale came from (page and show).
 * Throws when Impact fails: a report without sales must not go out. Clicks and attribution
 * failures come back as errors and the email says what did not load.
 */
async function gatherWeek(weekStart, { fetchRange = require('./affiliate-stats').fetchImpactActionsRange, query = posthogQuery, timeoutMs = require('./affiliate-stats').CI_FETCH_TIMEOUT_MS } = {}) {
  const retry = require('./provider-fetch-retry').fetchWithOneRetry;
  const first = mondayOf(TRACKING_SINCE);
  const weekEnd = addDays(weekStart, 6);
  // 35-day pieces (Impact caps a call at 45 days); a day of slack either side for time zones.
  const to = addDays(weekEnd, 2);
  const pieces = [];
  for (let a = addDays(first, -1); a < to; a = addDays(a, 35)) pieces.push([a, addDays(a, 35) < to ? addDays(a, 35) : to]);
  const actions = []; const seen = new Set();
  for (let i = 0; i < pieces.length; i += 3) {
    const got = await Promise.all(pieces.slice(i, i + 3).map(([a, b]) => retry(() => fetchRange(new Date(`${a}T00:00:00Z`), new Date(`${b}T00:00:00Z`), { timeoutMs }), 'impact', { logPrefix: '[affiliate-email]' })));
    // Reversed (cancelled) orders are left out, as in affiliate-surfaces.js activeActions().
    for (const rows of got) for (const a of rows) { if (a.Id && seen.has(a.Id)) continue; if (a.Id) seen.add(a.Id); if (String(a.State || '').toUpperCase() === 'REVERSED') continue; actions.push(a); }
  }
  const errors = [];
  const { REAL_USERS_WHERE } = require('./posthog-query');
  const clickFrom = addDays(weekStart, -7 * HISTORY_WEEKS);
  let clickRows = null;
  try {
    clickRows = (await retry(() => query(`
      SELECT toString(toDate(timestamp, '${TZ}')) AS d, properties.platform AS p, toString(properties.is_affiliate) AS aff, count() AS n
      FROM events
      WHERE event = 'ticket_click'
        AND timestamp >= toDateTime(${sqlStr(`${clickFrom} 00:00:00`)}, '${TZ}')
        AND timestamp < toDateTime(${sqlStr(`${addDays(weekEnd, 1)} 00:00:00`)}, '${TZ}')
        AND ${REAL_USERS_WHERE}
      GROUP BY d, p, aff
      LIMIT 10000`, { timeoutMs }), 'posthog', { logPrefix: '[affiliate-email]' }))
      .map(([d, p, aff, n]) => ({ date: d, platform: String(p || 'Unknown'), affiliate: aff === 'true' || aff === '1', clicks: Number(n) || 0 }));
  } catch (e) { errors.push(`ticket clicks (${e.message})`); }

  // The click each of this week's web sales came from: the visitor's latest click to that seller
  // at or before Impact's referral time (the same rule as affiliate-surfaces.js).
  const week = actions.filter((a) => { const d = actionDay(a); return d && d >= weekStart && d <= weekEnd; });
  const ids = [...new Set(week.filter((a) => !require('./affiliate-surfaces').isAppAction(a) && a.SubId1).map((a) => String(a.SubId1).trim()))];
  let saleClicks = null;
  if (ids.length) {
    try {
      const rows = await retry(() => query(`
        SELECT distinct_id, properties.platform, toUnixTimestamp64Milli(timestamp), properties.page_type, properties.show_name
        FROM events
        WHERE event = 'ticket_click' AND distinct_id IN (${ids.map(sqlStr).join(',')})
          AND timestamp <= toDateTime(${sqlStr(`${addDays(weekEnd, 2)} 00:00:00`)}, '${TZ}')
        ORDER BY timestamp DESC LIMIT 20000`, { timeoutMs }), 'posthog', { logPrefix: '[affiliate-email]' });
      if (rows.length >= 20000) throw new Error('too many clicks to match');
      saleClicks = rows.map(([id, platform, ts, pageType, show]) => ({ id: String(id), platform: String(platform || ''), time: Number(ts), pageType: String(pageType || ''), show: show ? String(show) : null }));
    } catch (e) { errors.push(`which page and show each sale came from (${e.message})`); }
  } else saleClicks = [];
  return { weekStart, actions, clickRows, saleClicks, errors };
}

// ---------------------------------------------------------------- report (pure)

const PAGE_LABELS = { show: 'Show page', showtimes: 'Showtimes', guide: 'Guides', app: 'App pages', comparison: 'Comparison', browse: 'Browse', lottery: 'Lottery guide', rush: 'Rush guide', 'discount-tickets': 'Discount tickets' };

/** Pure: which page and show each sale came from. */
function attributeSales(week, saleClicks) {
  const { isAppAction } = require('./affiliate-surfaces');
  const byVisitor = new Map();
  for (const c of saleClicks || []) { if (!byVisitor.has(c.id)) byVisitor.set(c.id, []); byVisitor.get(c.id).push(c); }
  for (const list of byVisitor.values()) list.sort((a, b) => b.time - a.time);
  return week.map((a) => {
    const payout = parseFloat(a.Payout) || 0;
    if (isAppAction(a)) return { page: 'iPhone app', show: null, payout };
    const ref = instant(a.ReferringDate);
    const click = saleClicks && (byVisitor.get(String(a.SubId1 || '').trim()) || []).find((c) =>
      c.platform.toLowerCase() === String(a.CampaignName || '').toLowerCase() && Number.isFinite(ref) && c.time <= ref + 999);
    if (!click) return { page: 'Page not known', show: null, payout };
    return { page: PAGE_LABELS[click.pageType.toLowerCase()] || 'Page not known', show: click.show, payout };
  });
}

/**
 * Pure. `g` is gatherWeek() output; `ledger` the revenue-ledger rows or null.
 */
function buildAffiliateReport(g, { ledger = null } = {}) {
  const { weekStart } = g;
  const weekEnd = addDays(weekStart, 6);
  const first = mondayOf(TRACKING_SINCE);
  const weeks = [];
  for (let w = first; w <= weekStart; w = addDays(w, 7)) weeks.push(w);
  const bucket = new Map(weeks.map((w) => [w, { weekStart: w, orders: 0, commission: 0, sales: 0, tt: [], acts: [] }]));
  for (const a of g.actions) {
    const d = actionDay(a);
    if (!d) continue;
    const b = bucket.get(mondayOf(d));
    if (!b) continue;
    b.orders += 1; b.commission += parseFloat(a.Payout) || 0; b.sales += parseFloat(a.Amount) || 0;
    if (a.CampaignName === 'TodayTix') b.tt.push(a);
    b.acts.push(a);
  }
  const all = weeks.map((w) => bucket.get(w));
  for (const b of all) { b.mix = b.tt.length ? analyzeTodaytixMix(b.tt) : null; b.newCustomers = b.mix ? b.mix.newCount : 0; }
  const curB = all[all.length - 1];
  const history = all.slice(0, -1).map(({ weekStart: w, orders, commission, sales, newCustomers }) => ({ weekStart: w, orders, commission, sales, newCustomers }));
  const cur = { commission: curB.commission, orders: curB.orders, sales: curB.sales, newCustomers: curB.newCustomers };
  const recent = history.slice(-HISTORY_WEEKS);
  const j = (k) => judge(cur[k], recent.map((h) => h[k]));
  const verdicts = { commission: j('commission'), orders: j('orders'), newCustomers: j('newCustomers') };
  const best = Math.max(0, ...history.map((h) => h.commission));

  // Ticket clicks, real visitors, the same New York weeks.
  let clickInfo = null; let unpaid = []; let unpaidClicks = 0; let allClicks = 0;
  if (g.clickRows) {
    const wk = (w) => g.clickRows.filter((r) => r.date >= w && r.date <= addDays(w, 6));
    const sumOf = (rows, f = () => true) => rows.filter(f).reduce((a, r) => a + r.clicks, 0);
    const curRows = wk(weekStart);
    allClicks = sumOf(curRows);
    const isTT = (r) => /^todaytix$/i.test(r.platform);
    const ch = recent.map((h) => { const rows = wk(h.weekStart); return { clicks: sumOf(rows), tt: sumOf(rows, isTT), h }; }).filter((x) => x.clicks > 0);
    const curTT = sumOf(curRows, isTT);
    // Orders per TodayTix click: web orders only (app sales have no site click).
    const { isAppAction } = require('./affiliate-surfaces');
    const webOrders = (b) => b.acts.filter((a) => a.CampaignName === 'TodayTix' && !isAppAction(a)).length;
    const mean = (xs) => (xs.length >= 4 ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    clickInfo = {
      clicks: allClicks,
      verdict: judge(allClicks, ch.map((x) => x.clicks)),
      perClick: allClicks ? cur.commission / allClicks : null,
      perClickUsual: mean(ch.map((x) => x.h.commission / x.clicks)),
      orderRate: curTT ? webOrders(curB) / curTT : null,
      orderRateUsual: mean(ch.filter((x) => x.tt).map((x) => webOrders(bucket.get(x.h.weekStart)) / x.tt)),
    };
    const m = new Map();
    for (const r of curRows.filter((x) => !x.affiliate)) {
      const name = /official|website|\.com$/i.test(r.platform) ? 'show websites' : /^unknown$/i.test(r.platform) ? 'unknown' : r.platform;
      m.set(name, (m.get(name) || 0) + r.clicks);
    }
    unpaid = [...m].map(([platform, clicks]) => ({ platform, clicks })).sort((a, b) => b.clicks - a.clicks);
    unpaidClicks = unpaid.reduce((a, p) => a + p.clicks, 0);
  }

  // What drove it.
  const drivers = [];
  const mix = curB.mix;
  if (mix) {
    const other = cur.orders - mix.newCount - mix.existingCount;
    drivers.push({ kind: 'mix', newCount: mix.newCount, newPayout: mix.newPayout, existingCount: mix.existingCount, existingPayout: mix.existingPayout, other, otherPayout: Math.max(0, cur.commission - mix.newPayout - mix.existingPayout), promoZero: mix.promoZeroCount });
  }
  const byBuyer = new Map();
  for (const a of curB.acts) {
    const id = String(a.SubId1 || '').trim(); if (!id) continue;
    const b = byBuyer.get(id) || { orders: 0, sales: 0, payout: 0 };
    b.orders += 1; b.sales += parseFloat(a.Amount) || 0; b.payout += parseFloat(a.Payout) || 0; byBuyer.set(id, b);
  }
  const big = [...byBuyer.values()].filter((b) => b.orders >= 3).sort((a, b) => b.orders - a.orders || b.sales - a.sales);
  if (big.length) drivers.push({ kind: 'repeat', buyers: big.length, orders: big.reduce((a, b) => a + b.orders, 0), payout: big.reduce((a, b) => a + b.payout, 0), top: big[0] });

  // Where the sales started, and which shows.
  const attributed = attributeSales(curB.acts, g.saleClicks);
  const group = (key) => {
    const m = new Map();
    for (const s of attributed) { const k = s[key]; if (!k) continue; const r = m.get(k) || { name: k, orders: 0, commission: 0 }; r.orders += 1; r.commission += s.payout; m.set(k, r); }
    return [...m.values()].sort((a, b) => b.commission - a.commission || b.orders - a.orders);
  };
  const pages = g.saleClicks ? group('page') : null;
  const showsAll = g.saleClicks ? group('show') : null;
  const showsKnown = showsAll ? showsAll.reduce((a, s) => a + s.orders, 0) : 0;

  // Commission by month, from the finance dashboard's ledger.
  let months = null;
  if (Array.isArray(ledger)) {
    const byMonth = new Map();
    for (const r of ledger) {
      if (r.sourceKey !== 'affiliate' || !/^\d{4}-\d{2}$/.test(r.month || '')) continue;
      const mm = byMonth.get(r.month) || { month: r.month, paid: 0, pending: 0 };
      if (r.status === 'pending') mm.pending += Number(r.amountUsd) || 0; else mm.paid += Number(r.amountUsd) || 0;
      byMonth.set(r.month, mm);
    }
    months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-6);
  }

  return {
    weekStart, weekEnd, cur, verdicts, history, best, clickInfo, drivers, pages,
    appOrders: attributed.filter((x) => x.page === 'iPhone app').length,
    shows: showsAll ? showsAll.slice(0, 5) : null, showsOther: showsAll ? showsAll.slice(5) : [], showsKnown,
    months, unpaid: unpaid.slice(0, 4), unpaidOther: unpaid.slice(4).reduce((a, p) => a + p.clicks, 0), unpaidClicks, allClicks,
    missing: g.errors || [], weeksOfHistory: recent.length,
  };
}

// ---------------------------------------------------------------- render

function tile(label, value, sub, color = GREY) {
  return `<div style="display:inline-block;box-sizing:border-box;width:48.5%;min-height:96px;margin:0 1.5% 8px 0;padding:10px;border:1px solid #e5e7eb;border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.3;">`
    + `<div style="font-size:14px;color:${GREY};">${escapeHtml(label)}</div>`
    + `<div style="font-size:24px;font-weight:700;color:${INK};margin:2px 0;">${escapeHtml(value)}</div>`
    + `<div style="font-size:14px;color:${color};${color !== GREY ? 'font-weight:600;' : ''}">${escapeHtml(sub)}</div>`
    + '</div>';
}
const tiles = (...ts) => `<div style="font-size:0;margin:4px 0 4px;">${ts.join('')}</div>`;

function table(head, rows, { alignRight = [] } = {}) {
  const th = head.map((h, i) => `<th style="padding:6px 4px;border-bottom:2px solid #e5e7eb;text-align:${alignRight.includes(i) ? 'right' : 'left'};font-size:14px;color:${GREY};font-weight:600;white-space:nowrap;">${escapeHtml(h)}</th>`).join('');
  const tr = rows.map((r) => `<tr>${r.map((c, i) => `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;text-align:${alignRight.includes(i) ? 'right' : 'left'};color:${INK};">${escapeHtml(c)}</td>`).join('')}</tr>`).join('');
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:4px 0;"><tr>${th}</tr>${tr}</table>`;
}

const wrap = (parts) => require('./email-type-floor').enforceTypeFloor(`<div style="font-family:${FONT};font-size:15px;line-height:1.5;color:${INK};max-width:640px;">${parts.join('')}</div>`);

/** "usual $90 to $250" line plus a colour only when outside it. */
function usualLine(v, fmt) {
  if (!v || v.verdict === 'too-few' || v.verdict === 'no-data') return ['Not enough weeks yet to say what is usual', GREY];
  const range = `usual ${fmt(v.low)} to ${fmt(v.high)}`;
  if (v.verdict === 'up') return [`Above the ${range}`, GREEN];
  if (v.verdict === 'down') return [`Below the ${range}`, RED];
  return [`Normal (${range})`, GREY];
}

function verdictWord(v) {
  return v.verdict === 'up' ? 'above its usual range' : v.verdict === 'down' ? 'below its usual range' : v.verdict === 'normal' ? 'inside its usual range' : 'with too few weeks to judge';
}

function leadSentence(r) {
  const v = r.verdicts.commission;
  let s = `Ticket sales through the site earned ${money(r.cur.commission)} in commission last week, ${verdictWord(v)}`;
  if (v.mean != null && v.verdict !== 'too-few') s += ` (a usual week is about ${money(v.mean)})`;
  return `${s}.`;
}

/** The second, plain sentence: why, in one line. */
function whySentence(r) {
  const v = r.verdicts.commission;
  const mix = r.drivers.find((d) => d.kind === 'mix');
  const parts = [];
  if (r.cur.commission > r.best && r.history.length >= 8) parts.push('Best week since tracking began in March.');
  if (mix && r.cur.commission > 0 && mix.newPayout / r.cur.commission >= 0.5 && v.verdict === 'up') parts.push(`Most of it came from ${mix.newCount} new TodayTix customers.`);
  if (v.verdict === 'down' && r.verdicts.orders.verdict !== 'down') parts.push('Orders held up, so the drop is mostly fewer new customers or smaller orders.');
  const top = r.shows && r.shows[0];
  if (top && r.cur.commission > 0 && top.commission / r.cur.commission >= 0.25) parts.push(`${top.name} earned the most (${money(top.commission)}).`);
  return parts.join(' ');
}

function buildAffiliateSubject(r) {
  const v = r.verdicts.commission.verdict;
  const tag = v === 'up' ? 'above usual' : v === 'down' ? 'below usual' : v === 'normal' ? 'normal week' : 'new';
  return `Ticket commission, week of ${shortDate(r.weekStart)}: ${money(r.cur.commission)}, ${tag}`;
}

function buildAffiliateHtml(r, { images = {} } = {}) {
  const parts = [];
  const endLabel = r.weekStart.slice(5, 7) === r.weekEnd.slice(5, 7) ? String(Number(r.weekEnd.slice(8))) : shortDate(r.weekEnd);
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Ticket commission, ${escapeHtml(shortDate(r.weekStart))}-${escapeHtml(endLabel)}</h1>`);
  const why = whySentence(r);
  parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(leadSentence(r))}</strong>${why ? ` ${escapeHtml(why)}` : ''}</p>`);

  const dollars = (v) => money(Math.round(v));
  const [cLine, cCol] = usualLine(r.verdicts.commission, dollars);
  const [oLine, oCol] = usualLine(r.verdicts.orders, n0);
  const [nLine, nCol] = usualLine(r.verdicts.newCustomers, n0);
  const ts = [
    tile('Commission', money(r.cur.commission), cLine, cCol),
    tile('Ticket orders', n0(r.cur.orders), oLine, oCol),
    tile('New customers', n0(r.cur.newCustomers), nLine, nCol),
    tile('Tickets sold', money(r.cur.sales), r.cur.orders ? `${money(r.cur.sales / r.cur.orders)} an order` : ''),
  ];
  if (r.clickInfo) {
    const [kLine, kCol] = usualLine(r.clickInfo.verdict, n0);
    ts.push(tile('Ticket clicks', n0(r.clickInfo.clicks), kLine, kCol));
    const pc = r.clickInfo.perClick; const pu = r.clickInfo.perClickUsual;
    const ratio = pc != null && pu ? pc / pu : null;
    ts.push(tile('Earned per click', pc != null ? cents(pc) : 'n/a', pu != null ? `usual ${cents(pu)}${ratio >= 1.5 ? `, ${ratio >= 1.9 ? 'about double' : 'well above'}` : ratio != null && ratio <= 0.67 ? ', well below' : ''}` : ''));
  }
  parts.push(tiles(...ts));

  if (images.trend) parts.push(`<p style="margin:12px 0 8px;"><img src="${attr(images.trend)}" alt="Commission by week" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"><br><span style="font-size:14px;color:${GREY};">Dashed lines: the usual range, from the 8 weeks before.</span></p>`);

  parts.push(`${H2}What drove it</h2>`);
  const items = [];
  for (const d of r.drivers) {
    if (d.kind === 'mix') {
      let t = `<strong>${n0(d.newCount)} new TodayTix customers</strong> earned ${money(d.newPayout)}, and ${n0(d.existingCount)} orders from people who already use TodayTix earned ${money(d.existingPayout)}. TodayTix pays us 5% on a new customer's order and 1% on a returning one's, so new customers move this number most.`;
      if (d.other > 0) t += ` The other ${n0(d.other)} order${d.other === 1 ? '' : 's'} ${d.otherPayout < 0.005 ? 'paid $0' : `earned ${money(d.otherPayout)} at an unusual rate`}${d.promoZero ? ` (${n0(d.promoZero)} used promo codes)` : ''}.`;
      items.push(t);
    }
    if (d.kind === 'repeat') items.push(`<strong>${d.buyers} buyer${d.buyers === 1 ? '' : 's'} placed 3 or more orders</strong> (${n0(d.orders)} orders, ${money(d.payout)} commission). The busiest placed ${d.top.orders} orders worth ${money(d.top.sales)}. A few big buyers can make one week jump, so read the trend, not the week.`);
  }
  if (r.clickInfo && r.clickInfo.orderRate != null && r.clickInfo.orderRateUsual != null) {
    items.push(`There were <strong>${Math.round(r.clickInfo.orderRate * 100)} orders for every 100 clicks to TodayTix</strong> (usual ${Math.round(r.clickInfo.orderRateUsual * 100)}). Some orders come from clicks in earlier weeks, so this is a rough guide.`);
  }
  parts.push(items.length ? `<ul style="margin:0;padding-left:20px;">${items.map((i) => `<li style="margin:0 0 6px;">${i}</li>`).join('')}</ul>` : '<p style="margin:0;">No sales last week.</p>');

  if (r.shows && r.shows.length) {
    parts.push(`${H2}Shows that earned the most</h2>`);
    const rows = r.shows.map((x) => [x.name, n0(x.orders), money(x.commission)]);
    if (r.showsOther.length) rows.push([`${r.showsOther.length} other show${r.showsOther.length === 1 ? '' : 's'}`, n0(r.showsOther.reduce((a, x) => a + x.orders, 0)), money(r.showsOther.reduce((a, x) => a + x.commission, 0))]);
    parts.push(table(['Show', 'Orders', 'Commission'], rows, { alignRight: [1, 2] }));
    const unknown = r.cur.orders - r.showsKnown;
    parts.push(`<p style="margin:4px 0 0;font-size:14px;color:${GREY};">The show is the one whose ticket button the buyer last tapped on the site. TodayTix doesn't say what was bought, so the order may be for another show.${unknown > 0 ? ` ${n0(unknown)} order${unknown === 1 ? ' is' : 's are'} not in this table${r.appOrders ? ` (${n0(r.appOrders)} from the iPhone app, the rest with no matching click)` : ' (no matching click)'}.` : ''}</p>`);
  }

  if (r.pages && r.pages.length) {
    parts.push(`${H2}Where the sales started</h2>`);
    parts.push(table(['Page', 'Orders', 'Commission'], r.pages.map((x) => [x.name, n0(x.orders), money(x.commission)]), { alignRight: [1, 2] }));
  }

  if (r.months && r.months.length) {
    parts.push(`${H2}Commission by month</h2>`);
    if (images.months) parts.push(`<p style="margin:4px 0 8px;"><img src="${attr(images.months)}" alt="Commission by month, booked and still pending" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);
    else parts.push(table(['Month', 'Booked', 'Pending'], r.months.map((m) => [monthLabel(m.month), m.paid ? money(m.paid) : '', m.pending ? money(m.pending) : '']), { alignRight: [1, 2] }));
    parts.push(`<p style="margin:0;font-size:14px;color:${GREY};">From your finance dashboard. A month is booked about two weeks after it ends; until then it shows as pending. The latest month is not over yet.</p>`);
  }

  if (r.unpaidClicks > 0 && r.allClicks > 0) {
    parts.push(`${H2}Clicks that earn nothing</h2>`);
    const list = r.unpaid.map((x) => `${x.platform} ${n0(x.clicks)}`);
    if (r.unpaidOther) list.push(`other ${n0(r.unpaidOther)}`);
    parts.push(`<p style="margin:0;">${n0(r.unpaidClicks)} of the ${n0(r.allClicks)} ticket clicks (${Math.round(r.unpaidClicks / r.allClicks * 100)}%) went to places we earn nothing from: ${escapeHtml(list.join(', '))}.</p>`);
  }

  const notes = [`Sales and commission come from Impact, the service that tracks our TodayTix sales (cancelled orders left out; SeatPlan sales are not included); weeks run Monday to Sunday, New York time, the same as the Monday traffic email. Orders count when placed, and TodayTix can still cancel a few. Earned per click includes iPhone app sales. Usual ranges come from the ${r.weeksOfHistory} weeks before, and a number only counts as unusual when it is well outside them.`];
  if (r.clickInfo) notes.push('Ticket clicks count real visitors only (your own visits and known bot countries are left out).');
  if (r.missing.length) notes.push(`Did not load this week: ${r.missing.join('; ')}.`);
  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">${escapeHtml(notes.join(' '))}</p>`);
  return wrap(parts);
}

function trendChart(r) {
  const weeks = [...r.history.slice(-(CHART_WEEKS - 1)), { weekStart: r.weekStart, commission: r.cur.commission }];
  const v = r.verdicts.commission;
  const last = weeks.length - 1;
  const datasets = [
    { type: 'bar', yAxisID: 'bars', label: 'Earlier weeks', data: weeks.map((w, i) => (i === last ? null : Math.round(w.commission))), backgroundColor: '#c7d2fe' },
    { type: 'bar', yAxisID: 'bars', label: 'Last week', data: weeks.map((w, i) => (i === last ? Math.round(w.commission) : null)), backgroundColor: BAR },
  ];
  const top = Math.max(...weeks.map((w) => w.commission), v.high || 0);
  const step = top > 1000 ? 500 : top > 400 ? 200 : 100;
  const yMax = Math.ceil((top * 1.05) / step) * step;
  if (v.verdict !== 'too-few' && v.high != null) {
    // The range comes from the last 8 weeks, so draw it over those weeks and last week only.
    // Lines sit on their own unstacked axis with the same scale, so they are not stacked onto each other.
    const band = (x) => weeks.map((_, i) => (i >= last - r.weeksOfHistory ? Math.round(x) : null));
    const line = { type: 'line', yAxisID: 'band', borderColor: '#374151', borderDash: [6, 4], borderWidth: 2, pointRadius: 0, fill: false, label: 'hidden' };
    datasets.push({ ...line, data: band(v.high) }, { ...line, data: band(v.low) });
  }
  return {
    type: 'bar',
    data: { labels: weeks.map((w) => shortDate(w.weekStart)), datasets },
    options: {
      title: { display: true, text: 'Commission by week', fontSize: 18 },
      legend: { position: 'bottom', labels: { boxWidth: 14, fontSize: 14, filter: '__FILTER__' } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 13, maxTicksLimit: 7, maxRotation: 0 }, gridLines: { display: false } }],
        yAxes: [
          { id: 'bars', stacked: true, ticks: { min: 0, max: yMax, stepSize: step, fontSize: 14, callback: '__DOLLAR__' } },
          { id: 'band', display: false, stacked: false, ticks: { min: 0, max: yMax } },
        ],
      },
    },
  };
}

function monthsChart(r) {
  const ms = r.months;
  return {
    type: 'bar',
    data: {
      labels: ms.map((m) => monthLabel(m.month)),
      datasets: [
        { label: 'Booked', data: ms.map((m) => Math.round(m.paid)), backgroundColor: BAR },
        { label: 'Pending', data: ms.map((m) => Math.round(m.pending)), backgroundColor: '#c7d2fe' },
      ],
    },
    options: {
      legend: { position: 'bottom', labels: { boxWidth: 14, fontSize: 15 } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 15 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { min: 0, beginAtZero: true, fontSize: 14, maxTicksLimit: 5, callback: '__DOLLAR__' } }],
      },
    },
  };
}

// QuickChart accepts a JavaScript chart string, so callbacks survive the trip as functions.
function chartSource(cfg) {
  return JSON.stringify(cfg)
    .replace('"__FILTER__"', 'function(item){return item.text!=="hidden";}')
    .replace(/"__DOLLAR__"/g, 'function(v){return "$"+v;}');
}

/** Render, then send to the owner (or `to`). dryRun returns the html and chart PNGs. */
async function sendAffiliateEmail(r, { to, subjectPrefix = '', dryRun = false, fetchImpl, idempotent = true, findEarlier, onAttempt, post } = {}) {
  const attachments = []; const images = {}; const pngs = {};
  const charts = [['trend', trendChart(r), 260]];
  if (r.months && r.months.length) charts.push(['months', monthsChart(r), 220]);
  for (const [k, cfg, h] of charts) {
    const png = await renderChartPng(chartSource(cfg), { width: 360, height: h, ...(fetchImpl ? { fetchImpl } : {}) });
    if (png) { pngs[k] = png; images[k] = `cid:aff-${k}`; attachments.push({ filename: `aff-${k}.png`, content: png.toString('base64'), content_id: `aff-${k}` }); }
  }
  const html = buildAffiliateHtml(r, { images });
  const subject = `${subjectPrefix}${buildAffiliateSubject(r)}`;
  const owner = to || process.env.OWNER_EMAIL;
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html, pngs };
  if (!process.env.RESEND_API_KEY || !owner) throw new Error('RESEND_API_KEY or OWNER_EMAIL not set');
  if (idempotent) {
    // One email per week: Resend's own sent list is the record (the Idempotency-Key lasts 24h only).
    const needle = `Ticket commission, week of ${shortDate(r.weekStart)}:`;
    const earlier = await (findEarlier || findEarlierSend)({ subjectNeedle: needle, to: owner, sinceMs: Date.parse(`${r.weekStart}T00:00:00Z`), startsWith: true });
    if (earlier) return { sent: false, alreadySent: true, reason: `already sent (${earlier.id})`, subject, html, pngs };
  }
  // Tell the workflow a send was attempted: a failure from here on may still have delivered,
  // so the old report must not go out as well (double email).
  if (onAttempt) onAttempt();
  const { id } = await sendOwnerEmail({ fromName: FROM_NAME, subject, html, attachments, to: owner, keyPrefix: 'affiliate-weekly', weekKey: r.weekStart, payloadHash: idempotent ? '' : String(Date.now()), ...(post ? { post, retryOpts: { delaysMs: [], log: () => {} } } : {}) });
  return { sent: true, id, subject, to: owner, html, pngs };
}

module.exports = {
  gatherWeek, attributeSales, buildAffiliateReport, buildAffiliateHtml, buildAffiliateSubject, lastFullWeek, nyDay,
  trendChart, monthsChart, chartSource, sendAffiliateEmail, leadSentence, whySentence, addDays, TRACKING_SINCE, HISTORY_WEEKS,
};
