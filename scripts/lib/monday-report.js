'use strict';
/**
 * monday-report.js (BRO-9736): the Monday owner email. The website first (visitors, visits,
 * sources, money, top pages, audience: what a buyer of the site would check), then the people
 * (returning vs new, never mixed; accounts; the iPhone app).
 *
 * Pure: takes scripts/lib/monday-report-gather.js and weekly-brief-gather.js numbers, returns
 * { subject, title, moved, worth, charts, html(images) }. traffic-report-email.js renders the
 * charts and sends. Rules the owner set:
 *   - "What moved" lists only changes outside normal weekly swings (insight-gate.js), and says
 *     so when there are none. The visitor level is always stated, as a level, not a finding.
 *   - "Lost" always sits beside the share who stayed; growth accounting is on returning visitors only.
 *   - Small counts get their numbers, not a percentage.
 */
const { escapeHtml, FONT } = require('./email-templates');
const { judgeSeries, searchShare } = require('./weekly-brief');
const { addDays } = require('./weekly-extras');

const C = { blue: '#257de0', orange: '#f47230', green: '#00b894', grey: '#b6bcc6', amber: '#f2a600', ink: '#111827', muted: '#6b7280', line: '#e5e7eb' };
const sum = (a) => a.reduce((t, x) => t + x, 0);
const n0 = (x) => Math.round(x).toLocaleString('en-US');
const usd = (x) => `$${n0(x)}`;
const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const mon = (ym) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
const range = (a, b) => `${day(a)}–${a.slice(0, 7) === b.slice(0, 7) ? Number(b.slice(8)) : day(b)}`;
const pct = (x) => `${Math.round(x * 100)}%`;
const share = (x) => (x > 0 && x < 0.005 ? '<1%' : pct(x));
const MIN = 100; // below this in either period, show the old count instead of a percentage
function change(now, before) {
  if (!before || !Number.isFinite(now)) return '–';
  const p = Math.round((now / before - 1) * 100);
  return p === 0 ? '0%' : `${p > 0 ? '+' : '−'}${Math.abs(p)}%`;
}
const countChange = (now, before) => (Math.min(now, before) < MIN ? `was ${n0(before)}` : change(now, before));

const SOURCES = [['Google', 'Google'], ['Direct', 'Direct'], ['Other search', 'Bing, DuckDuckGo, Yahoo'], ['Social', 'Social'], ['Email', 'Our emails'], ['AI', 'ChatGPT and other AI'], ['Other sites', 'Other websites']];
const COUNTRY = { US: 'US', GB: 'UK', CA: 'Canada', IN: 'India', AU: 'Australia', DE: 'Germany', FR: 'France', IE: 'Ireland' };

// ── chart configs (QuickChart, Chart.js v2) ─────────────────────────────────
const axis = (stacked, ticks = {}) => ({ stacked, gridLines: { color: '#eef0f3', zeroLineColor: '#9ca3af' }, ticks: { fontSize: 11, fontColor: C.muted, ...ticks } });
const flat = (a) => ({ ...a, gridLines: { display: false } });
const legend = { position: 'top', align: 'start', labels: { boxWidth: 10, fontSize: 11, fontColor: '#374151' } };
const barChart = (labels, data, color, light, partial) => ({
  type: 'bar',
  data: { labels, datasets: [{ data, backgroundColor: data.map((_, i) => (partial && i === data.length - 1 ? light : color)) }] },
  options: { legend: { display: false }, layout: { padding: { top: 18 } }, plugins: { datalabels: { display: true, anchor: 'end', align: 'end', color: '#374151', font: { size: 11 } } }, scales: { xAxes: [flat(axis(false, { maxRotation: 0, autoSkip: false }))], yAxes: [{ display: false, ticks: { min: 0 } }] } },
});
const set = (label, data, backgroundColor) => ({ label, data, backgroundColor });
const line = (label, data, borderColor) => ({ label, data, borderColor, backgroundColor: borderColor, fill: false, lineTension: 0, pointRadius: 2, borderWidth: 2.5 });

