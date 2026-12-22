'use strict';
/**
 * affiliate-email.js (BRO-9749): the owner's weekly ticket-commission email.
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
const PAGE_NAMES = { Unmatched: 'Page not known', 'No visitor id': 'Page not known (no visitor id)' };

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const attr = (v) => escapeHtml(v).replace(/"/g, '&quot;');
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const pacificDay = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date(ts));
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthLabel = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
const n0 = (v) => Math.round(Number(v) || 0).toLocaleString('en-US');
const cents = (v) => `$${(Number(v) || 0).toFixed(2)}`;

// ---------------------------------------------------------------- history (network)

/**
 * Weekly Impact totals for the weeks before `weekStart` (a YYYY-MM-DD Pacific day, the start of
 * the reported week), oldest first. Weeks are 7 Pacific days, the same days getAffiliateStats
 * uses for the reported week, so the last bar and the tiles agree. Throws on any failed piece:
 * a half history would make a normal week look unusual.
 */
async function gatherHistory(weekStart, { fetchRange = require('./affiliate-stats').fetchImpactActionsRange, timeoutMs = require('./affiliate-stats').CI_FETCH_TIMEOUT_MS } = {}) {
  const weeks = [];
  for (let w = addDays(weekStart, -7); w >= addDays(TRACKING_SINCE, -6) && weeks.length < CHART_WEEKS - 1; w = addDays(w, -7)) weeks.unshift(w);
  if (!weeks.length) return [];
  // Impact caps one call at 45 days; 35-day pieces, a day of slack either side for time zones.
  const from = addDays(weeks[0], -1); const to = addDays(weekStart, 1);
  const pieces = [];
  for (let a = from; a < to; a = addDays(a, 35)) pieces.push([a, addDays(a, 35) < to ? addDays(a, 35) : to]);
  const retry = require('./provider-fetch-retry').fetchWithOneRetry;
  const acts = [];
  for (let i = 0; i < pieces.length; i += 3) {
    const got = await Promise.all(pieces.slice(i, i + 3).map(([a, b]) => retry(() => fetchRange(new Date(`${a}T00:00:00Z`), new Date(`${b}T00:00:00Z`), { timeoutMs }), 'impact', { logPrefix: '[affiliate-email]' })));
    for (const rows of got) acts.push(...rows);
  }
  return bucketWeeks(acts, weeks);
}

