'use strict';

// Local report fragments. Keep money out of image requests, even for previews.
// Use fixed styles and escape text. Never accept URLs, CSS, callbacks or markup.
const colors = ['#4252af', '#148074', '#bc6c21', '#77869f'];
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const exactUSD = n => Number.isFinite(n) ? usd.format(n === 0 ? 0 : n) : 'No data';
const entities = { '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' };
const esc = s => String(s ?? '').slice(0, 56).replace(/[&<>"']/g, ch => entities[ch]);
const sum = a => a.reduce((v, x) => v + x, 0);
const table = '<table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;font-variant-numeric:tabular-nums">';
const note = s => '<div style="font-size:14px;color:#455268;margin:5px 0 10px">' + s + '</div>';

// Use exact reported totals where possible. A partial row is a subtotal, not
// proof of zero cost. Avoid stacking refunds or unexplained differences.
function moneyBars(labels, columns, totals) {
  if (!Array.isArray(labels) || !labels.length || labels.length > 12 ||
      !Array.isArray(columns) || !columns.length || columns.length > colors.length ||
      !columns.every(c => Array.isArray(c?.[1]) && c[1].length === labels.length)) return '';
  const rows = labels.map((label, i) => {
    const vals = columns.map(c => c[1][i]);
    const seen = vals.filter(Number.isFinite);
    const net = totals ? totals[i] : seen.length ? sum(seen) : null;
    const partial = seen.length > 0 && seen.length < vals.length;
    const signed = seen.some(n => n < 0) || net < 0;
    const stack = !signed && Number.isFinite(net) && Math.abs(net - sum(seen)) < 0.005;
    return { label, vals, net, partial, signed, stack };
  });
  const peak = Math.max(0, ...rows.map(r => Number.isFinite(r.net) ? r.net : 0));
  const legend = columns.length === 1 ? '' : note(columns.map(([name], j) =>
    '<span style="color:' + colors[j] + '">■</span> ' + esc(name)).join(' &nbsp; '));
  const lines = rows.map(({ label, vals, net, partial, stack }) => {
    const pieces = [];
    let prev = 0, running = 0;
    if (stack && peak > 0) vals.forEach((n, j) => {
      if (!Number.isFinite(n) || n <= 0) return;
      running += n;
      const end = Math.min(100, Math.round(100 * (running / peak)));
      if (end > prev) pieces.push('<td bgcolor="' + colors[j] + '" width="' + (end - prev) + '%"></td>');
      prev = end;
    });
    if (prev < 100) pieces.push('<td bgcolor="#ecf0f6" width="' + (100 - prev) + '%"></td>');
    const items = columns.map(([name], j) => esc(name) + ' ' + exactUSD(vals[j])).join(' · ');
    const bar = '<table role="presentation" width="100%" height="9" cellpadding="0" cellspacing="0"><tr>' + pieces.join('') + '</tr></table>';
    const labelHtml = '<th scope="row" align="left" style="font-weight:400;padding:4px 7px 4px 0">' + esc(label) + '</th>';
    return '<tr>' + labelHtml + '<td width="42%" title="' + items + '">' + bar + '</td><td align="right" style="padding-left:6px">' +
      exactUSD(net) + (partial ? ' *' : '') + '</td></tr>';
  });
  const caveats = [];
  if (rows.some(r => r.partial)) caveats.push('* Partial subtotal. Some readings are missing.');
  if (rows.some(r => r.signed)) caveats.push('Rows with a refund show the net amount only.');
  return table + lines.join('') + '</table>' + legend + (caveats.length ? note(caveats.join(' ')) : '');
}

function usageBars(sc, dateLabel) {
  if (!Array.isArray(sc?.weeks) || !Array.isArray(sc.metrics)) return '';
  const columns = [['brightdata', 'Bright Data'], ['browserbase', 'Browserbase'], ['scoring', 'Scoring']].map(([key, name]) => {
    const source = sc.metrics.find(m => m?.key === key)?.series;
    return [name, sc.weeks.map((_, i) => source?.[i] ?? null)];
  });
  return moneyBars(sc.weeks.map(w => dateLabel(w.week)), columns);
}

function expenseBars(report) {
  if (!Array.isArray(report?.trend) || !report.trend.length || !Array.isArray(report.groups)) return '';
  const rows = report.trend.slice(-6);
  if (rows.some(r => !r || typeof r !== 'object' ||
    report.groups.some(k => r.byGroup?.[k] != null && !Number.isFinite(r.byGroup[k])))) return '';
  const amount = (r, key) => r.byGroup?.[key] ?? 0;
  const groups = report.groups.map(k => [k, sum(rows.map(r => amount(r, k)))])
    .sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const columns = groups.slice(0, 3).map(k => [k, rows.map(r => amount(r, k))]);
  if (groups.length > 3) columns.push(['Other', rows.map(r => sum(groups.slice(3).map(k => amount(r, k))))]);
  return moneyBars(rows.map(r => r.month), columns, rows.map(r => r.cost));
}

function commissionTrend(weeks, range) {
  if (!Array.isArray(weeks) || !weeks.length || weeks.length > 26) return '';
  const top = Math.max(0, ...weeks.map(w => Number.isFinite(w.value) ? w.value : 0));
  const last = weeks.at(-1);
  const bars = weeks.map(({ label, value }, i) => {
    const height = top && Number.isFinite(value) ? Math.round(Math.max(0, value) / top * 51) : 0;
    const color = i === weeks.length - 1 ? colors[0] : '#a2afe0';
    return '<td title="' + esc(label) + ' ' + exactUSD(value) + '" style="border-bottom:' + height + 'px solid ' + color + '"></td>';
  });
  const usual = range && !['too-few', 'no-data'].includes(range.verdict) &&
    Number.isFinite(range.low) && Number.isFinite(range.high) ? ' Usual range ' + exactUSD(range.low) + ' to ' + exactUSD(range.high) + '.' : '';
  const gaps = weeks.filter(w => !Number.isFinite(w.value) || w.value < 0);
  const skipped = gaps.length ? ' No bar for ' + gaps.map(w => esc(w.label) + ' (' + exactUSD(w.value) + ')').join(', ') + '.' : '';
  return '<table role="presentation" width="100%" height="54" cellpadding="0" cellspacing="2"><tr>' + bars.join('') + '</tr></table>' +
    note('Weekly commission, ' + esc(weeks[0].label) + ' to ' + esc(last.label) + '. Latest ' + exactUSD(last.value) + '.' + usual + skipped);
}

module.exports = { moneyBars, commissionTrend, exactUSD, usageBars, expenseBars };