// ── html pieces (inline styles, tables: Gmail on a phone) ───────────────────
const sub = (t, x = '') => `<div style="color:${C.muted};font-size:14px;margin:2px 0 6px;${x}">${t}</div>`;
const say = (t) => `<div style="background:#f3f6fb;border-radius:8px;padding:9px 12px;font-size:14px;margin-top:8px;">${t}</div>`;
const part = (t) => `<h2 style="font-size:22px;margin:30px 0 8px;padding-top:14px;border-top:3px solid ${C.ink};">${t}</h2>`;
const sec = (t, s) => `<h3 style="font-size:17px;margin:20px 0 0;padding-top:14px;border-top:1px solid ${C.line};">${t}</h3>${s ? sub(s) : ''}`;
function table(head, rows, { totalLast = false } = {}) {
  const align = (i) => (i ? 'right' : 'left');
  const th = head ? `<tr>${head.map((h, i) => `<th style="text-align:${align(i)};vertical-align:bottom;font-weight:500;color:${C.muted};font-size:14px;line-height:1.2;padding:4px 3px;">${h}</th>`).join('')}</tr>` : '';
  const body = rows.map((r, j) => { const tot = totalLast && j === rows.length - 1; return `<tr>${r.map((c, i) => `<td style="text-align:${align(i)};padding:7px 3px;border-top:${tot ? `2px solid ${C.ink}` : '1px solid #eef0f3'};font-size:14px;${tot ? 'font-weight:700;' : ''}${i ? 'white-space:nowrap;' : ''}">${c}</td>`).join('')}</tr>`; }).join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-top:4px;">${th}${body}</table>`;
}
const cards = (xs) => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;border-spacing:0;margin-top:6px;"><tr>${xs.map(([v, l]) => `<td style="width:${Math.floor(94 / xs.length)}%;vertical-align:top;border:1px solid ${C.line};border-radius:8px;padding:8px 9px;font-size:14px;line-height:1.3;color:${C.muted};"><b style="display:block;font-size:21px;color:${C.ink};">${v}</b>${l}</td>`).join('<td style="width:8px;font-size:0;">&nbsp;</td>')}</tr></table>`;
const bars = (xs, color) => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${xs.map(([l, v]) => `<tr><td style="width:84px;font-size:14px;padding:4px 0;">${escapeHtml(l)}</td><td style="padding:4px 0;"><div style="width:${Math.max(1, Math.round(v * 100))}%;height:14px;background-color:${color};border-radius:0 4px 4px 0;font-size:0;">&nbsp;</div></td><td style="width:44px;text-align:right;font-size:14px;">${share(v)}</td></tr>`).join('')}</table>`;
const swatch = (c) => `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background-color:${c};margin-right:7px;"></span>`;
function heat(rate, lo, hi) {
  if (rate == null) return `<span style="color:${C.muted};">too soon</span>`;
  const a = Math.max(0, Math.min(1, (rate - lo) / (hi - lo)));
  const mix = (c) => Math.round(255 - (255 - c) * (0.08 + 0.42 * a));
  return `<span style="display:block;background-color:rgb(${mix(37)},${mix(125)},${mix(224)});padding:6px 5px;">${rate.toFixed(1)}%</span>`;
}

const UNUSUAL = (j) => j && (j.verdict === 'up' || j.verdict === 'down');