/** Pure: Impact actions into the given week starts. Duplicate ids (piece overlap) count once. */
function bucketWeeks(actions, weeks) {
  const index = new Map(weeks.map((w, i) => [w, i]));
  const out = weeks.map((w) => ({ weekStart: w, orders: 0, commission: 0, sales: 0, newCustomers: 0, tt: [] }));
  const seen = new Set();
  for (const a of actions) {
    if (a.Id && seen.has(a.Id)) continue;
    if (a.Id) seen.add(a.Id);
    const d = pacificDay(a.EventDate || a.CreationDate);
    // Which week: the latest start on or before d.
    const daysFromFirst = Math.floor((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${weeks[0]}T12:00:00Z`)) / DAY);
    if (daysFromFirst < 0) continue;
    const i = index.get(addDays(weeks[0], Math.floor(daysFromFirst / 7) * 7));
    if (i == null) continue;
    const b = out[i];
    b.orders += 1;
    b.commission += parseFloat(a.Payout) || 0;
    b.sales += parseFloat(a.Amount) || 0;
    if (a.CampaignName === 'TodayTix') b.tt.push(a);
  }
  for (const b of out) { b.newCustomers = b.tt.length ? analyzeTodaytixMix(b.tt).newCount : 0; delete b.tt; }
  return out;
}

/** Pure: daily click rows into week sums for the given week starts. */
function weeklyClicks(rows, weekStarts) {
  return weekStarts.map((w) => {
    let clicks = 0; let tt = 0;
    for (const r of rows) if (r.date >= w && r.date <= addDays(w, 6)) { clicks += r.clicks; tt += r.ttClicks; }
    return { clicks, ttClicks: tt };
  });
}

// ---------------------------------------------------------------- report (pure)

/**
 * @param stats   getAffiliateStats({days:7, completeDays:true, includeSurfaces:true})
 * @param history gatherHistory() output (weeks before stats.window.startDate)
 * @param clicks  {current:{clicks,ttClicks}, history:[{clicks,ttClicks}] aligned with history}, or null
 * @param ledger  revenue-ledger.json rows, or null
 */
function buildAffiliateReport({ stats, history, clicks = null, ledger = null }) {
  if (!stats || !stats.window || !stats.totals) throw new Error('affiliate stats missing');
  const impactErr = (stats.errors || []).find((e) => e.provider === 'impact');
  if (impactErr || !stats.impact || stats.impact.skipped) throw new Error(`Impact did not load (${impactErr ? impactErr.message : 'skipped'}); not sending a report with no sales in it`);
  const weekStart = stats.window.startDate;
  const mix = stats.impact.todaytixMix || null;
  const cur = {
    commission: stats.totals.commission || 0,
    orders: stats.totals.conversions || 0,
    sales: stats.totals.revenue || 0,
    newCustomers: mix ? mix.newCount : 0,
  };
  const recent = history.slice(-HISTORY_WEEKS);
  const j = (k) => judge(cur[k], recent.map((h) => h[k]));
  const verdicts = { commission: j('commission'), orders: j('orders'), newCustomers: j('newCustomers') };

  // Clicks: real visitors, the same lens for this week and the weeks before.
  let clickInfo = null;
  if (clicks && clicks.current && clicks.history && clicks.history.length) {
    const ch = clicks.history.slice(-HISTORY_WEEKS);
    const hs = history.slice(-ch.length);
    const perClick = (c, h) => (c.clicks ? h.commission / c.clicks : null);
    const rate = (c, h) => (c.ttClicks ? (h.ttOrders != null ? h.ttOrders : h.orders) / c.ttClicks : null);
    clickInfo = {
      clicks: clicks.current.clicks,
      verdict: judge(clicks.current.clicks, ch.map((c) => c.clicks)),
      perClick: perClick(clicks.current, cur),
      perClickUsual: (() => { const xs = ch.map((c, i) => perClick(c, hs[i])).filter((x) => x != null); return xs.length >= 4 ? xs.reduce((a, b) => a + b, 0) / xs.length : null; })(),
      orderRate: rate(clicks.current, cur),
      orderRateUsual: (() => { const xs = ch.map((c, i) => rate(c, hs[i])).filter((x) => x != null); return xs.length >= 4 ? xs.reduce((a, b) => a + b, 0) / xs.length : null; })(),
    };
  }

  // What drove the week.
  const drivers = [];
  if (mix && (mix.newCount || mix.existingCount)) {
    drivers.push({ kind: 'mix', newCount: mix.newCount, newPayout: mix.newPayout, existingCount: mix.existingCount, existingPayout: mix.existingPayout });
  }
  const big = ((stats.context || {}).repeatBuyers || []).filter((b) => b.conversions >= 3).sort((a, b) => b.payout - a.payout);
  if (big.length) drivers.push({ kind: 'repeat', buyers: big.length, orders: big.reduce((a, b) => a + b.conversions, 0), payout: big.reduce((a, b) => a + b.payout, 0), top: big[0] });
  const app = (stats.impact.bySource || {}).app;
  if (app && app.count) drivers.push({ kind: 'app', count: app.count, payout: app.payout });

  // Sales by page (only pages with sales).
  const sb = stats.surfaceBreakdown;
  const pages = sb && !sb.unavailable && Array.isArray(sb.rows) ? sb.rows.filter((r) => r.conversions > 0).sort((a, b) => b.commission - a.commission) : null;

  // Clicks that go to sellers who pay nothing.
  // PostHog labels vary ("Official Site", "show website", "AladdinTheMusical.com"): group the show sites.
  const unpaidMap = new Map();
  for (const p of (stats.perPlatform || []).filter((x) => x.affiliate === false && x.clicks > 0)) {
    const name = /official|website|\.com$/i.test(p.platform) ? 'show websites' : /^unknown$/i.test(p.platform) ? 'unknown' : p.platform;
    unpaidMap.set(name, (unpaidMap.get(name) || 0) + p.clicks);
  }
  const unpaid = [...unpaidMap].map(([platform, clicks]) => ({ platform, clicks }));
  const unpaidClicks = unpaid.reduce((a, p) => a + p.clicks, 0);
  const allClicks = (stats.perPlatform || []).reduce((a, p) => a + (p.clicks || 0), 0);

  // Commission by month, from the finance dashboard's ledger.
  let months = null;
  if (Array.isArray(ledger)) {
    const byMonth = new Map();
    for (const r of ledger) {
      if (r.sourceKey !== 'affiliate' || !/^\d{4}-\d{2}$/.test(r.month || '')) continue;
      const m = byMonth.get(r.month) || { month: r.month, paid: 0, pending: 0 };
      if (r.status === 'pending') m.pending += Number(r.amountUsd) || 0; else m.paid += Number(r.amountUsd) || 0;
      byMonth.set(r.month, m);
    }
    months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-6);
  }

  const partners = ['partnerize'].filter((p) => (stats.errors || []).some((e) => e.provider === p) || (stats[p] && stats[p].skipped && stats[p].reason !== 'missing credentials'));
  return {
    weekStart, weekEnd: stats.window.endDate, cur, verdicts, history, clickInfo, drivers, pages, months,
    unpaid: unpaid.sort((a, b) => b.clicks - a.clicks).slice(0, 4), unpaidClicks, allClicks,
    botRatio: (stats.context || {}).clickDivergenceRatio || null,
    missing: [...partners, ...((stats.errors || []).filter((e) => e.provider !== 'impact').map((e) => e.provider))].filter((v, i, a) => a.indexOf(v) === i),
    weeksOfHistory: recent.length,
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
  s += '.';
  const mix = r.drivers.find((d) => d.kind === 'mix');
  if (mix && r.cur.commission > 0 && mix.newPayout / r.cur.commission >= 0.5 && v.verdict === 'up') {
    s += ` Most of it came from ${mix.newCount} new TodayTix customer${mix.newCount === 1 ? '' : 's'}, who pay us 5% instead of 1%.`;
  } else if (v.verdict === 'down' && r.verdicts.orders.verdict !== 'down') {
    s += ` Orders held up, so the drop is mostly fewer new customers or smaller orders.`;
  }
  return s;
}

function buildAffiliateSubject(r) {
  const v = r.verdicts.commission.verdict;
  const tag = v === 'up' ? 'above usual' : v === 'down' ? 'below usual' : v === 'normal' ? 'normal week' : 'new';
  return `Ticket commission, week of ${shortDate(r.weekStart)}: ${money(r.cur.commission)}, ${tag}`;
}

function buildAffiliateHtml(r, { images = {} } = {}) {
  const parts = [];
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Ticket commission, ${escapeHtml(shortDate(r.weekStart))} to ${escapeHtml(shortDate(r.weekEnd))}</h1>`);
  parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(leadSentence(r))}</strong></p>`);

  const dollars = (v) => money(Math.round(v));
  const [cLine, cCol] = usualLine(r.verdicts.commission, dollars);
  const [oLine, oCol] = usualLine(r.verdicts.orders, n0);
  const [nLine, nCol] = usualLine(r.verdicts.newCustomers, n0);
  const ts = [
    tile('Commission', money(r.cur.commission), cLine, cCol),
    tile('Ticket orders', n0(r.cur.orders), oLine, oCol),
    tile('New TodayTix customers', n0(r.cur.newCustomers), nLine, nCol),
    tile('Tickets sold', money(r.cur.sales), r.cur.orders ? `${money(r.cur.sales / r.cur.orders)} an order` : ''),
  ];
  if (r.clickInfo) {
    const [kLine, kCol] = usualLine(r.clickInfo.verdict, n0);
    ts.push(tile('Ticket clicks', n0(r.clickInfo.clicks), kLine, kCol));
    ts.push(tile('Earned per click', r.clickInfo.perClick != null ? cents(r.clickInfo.perClick) : 'n/a', r.clickInfo.perClickUsual != null ? `usual ${cents(r.clickInfo.perClickUsual)}` : ''));
  }
  parts.push(tiles(...ts));

  if (images.trend) parts.push(`<p style="margin:12px 0 8px;"><img src="${attr(images.trend)}" alt="Commission by week" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);

  parts.push(`${H2}What drove it</h2>`);
  const items = [];
  for (const d of r.drivers) {
    if (d.kind === 'mix') items.push(`<strong>${n0(d.newCount)} new TodayTix customers</strong> earned ${money(d.newPayout)}; ${n0(d.existingCount)} orders from people who already use TodayTix earned ${money(d.existingPayout)}. New customers pay 5%, returning ones 1%, so new sign-ups move this number most.`);
    if (d.kind === 'repeat') items.push(`<strong>${d.buyers} buyer${d.buyers === 1 ? '' : 's'} placed 3 or more orders</strong> (${n0(d.orders)} orders, ${money(d.payout)} commission). The biggest placed ${d.top.conversions} orders worth ${money(d.top.sales)}. One-off big buyers make a single week jump, so read the trend, not the week.`);
    if (d.kind === 'app') items.push(`<strong>${n0(d.count)} order${d.count === 1 ? '' : 's'} came from the iPhone app</strong> (${money(d.payout)}).`);
  }
  if (r.clickInfo && r.clickInfo.orderRate != null && r.clickInfo.orderRateUsual != null) {
    items.push(`Of every 100 clicks to TodayTix, <strong>${Math.round(r.clickInfo.orderRate * 100)} became an order</strong> (usual ${Math.round(r.clickInfo.orderRateUsual * 100)}).`);
  }
  parts.push(items.length ? `<ul style="margin:0;padding-left:20px;">${items.map((i) => `<li style="margin:0 0 6px;">${i}</li>`).join('')}</ul>` : '<p style="margin:0;">No sales last week.</p>');

  if (r.pages && r.pages.length) {
    parts.push(`${H2}Where the sales started</h2>`);
    parts.push(table(['Page', 'Orders', 'Commission'], r.pages.map((p) => [PAGE_NAMES[p.label] || p.label, n0(p.conversions), money(p.commission)]), { alignRight: [1, 2] }));
  }

  if (r.months && r.months.length) {
    parts.push(`${H2}Commission by month</h2>`);
    if (images.months) parts.push(`<p style="margin:4px 0 8px;"><img src="${attr(images.months)}" alt="Commission by month, paid and not paid yet" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);
    else parts.push(table(['Month', 'Paid', 'Not paid yet'], r.months.map((m) => [monthLabel(m.month), m.paid ? money(m.paid) : '', m.pending ? money(m.pending) : '']), { alignRight: [1, 2] }));
    parts.push(`<p style="margin:0;font-size:14px;color:${GREY};">From your finance dashboard. TodayTix pays about two months after the sale, so recent months show as not paid yet.</p>`);
  }

  if (r.unpaidClicks > 0 && r.allClicks > 0) {
    parts.push(`${H2}Clicks that earn nothing</h2>`);
    parts.push(`<p style="margin:0;">${n0(r.unpaidClicks)} of ${n0(r.allClicks)} ticket clicks (${Math.round(r.unpaidClicks / r.allClicks * 100)}%) went to sellers with no affiliate deal: ${escapeHtml(r.unpaid.map((p) => `${p.platform} ${n0(p.clicks)}`).join(', '))}.</p>`);
  }

  const notes = [`Commission is what Impact recorded for each sale (TodayTix; SeatPlan through Partnerize). Usual ranges come from the ${r.weeksOfHistory} weeks before, and a number only counts as unusual when it is well outside them.`];
  if (r.clickInfo) notes.push('Ticket clicks count real visitors only (your own visits and known bot countries are left out).');
  if (r.botRatio && r.botRatio > 1.5) notes.push(`Impact counted ${r.botRatio.toFixed(1)} times as many clicks as visitors made on the site, most likely bots, so earnings per click use the site's own count.`);
  if (r.missing.length) notes.push(`Did not load this week: ${r.missing.join(', ')}.`);
  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">${escapeHtml(notes.join(' '))}</p>`);
  return wrap(parts);
}

function trendChart(r) {
  const weeks = [...r.history.slice(-(CHART_WEEKS - 1)), { weekStart: r.weekStart, commission: r.cur.commission }];
  const v = r.verdicts.commission;
  const datasets = [{ type: 'bar', label: 'Commission', data: weeks.map((w) => Math.round(w.commission)), backgroundColor: weeks.map((_, i) => (i === weeks.length - 1 ? BAR : '#c7d2fe')) }];
  if (v.verdict !== 'too-few' && v.high != null) {
    // The range comes from the last 8 weeks, so draw it over those weeks and this one only.
    const band = (x) => weeks.map((_, i) => (i >= weeks.length - 1 - r.weeksOfHistory ? Math.round(x) : null));
    datasets.push({ type: 'line', label: 'Usual range', data: band(v.high), borderColor: GREY, borderDash: [6, 4], borderWidth: 2, pointRadius: 0, fill: false });
    datasets.push({ type: 'line', label: 'hidden', data: band(v.low), borderColor: GREY, borderDash: [6, 4], borderWidth: 2, pointRadius: 0, fill: false });
  }
  return {
    type: 'bar',
    data: { labels: weeks.map((w) => shortDate(w.weekStart)), datasets },
    options: {
      title: { display: true, text: 'Commission by week', fontSize: 18 },
      legend: { position: 'bottom', labels: { boxWidth: 14, fontSize: 15, filter: "__FILTER__" } },
      scales: {
        xAxes: [{ ticks: { fontSize: 13, maxTicksLimit: 7, maxRotation: 0 }, gridLines: { display: false } }],
        yAxes: [{ ticks: { min: 0, beginAtZero: true, fontSize: 14, maxTicksLimit: 5, callback: '__DOLLAR__' } }],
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
        { label: 'Paid', data: ms.map((m) => Math.round(m.paid)), backgroundColor: BAR },
        { label: 'Not paid yet', data: ms.map((m) => Math.round(m.pending)), backgroundColor: '#c7d2fe' },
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
async function sendAffiliateEmail(r, { to, subjectPrefix = '', dryRun = false, fetchImpl, idempotent = true, findEarlier } = {}) {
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
  const { id } = await sendOwnerEmail({ fromName: FROM_NAME, subject, html, attachments, to: owner, keyPrefix: 'affiliate-weekly', weekKey: r.weekStart, payloadHash: idempotent ? '' : String(Date.now()) });
  return { sent: true, id, subject, to: owner, html, pngs };
}

module.exports = {
  gatherHistory, bucketWeeks, weeklyClicks, buildAffiliateReport, buildAffiliateHtml, buildAffiliateSubject,
  trendChart, monthsChart, chartSource, sendAffiliateEmail, leadSentence, addDays, TRACKING_SINCE, HISTORY_WEEKS,
};
