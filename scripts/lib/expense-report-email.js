'use strict';
/**
 * expense-report-email.js (BRO-9749): render and send the owner's cost emails.
 *
 *   weekly  — "Costs, week of Dec 14": normal or not, anything off, what renews this week.
 *   monthly — "Money in and out, November": profit and loss, what moved, subscriptions.
 *
 * Same look as the other Monday owner emails (social-channels-email.js): light theme,
 * tiles two-three across on a phone, colour only for a result outside its normal range.
 * Owner-only transactional send (never a broadcast, CLAUDE.md rule 17).
 */
const { escapeHtml, FONT } = require('./email-templates');
const { sendOwnerEmail, findEarlierSend } = require('./owner-email-send');
const { renderChartPng } = require('./quickchart');
const { money, shortDate, monthName, ordinal, shiftMonth: shiftMonthLocal } = require('./expense-report');

const FROM_NAME = 'BWSC Costs';
const GREEN = '#047857';
const RED = '#b91c1c';
const GREY = '#6b7280';
const INK = '#111827';
const GROUP_COLORS = {
  'AI models': '#4f46e5',
  'Hosting and apps': '#0d9488',
  'Review gathering (scraping)': '#f59e0b',
  'News and data subscriptions': '#db2777',
  Email: '#2563eb',
  Analytics: '#9ca3af',
  'Other tools': '#6b7280',
};

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const attr = (v) => escapeHtml(v).replace(/"/g, '&quot;');
const pctChange = (now, was) => (was ? Math.round((now - was) / was * 100) : null);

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
  const tr = rows.map((r) => `<tr>${r.map((c, i) => {
    const cell = typeof c === 'object' && c ? c : { text: c };
    return `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;text-align:${alignRight.includes(i) ? 'right' : 'left'};${alignRight.includes(i) ? 'white-space:nowrap;' : ''}color:${cell.color || INK};${cell.bold ? 'font-weight:600;' : ''}">${escapeHtml(cell.text)}${cell.sub ? `<div style="font-size:13px;color:${GREY};font-weight:400;">${escapeHtml(cell.sub)}</div>` : ''}</td>`;
  }).join('')}</tr>`).join('');
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:4px 0;"><tr>${th}</tr>${tr}</table>`;
}

const wrap = (parts) => require('./email-type-floor').enforceTypeFloor(`<div style="font-family:${FONT};font-size:15px;line-height:1.5;color:${INK};max-width:640px;">${parts.join('')}</div>`);

// ---------------------------------------------------------------- weekly

const isIssue = (f) => !f.good && !f.note;
function weeklyVerdict(r) {
  const issues = r.flags.filter(isIssue).length;
  if (!issues && r.weekJudge.verdict !== 'up') return 'Spending is normal and nothing looks off.';
  if (!issues) return 'Spending ran above its normal range this week.';
  return issues === 1 ? '1 thing is worth a look.' : `${issues} things are worth a look.`;
}

function scrapingChart(sc) {
  const labels = sc.weeks.map((w) => shortDate(w.week));
  return {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Bright Data', data: sc.weeks.map((w) => Math.round(w.brightdata * 100) / 100), backgroundColor: '#f59e0b' },
        { label: 'Browserbase', data: sc.weeks.map((w) => Math.round(w.browserbase * 100) / 100), backgroundColor: '#0d9488' },
        { label: 'Review scoring', data: sc.weeks.map((w) => Math.round(w.scoring * 100) / 100), backgroundColor: '#4f46e5' },
      ],
    },
    options: {
      title: { display: true, text: 'Usage-billed scraping, $ per week', fontSize: 18 },
      legend: { position: 'bottom', labels: { boxWidth: 14, fontSize: 15 } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 13, maxRotation: 0, autoSkip: true, maxTicksLimit: 5 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { min: 0, beginAtZero: true, fontSize: 14, maxTicksLimit: 5 } }],
      },
    },
  };
}