/** Lines for "What moved": only series outside their normal weekly range. */
function whatMoved({ site, tickets, search, accountsNew }) {
  const out = []; const names = [];
  const add = (name, series, fmt = n0) => {
    const j = judgeSeries(series);
    if (!UNUSUAL(j)) return;
    names.push(`${name.replace(/^(?!Google)./, (c) => c.toLowerCase())} ${j.verdict}`);
    const hist = j.history; const best = hist.length >= 8 && (j.verdict === 'up' ? j.current > Math.max(...hist) : j.current < Math.min(...hist));
    out.push(`<b>${name} ${j.verdict}:</b> ${fmt(j.current)} last week against a usual ${fmt(j.mean)}${best ? `, the ${j.verdict === 'up' ? 'highest' : 'lowest'} in ${hist.length + 1} weeks` : ''}.`);
  };
  add('Visitors', site.weeks.map((w) => w.visitors));
  if (tickets && !tickets.error) add('Ticket sales', tickets.weeks);
  for (const [k, l] of SOURCES.slice(0, 5)) if (site.sources[k]) add(`Visits from ${k === 'Direct' ? 'direct' : k === 'Email' ? 'our emails' : k === 'Other search' ? 'Bing and others' : l}`, site.sources[k].slice(-9));
  if (search && !search.error && search.weeks) add('Google search clicks', search.weeks);
  if (accountsNew) add('New accounts', accountsNew);
  return { lines: out, names };
}

/**
 * @param x.week {start,end}; x.site gatherSite(); x.tickets, x.search, x.app from weekly-brief-gather
 * @param x.accountTotal number|null; x.pageName path => human name
 */