function scrapingHtml(r, images) {
  const sc = r.scraping;
  if (!sc || !sc.metrics.length) return '';
  const parts = [`${H2}Scraping</h2>`];
  // Only services with a full week of readings go into the total and its "usual", so both cover the same services.
  const costMetrics = sc.metrics.filter((m) => ['brightdata', 'browserbase', 'scoring'].includes(m.key) && m.value != null);
  const total = costMetrics.reduce((a, m) => a + m.value, 0);
  const costMeans = costMetrics.map((m) => m.judge.mean).filter((x) => Number.isFinite(x));
  const avg = costMeans.length ? costMeans.reduce((a, b) => a + b, 0) : null;
  const ups = sc.metrics.filter((m) => m.judge.verdict === 'up');
  const missing = sc.metrics.filter((m) => m.judge.verdict === 'no-data');
  const allMissing = missing.length === sc.metrics.length;
  let verdict = ups.length ? `${ups.map((m) => m.label).join(', ')} ran above normal.` : allMissing ? '' : missing.length ? 'The rest are inside their normal range.' : 'Usage-billed costs are inside their normal range.';
  if (missing.length) verdict = `No full week of readings for ${missing.map((m) => m.label).join(', ')}, so those are left out. ${verdict}`;
  parts.push(`<p style="margin:0 0 8px;font-size:15px;">Usage-billed scraping this week: <strong>${money(total)}</strong>${avg != null ? ` (usual ${money(avg)})` : ''}, on top of the totals above. ${escapeHtml(verdict)}</p>`);
  if (images.scraping) parts.push(`<p style="margin:4px 0 8px;"><img src="${attr(images.scraping)}" alt="Usage-billed scraping by week" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);
  parts.push(table(['This week', 'Amount', 'Usual'], sc.metrics.map((m) => {
    const j = m.judge;
    const color = j.verdict === 'up' ? RED : j.verdict === 'down' ? GREEN : INK;
    return [m.label, { text: m.fmt(m.value), color, bold: j.verdict === 'up' }, j.mean == null ? 'n/a' : m.fmt(j.mean)];
  }), { alignRight: [1, 2] }));
  if (sc.plans.length) {
    parts.push(`<p style="margin:12px 0 4px;font-size:15px;"><strong>Plan allowances</strong></p>`);
    parts.push(table(['Plan', 'Used so far', 'By renewal'], sc.plans.map((pl) => [
      { text: pl.name, sub: !pl.renewalDate ? (pl.cancelled ? 'cancelled' : '') : pl.cancelled ? `cancelled, ends ${shortDate(pl.renewalDate)}` : `renews ${shortDate(pl.renewalDate)}` },
      `${pl.usedPct}% ${pl.readingLabel}`,
      pl.cancelled ? { text: pl.weekCredits ? `${pl.weekCredits.toLocaleString('en-US')} used this week` : 'not used', color: pl.weekCredits ? RED : GREY }
        : { text: pl.projPct == null ? 'n/a' : `about ${pl.projPct}%`, color: pl.projPct > 100 ? RED : INK, bold: pl.projPct > 100 },
    ]), { alignRight: [1, 2] }));
  }
  parts.push(`<p style="margin:8px 0 0;font-size:15px;">Plan fees for scraping services so far this month: <strong>${money(sc.feesMtd)}</strong> (usual month ${money(sc.feesAvg)}).</p>`);
  parts.push(`<p style="margin:6px 0 0;font-size:14px;color:${GREY};">Usage figures are the providers' own daily billing readings, newest ${sc.newestDay ? escapeHtml(shortDate(sc.newestDay)) : 'none'}. Usual is the average of the 8 weeks before; red means outside the normal range.</p>`);
  return parts.join('');
}

function buildWeeklyHtml(r, { images = {} } = {}) {
  const parts = [];
  const j = r.weekJudge;
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Costs, week of ${escapeHtml(shortDate(r.weekStart))}</h1>`);
  parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(weeklyVerdict(r))}</strong></p>`);

  const weekSub = j.verdict === 'too-few' ? 'Not enough weeks to judge'
    : j.verdict === 'up' ? `Above normal (usual ${money(j.mean)})`
      : j.verdict === 'down' ? `Below normal (usual ${money(j.mean)})` : `Normal week (usual ${money(j.mean)})`;
  const weekColor = j.verdict === 'up' ? RED : j.verdict === 'down' ? GREEN : GREY;
  const mtdChange = pctChange(r.mtd, r.avgMtd);
  const monthLabel = new Date(`${r.month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const mtdSub = r.avgMtd ? `usual by the ${ordinal(r.monthDay)}: ${money(r.avgMtd)}` : 'First month on record';
  parts.push(tiles(
    tile('This week', money(r.weekTotal), weekSub, weekColor),
    tile(`${monthLabel} so far`, money(r.mtd), mtdSub, mtdChange != null && mtdChange > 30 ? RED : GREY),
  ));

  if (r.overage && (r.overage.week || r.overage.mtd)) parts.push(`<p style="margin:4px 0 0;font-size:15px;">Anthropic overage, left out of the figures above: <strong>${money(r.overage.week)}</strong> this week, ${money(r.overage.mtd)} in ${escapeHtml(monthLabel)} through the ${ordinal(r.monthDay)}.</p>`);

  const issues = r.flags.filter(isIssue);
  const notes = r.flags.filter((f) => f.note);
  const good = r.flags.filter((f) => f.good);
  parts.push(`${H2}Worth a look</h2>`);
  if (issues.length) parts.push(`<ul style="margin:0;padding-left:20px;font-size:15px;">${issues.map((f) => `<li style="margin:6px 0;">${escapeHtml(f.text)}</li>`).join('')}</ul>`);
  else parts.push('<p style="margin:0;font-size:15px;">Nothing this week: no unusual charges, no new vendors, no missed bills.</p>');
  if (notes.length) {
    parts.push(`${H2}To add to cost tracking</h2>`);
    parts.push(`<ul style="margin:0;padding-left:20px;font-size:15px;">${notes.map((f) => `<li style="margin:6px 0;">${escapeHtml(f.text)}</li>`).join('')}</ul>`);
  }
  if (good.length) parts.push(`<p style="margin:8px 0 0;font-size:15px;color:${GREEN};">${good.map((f) => escapeHtml(f.text)).join(' ')}</p>`);

  parts.push(scrapingHtml(r, images));

  if (r.upcoming.length) {
    parts.push(`${H2}Coming up this week</h2>`);
    parts.push(table(['Date', 'What', 'Usual amount'], r.upcoming.map((u) => [shortDate(u.date), u.vendor, money(u.amount)]), { alignRight: [2] }));
  }

  if (r.topVendors.length) {
    parts.push(`${H2}Charged this week</h2>`);
    parts.push(table(['Vendor', 'Charges', 'Amount'], r.topVendors.slice(0, 8).map((v) => [v.vendor, String(v.count), money(v.amount)]), { alignRight: [1, 2] }));
  }

  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">From the receipts in your finance dashboard (business share only), newest ${r.newestReceipt ? escapeHtml(shortDate(r.newestReceipt)) : 'none'}. Every figure leaves out Anthropic overage, which is shown on its own line. Usual week is the average of the last 8 weeks; usual month so far is the same days averaged over the last 3 months. The full picture comes in the monthly report.</p>`);
  return wrap(parts);
}

function buildWeeklySubject(r) {
  const issues = r.flags.filter(isIssue).length;
  return `Costs, week of ${shortDate(r.weekStart)}: ${money(r.weekTotal)}, ${issues ? `${issues} to look at` : 'nothing off'}`;
}

// ---------------------------------------------------------------- monthly

function trendChart(r) {
  const trend = r.trend.slice(-6);
  const labels = trend.map((t) => new Date(`${t.month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }));
  // Top 3 groups by spend, the rest as "Everything else", so the legend stays readable on a phone.
  const totals = r.groups.map((g) => [g, trend.reduce((a, t) => a + (t.byGroup[g] || 0), 0)]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const top = totals.slice(0, 3).map(([g]) => g);
  const rest = totals.slice(3).map(([g]) => g);
  const series = [...top.map((g) => ({ label: g.replace(/ \(.*\)/, ''), data: trend.map((t) => Math.round(t.byGroup[g] || 0)), color: GROUP_COLORS[g] || GREY }))];
  if (rest.length) series.push({ label: 'Everything else', data: trend.map((t) => Math.round(rest.reduce((a, g) => a + (t.byGroup[g] || 0), 0))), color: '#9ca3af' });
  return {
    type: 'bar',
    data: {
      labels,
      datasets: series.map((x) => ({ label: x.label, data: x.data, backgroundColor: x.color })),
    },
    options: {
      title: { display: true, text: 'Costs by month', fontSize: 18 },
      legend: { position: 'bottom', labels: { boxWidth: 14, fontSize: 15 } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 15 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { min: 0, beginAtZero: true, fontSize: 14, maxTicksLimit: 5 } }],
      },
    },
  };
}

/** Waterfall: last month's total, each group's change, this month's total. */
function bridgeChart(r) {
  const steps = [{ label: 'Last month', base: 0, value: r.prevCost, color: '#9ca3af' }];
  let running = r.prevCost;
  for (const b of r.bridge.slice(0, 5)) {
    const next = running + b.change;
    steps.push({ label: b.group.replace(/ \(.*\)/, ''), base: Math.min(running, next), value: Math.abs(b.change), color: b.change < 0 ? GREEN : RED });
    running = next;
  }
  steps.push({ label: 'This month', base: 0, value: r.cost, color: '#4b5563' });
  // Start the axis below the lower total so the changes are visible, not slivers on a tall bar.
  const lowest = Math.min(r.prevCost, r.cost, ...steps.slice(1, -1).map((s) => s.base));
  const axisMin = Math.max(0, Math.floor(lowest * 0.8 / 1000) * 1000);
  return {
    type: 'bar',
    data: {
      labels: steps.map((s) => s.label),
      datasets: [
        { label: 'base', data: steps.map((s) => s.base), backgroundColor: 'rgba(0,0,0,0)' },
        { label: 'change', data: steps.map((s) => Math.round(s.value)), backgroundColor: steps.map((s) => s.color) },
      ],
    },
    options: {
      title: { display: true, text: 'What moved total cost from last month', fontSize: 16 },
      legend: { display: false },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 12 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { min: axisMin, fontSize: 13 } }],
      },
    },
  };
}

function buildMonthlyHtml(r, { images = {} } = {}) {
  const parts = [];
  const name = monthName(r.month);
  const ch = pctChange(r.cost, r.prevCost);
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Money in and out, ${escapeHtml(name)}</h1>`);
  const lead = `${ch != null ? `Costs ${ch < 0 ? 'fell' : 'rose'} ${Math.abs(ch)}% from ${monthName(r.trend[r.trend.length - 2].month).split(' ')[0]}` : 'First month on record'}; ${r.coverage != null ? `revenue covered ${r.coverage}% of them` : 'no costs to cover'}${r.revenuePending ? ' (some revenue still pending)' : ''}.`;
  parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(lead)}</strong></p>`);

  // Two tiles a row on a phone, so an even count: Subscriptions fills the slot when visits are missing.
  parts.push(tiles(
    tile('Costs', money(r.cost), `3-month avg ${money(r.avg3Cost)}`),
    tile('Revenue', money(r.revenue), r.prevRevenue ? `month before ${money(r.prevRevenue)}` : ''),
    tile('Net', money(r.net), r.net < 0 ? 'Loss' : 'Profit', r.net < 0 ? RED : GREEN),
    tile('Subscriptions', money(r.subsMonthly), 'a month'),
    ...(r.visits ? [
      tile('Cost per 1,000 visits', money(r.costPer1k), `${r.visits.toLocaleString('en-US')} visits`),
      tile('Revenue per 1,000 visits', money(r.revenuePer1k), 'Affiliate commissions'),
    ] : []),
  ));

  if (images.trend) parts.push(`<p style="margin:12px 0 8px;"><img src="${attr(images.trend)}" alt="Costs by month, last 6 months" width="360" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);

  parts.push(`${H2}What moved</h2>`);
  if (r.movers.length) {
    parts.push(table(['Vendor', 'Last month to this', 'Change'], r.movers.map((m) => [
      { text: m.vendor, sub: m.chargesNow !== m.chargesWas ? `charges: ${m.chargesWas} to ${m.chargesNow}` : '' },
      `${money(m.was)} to ${money(m.now)}`,
      { text: `${m.change > 0 ? '+' : ''}${money(m.change)}`, color: m.change > 0 ? RED : GREEN, bold: true },
    ]), { alignRight: [1, 2] }));
  }

  if (r.claude.receipts > 0) {
    parts.push(`${H2}Anthropic overage (not in the costs above)</h2>`);
    const share = r.claude.sessions && r.claude.receipts ? Math.round(r.claude.sessions / r.claude.receipts * 100) : null;
    const ov = r.overage;
    parts.push(`<p style="margin:0 0 6px;font-size:15px;"><strong>${money(ov.month)}</strong> this month (${monthName(shiftMonthLocal(r.month, -1)).split(' ')[0]} ${money(ov.prev)}, 3-month average ${money(ov.avg3)}). Claude building and fixing the site used an estimated <strong>${money(r.claude.sessions)}</strong>${share != null ? ` (about ${share}% of it)` : ''}. The rest went to the automatic jobs that read and score reviews, or is not used yet.</p>`);
  }

  if (r.revenueBySource.length) {
    parts.push(`${H2}Revenue</h2>`);
    parts.push(table(['Source', 'Amount', 'Status'], r.revenueBySource.map((s) => [s.source, money(s.amount), s.status === 'pending' ? 'Pending' : 'Paid']), { alignRight: [1] }));
  }

  parts.push(`${H2}Subscriptions</h2>`);
  parts.push(table(['Service', 'Price', 'Next bill'], r.subs.map((s) => [
    s.vendor, money(s.amount), s.stillActive ? shortDate(s.nextDate) : { text: s.refundedOn ? `Cancelled, refunded ${shortDate(s.refundedOn)}` : `None since ${shortDate(s.lastDate)}`, color: GREY },
  ]), { alignRight: [1, 2] }));

  parts.push(`${H2}Next month</h2>`);
  parts.push(`<p style="margin:0;font-size:15px;">Likely <strong>${money(r.forecast.low)} to ${money(r.forecast.high)}</strong>: subscriptions plus usage bills at the low and high of the last three months.</p>`);

  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">From the receipts in your finance dashboard (business share only). Receipts are dated when a card was charged; Anthropic overage is left out of costs, net and the chart, and shown on its own. Yearly fees with no email receipt (Apple Developer, domains) are not counted. Claude usage figures are estimates.</p>`);
  return wrap(parts);
}