function buildMondayReport(x) {
  const { week, site, tickets, search, app } = x;
  if (!site || site.error) throw new Error(site ? site.error : 'no website data');
  const now = site.roll[site.roll.length - 1]; const prev = site.roll[site.roll.length - 2];
  const ret = (r) => r.stayed + r.wereNew + r.back;
  const W = site.weeks; const last = W[8]; const base = W.slice(0, 8);
  const avg = (k) => sum(base.map((w) => w[k])) / 8;
  const s28 = (k, a = W) => [sum(a.slice(5).map((w) => w[k])), sum(a.slice(1, 5).map((w) => w[k]))];
  const [v28, v28b] = s28('visits'); const [p28, p28b] = s28('pages');
  const T = tickets && !tickets.error && tickets.payWeeks && tickets.weeks.length === 9 ? tickets : null;
  const weekLabel = range(week.start, week.end);

  // Short box.
  const moved = whatMoved({ site, tickets, search, accountsNew: site.accountWeeks.slice(-9).map((w) => w.fresh) });
  const p = now.visitors / prev.visitors - 1;
  const level = `${n0(now.visitors)} visitors in the last 28 days, ${Math.abs(p) < 0.05 ? 'level with' : `${change(now.visitors, prev.visitors)} on`} the 28 before.`;
  const co = site.cohorts.find((c) => c.k === 1);
  const under = ((search && search.under) || []).filter((r) => r.beyondChance)[0];
  let worth = null;
  if (under) worth = `rewrite the title Google shows for ${escapeHtml(x.pageName ? x.pageName(under.page.replace(/^https?:\/\/[^/]+/, '')) : under.page)}. It got ${n0(under.clicks)} clicks where our other pages at that position would get about ${n0(under.expected)}.`;
  else if (co && co.n && co.b28 / co.n < 0.2 && now.fresh >= 1000) worth = `winning a second visit. Only ${Math.round((co.b28 / co.n) * 100)} in 100 new visitors come back within 28 days; one more in 100 is about ${n0(Math.round(now.fresh / 1000) * 10)} more returning people a month.`;

  // Charts.
  const partial = addDays(week.end, 1).slice(0, 7) === week.end.slice(0, 7); // the month is not over
  const thisMonth = week.end.slice(0, 7);
  const months = site.months.filter((m) => m.month > '2026-03' && m.month <= thisMonth).slice(-9);
  const mLabels = months.map((m, i) => mon(m.month) + (partial && i === months.length - 1 ? '*' : ''));
  const mNote = partial ? ` (*${mon(thisMonth)} 1–${Number(week.end.slice(8))} only)` : '';
  const grp = (ks) => site.sourceEnds.map((_, i) => sum(ks.map((k) => (site.sources[k] || [])[i] || 0)));
  const aw = site.accountWeeks;
  const charts = {
    visitors: { height: 150, alt: 'Visitors by month', config: barChart(mLabels, months.map((m) => Math.round(m.visitors / 100) / 10), C.blue, '#9cc3f1', partial) },
    sources: { height: 210, alt: 'Visits each week by source', config: { type: 'bar', data: { labels: site.sourceEnds.map(day), datasets: [set('Google', grp(['Google']), C.blue), set('Direct', grp(['Direct']), C.orange), set('Other search', grp(['Other search']), C.green), set('Social, email, links', grp(['Social', 'Email', 'AI', 'Other sites']), C.amber)] }, options: { legend, scales: { xAxes: [flat({ ...axis(true, { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 }), categoryPercentage: 0.95 })], yAxes: [axis(true, { maxTicksLimit: 5 })] } } } },
    returning: { height: 210, alt: 'Returning visitors: stayed, back after a gap, were new last time, and lost', config: { type: 'bar', data: { labels: site.roll.map((r) => day(r.end)), datasets: [set('Stayed', site.roll.map((r) => r.stayed), C.green), set('Back after a gap', site.roll.map((r) => r.back), C.orange), set('Were new last time', site.roll.map((r) => r.wereNew), C.blue), set('Lost', site.roll.map((r) => r.stayed - r.before), C.grey)] }, options: { legend, scales: { xAxes: [flat(axis(true, { maxRotation: 0 }))], yAxes: [axis(true, { maxTicksLimit: 6 })] } } } },
    accounts: { height: 170, alt: 'Signed-in people each week, returning and new', config: { type: 'line', data: { labels: aw.map((w) => day(w.end)), datasets: [line('Returning accounts', aw.map((w) => w.returning), C.green), line('New accounts', aw.map((w) => w.fresh), C.blue)] }, options: { legend, scales: { xAxes: [flat(axis(false, { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 }))], yAxes: [axis(false, { maxTicksLimit: 5, min: 0 })] } } } },
  };
  if (T) charts.commission = { height: 140, alt: 'Ticket commission by month', config: barChart(mLabels, months.map((m) => Math.round(T.months[m.month] || 0)), C.green, '#8fe0cc', partial) };

  // Tables.
  const kpi = [
    ['Visitors', last.visitors, avg('visitors'), now.visitors, prev.visitors, n0],
    ['Visits', last.visits, avg('visits'), v28, v28b, n0],
    ['Page views', last.pages, avg('pages'), p28, p28b, n0],
    ['Pages/visit', last.pages / last.visits, avg('pages') / avg('visits'), p28 / v28, p28b / v28b, (v) => v.toFixed(1)],
  ];
  if (T) {
    const f = (a) => [a[8], sum(a.slice(0, 8)) / 8, sum(a.slice(5)), sum(a.slice(1, 5))];
    kpi.push(['Ticket sales', ...f(T.weeks), n0], ['Commission', ...f(T.payWeeks), usd]);
  }
  const src = SOURCES.filter(([k]) => site.sources[k]).map(([k, l]) => {
    const a = sum(site.sources[k].slice(-4)); const b = sum(site.sources[k].slice(-8, -4)); const cb = site.comeback[k];
    return [l, n0(a), share(a / v28), countChange(a, b), cb && cb.n >= 200 ? pct(cb.k / cb.n) : '–'];
  });
  const cTot = sum(site.countries.map((c) => c[1])); const top3 = site.countries.filter(([c]) => c !== '?').slice(0, 3);
  const countries = [...top3.map(([c, v]) => [COUNTRY[c] || c, v / cTot]), ['Elsewhere', 1 - sum(top3.map((c) => c[1])) / cTot]];
  const dTot = sum(site.devices.map((d) => d[1]));
  const gained = (r) => (r.wereNew + r.back) / Math.max(1, r.before - r.stayed);
  const stay = (r) => (r.before ? r.stayed / r.before : 0);
  const stayDiff = Math.round((stay(now) - stay(prev)) * 100);
  const g = search && !search.error && search.weeks ? judgeSeries(search.weeks) : null;
  const gs = g && search.demand ? searchShare(search.weeks, search.demand, search.labels) : null;
  const A = site.account28;

  const html = (img) => {
    const pic = (k) => (img[k] ? `<img src="cid:${img[k]}" alt="${escapeHtml(charts[k].alt)}" width="420" style="display:block;width:100%;max-width:560px;height:auto;margin:6px 0 2px;">` : '');
    let h = `<div style="color:#4b5563;font-size:14px;">Broadway Scorecard · your Monday report</div><h1 style="font-size:20px;margin:0 0 10px;">Week of ${weekLabel}</h1>`;
    h += say(`<b>What moved</b><br>${moved.lines.length ? moved.lines.join('<br>') : `No unusual swing in visitors, sources${T ? ', ticket sales' : ''} or new accounts.`}<br>${level}${worth ? `<br><b>Most worth doing:</b> ${worth}` : ''}`);
    h += part('The website');
    h += table(['', 'Last week', '8-week average', 'Last 28 days', 'vs 28 days before'], kpi.map(([l, a, b, c, d, f]) => [l, `<b>${f(a)}</b>`, f(b), `<b>${f(c)}</b>`, change(c, d)]));
    if (!T) h += sub(`Ticket sales did not load this week${tickets && tickets.error ? ` (${escapeHtml(tickets.error)})` : ''}.`);
    h += sub(`Visitors by month, in thousands${mNote}`, 'margin-top:14px;') + pic('visitors');
    h += sec('Where visits come from', 'Visits each week') + pic('sources') + sub('Last 28 days, against the 28 days before', 'margin-top:12px;');
    h += table(['', 'Visits', 'Share', 'Change', 'Come back*'], src);
    h += sub(`*New visitors from ${day(site.comebackFrom)} to ${day(site.comebackTo)} who returned within 28 days. Email readers already knew us.`, 'margin-top:6px;');
    if (g) h += say(`<b>Clicks from Google search:</b> ${n0(g.current)} in the 7 days to ${day(search.lastFinal)}, usual about ${n0(g.mean)}.${gs && gs.verdict !== 'too-few' ? ` Set against how much people search for Broadway, that is ${gs.verdict === 'normal' ? 'about usual' : gs.verdict === 'down' ? 'below usual' : 'above usual'}.` : ''}`);
    else if (search && search.error) h += sub(`Google search clicks did not load this week (${escapeHtml(search.error)}).`);
    if (T) h += sec('Ticket commission', `By month, in dollars${mNote}`) + pic('commission') + say(`<b>${usd((sum(T.payWeeks.slice(5)) / v28) * 1000)} for every 1,000 visits</b> in the last 28 days, from ${usd((sum(T.payWeeks.slice(1, 5)) / v28b) * 1000)} in the 28 before.`);
    h += sec('What they read', 'Page views, last 28 days') + table(['', 'Views', 'Share'], site.pages.map(([path, v]) => [escapeHtml(x.pageName ? x.pageName(path) : path), n0(v), share(v / p28)]));
    if (site.showPageShare != null) h += sub(`Show pages together are ${pct(site.showPageShare)} of all views.`, 'margin-top:8px;');
    h += sec('Who they are', 'Share of visits, last 28 days') + bars(countries, C.blue) + '<div style="height:8px;font-size:0;">&nbsp;</div>' + bars(site.devices.slice(0, 3).map(([d, v]) => [d === '?' ? 'Unknown' : d, v / dTot]), C.orange);

    h += part('The people') + sub('Last 28 days, against the 28 days before');
    h += cards([[n0(ret(now)), `returning visitors, ${change(ret(now), ret(prev))}`], [n0(now.fresh), `new visitors, ${change(now.fresh, prev.fresh)}`], [pct(now.multi / Math.max(1, ret(now))), 'of returning came on 2+ days']]);
    h += sec('Why returning visitors moved') + table(null, [['Returning before', n0(now.before)], [`${swatch(C.grey)}Lost: no visit this time`, `−${n0(now.before - now.stayed)}`], [`${swatch(C.blue)}Were new last time, came back`, `+${n0(now.wereNew)}`], [`${swatch(C.orange)}Back after a longer gap`, `+${n0(now.back)}`], ['Returning now', n0(ret(now))]], { totalLast: true });
    h += pic('returning') + say(`<b>${gained(now).toFixed(1)} gained for each 1 lost</b>, ${gained(prev).toFixed(1)} in the 28 days before. ${pct(stay(now))} stayed${Math.abs(stayDiff) <= 2 ? ', about the same as before' : `, from ${pct(stay(prev))}`}.`);
    h += sec('Do new visitors come back?', 'Share who returned, by when they first came') + table(['First visit', 'In 7 days', 'In 28 days', 'Days 29–56'], site.cohorts.map((c) => [range(c.from, c.to), heat((c.b7 / c.n) * 100, 3, 7), heat((c.b28 / c.n) * 100, 4, 10), heat(c.k > 1 ? (c.b56 / c.n) * 100 : null, 0, 4)]));
    if (A && aw.length) {
      const lw = aw[aw.length - 1];
      h += sec('Accounts', x.accountTotal ? `${n0(x.accountTotal)} people have signed up` : '') + cards([[n0(A.perDay), 'active a day'], [n0(lw.fresh + lw.returning), 'last week'], [n0(A.now), 'in 28 days'], [pct(A.perDay / Math.max(1, A.now)), 'come on a typical day']]);
      h += sub('Active each week', 'margin-top:12px;') + pic('accounts') + say(`<b>${n0(A.kept)} of ${n0(A.before)}</b> accounts active in the 28 days before are still here (${pct(A.kept / Math.max(1, A.before))}). ${n0(A.fresh)} are new, ${n0(A.back)} came back, ${n0(A.before - A.kept)} were lost.`);
    }
    if (app) {
      h += sec('iPhone app', app.error ? '' : 'Last week');
      if (app.error) h += sub(`App numbers did not load (${escapeHtml(app.error)}).`);
      else h += cards([[n0(app.newUsers || 0), 'new users'], [n0(Math.max(0, (app.users || 0) - (app.newUsers || 0))), 'returning'], [app.downloads == null ? '–' : n0(app.downloads), app.downloads == null ? 'downloads did not load' : 'downloads so far']]) + sub(`${(app.users || 0) < 20 ? 'Too few to judge yet. ' : ''}App users are not in the website numbers.`, 'margin-top:6px;');
    }
    return h;
  };
  const foot = `<div style="color:${C.muted};font-size:14px;margin-top:20px;border-top:1px solid ${C.line};padding-top:10px;"><b>How we count</b><br>• A visitor is a browser that showed a sign of a person: a second page, a tap, or leaving the page normally. Silent one-page hits, mostly bots, are left out.<br>• A new phone, or Safari after a week away, can look new, so returning is a minimum.<br>• "What moved" lists only changes outside the normal swing of the last 8 weeks.<br>• Social posts have their own weekly email. The full report on every page is attached.</div>`;
  const subject = `Your week, ${weekLabel}: ${n0(last.visitors)} visitors${moved.names.length ? `, ${moved.names.slice(0, 2).join(', ')}` : ''}`;
  return { subject, weekLabel, moved: moved.lines, level, worth, charts, html, foot };
}

/** Final guard: a hole in the data must send the older layout, never "NaN visitors". */
function assertClean(html) {
  const text = html.replace(/<[^>]+>/g, ' ');
  const bad = text.match(/\b(NaN|Infinity|undefined|null)\b/);
  if (bad) throw new Error(`the email text contains "${bad[0]}"`);
  return html;
}
const wrap = (inner) => `<div style="font-family:${FONT};font-size:15px;line-height:1.45;color:${C.ink};max-width:600px;">${inner}</div>`;

module.exports = { buildMondayReport, whatMoved, change, countChange, assertClean, wrap };