function buildMonthlySubject(r) {
  return `Money in and out, ${monthName(r.month)}: costs ${money(r.cost)}, revenue ${money(r.revenue)}`;
}

/** Render, then send to the owner (or `to`). dryRun returns the html and chart PNGs. */
async function sendExpenseEmail(report, { to, subjectPrefix = '', dryRun = false, fetchImpl, idempotent = true, findEarlier } = {}) {
  const attachments = []; const images = {}; const pngs = {};
  let html; let subject;
  if (report.kind === 'monthly') {
    for (const [k, cfg, h] of [['trend', trendChart(report), 300]]) {
      const png = await renderChartPng(cfg, { width: 360, height: h, ...(fetchImpl ? { fetchImpl } : {}) });
      if (png) { pngs[k] = png; images[k] = `cid:cost-${k}`; attachments.push({ filename: `cost-${k}.png`, content: png.toString('base64'), content_id: `cost-${k}` }); }
    }
    html = buildMonthlyHtml(report, { images });
    subject = `${subjectPrefix}${buildMonthlySubject(report)}`;
  } else {
    if (report.scraping && report.scraping.metrics.length) {
      const png = await renderChartPng(scrapingChart(report.scraping), { width: 360, height: 260, ...(fetchImpl ? { fetchImpl } : {}) });
      if (png) { pngs.scraping = png; images.scraping = 'cid:cost-scraping'; attachments.push({ filename: 'cost-scraping.png', content: png.toString('base64'), content_id: 'cost-scraping' }); }
    }
    html = buildWeeklyHtml(report, { images });
    subject = `${subjectPrefix}${buildWeeklySubject(report)}`;
  }
  const owner = to || process.env.OWNER_EMAIL;
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html, pngs };
  if (!process.env.RESEND_API_KEY || !owner) return { sent: false, reason: 'RESEND_API_KEY or OWNER_EMAIL not set', subject, html, pngs };
  const periodKey = report.kind === 'monthly' ? report.month : report.weekStart;
  if (idempotent) {
    // Resend keeps an Idempotency-Key 24h only, and a rerun with new receipts would 409 after the email went out.
    // Resend's own sent list is the per-period record: one email per week or month.
    const needle = report.kind === 'monthly' ? `Money in and out, ${monthName(report.month)}:` : `Costs, week of ${shortDate(report.weekStart)}:`;
    const since = Date.parse(`${report.kind === 'monthly' ? `${report.month}-01` : report.weekStart}T00:00:00Z`);
    const earlier = await (findEarlier || findEarlierSend)({ subjectNeedle: needle, to: owner, sinceMs: since, startsWith: true }); // a "[Preview] " copy never counts
    if (earlier) return { sent: false, alreadySent: true, reason: `already sent (${earlier.id})`, subject, html, pngs };
  }
  const { id } = await sendOwnerEmail({ fromName: FROM_NAME, subject, html, attachments, to: owner, keyPrefix: `expense-${report.kind}`, weekKey: periodKey, payloadHash: idempotent ? '' : String(Date.now()) });
  return { sent: true, id, subject, to: owner, html, pngs };
}

module.exports = { scrapingChart, buildWeeklyHtml, buildWeeklySubject, buildMonthlyHtml, buildMonthlySubject, trendChart, bridgeChart, sendExpenseEmail };
