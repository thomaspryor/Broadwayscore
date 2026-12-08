'use strict';
// BRO-6773: HTML for the monthly Profitability Scorecard email. Same dark look
// as the Sunday newsletter (TOKENS from email-components). Copy follows
// ~/.claude/anti-slop-rules.md: no em dashes, no filler openers.
const { TOKENS, esc, sitePill } = require('../lib/email-components');
const { applyUtm } = require('../lib/email-utm');
const { usd, fmtDay } = require('./lib');

const SITE = 'https://broadwayscorecard.com';
const T = TOKENS;

const section = (title, body) => `<tr><td style="padding:0 24px 24px 24px">
<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T.brand};padding-bottom:8px;border-bottom:1px solid ${T.border};margin-bottom:12px">${esc(title)}</div>${body}</td></tr>`;
const row = (url, title, detail) => `<div style="padding:8px 0;border-bottom:1px solid ${T.borderSubtle}"><a href="${esc(url)}" style="color:${T.text};text-decoration:none;font-weight:600;font-size:16px">${esc(title)}</a><div style="color:${T.textMuted};font-size:14px;line-height:1.5;margin-top:2px">${detail}</div></div>`;

const MN = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const monthName = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? `${MN[Number(m[2]) - 1]} ${m[1]}` : String(ym || ''); };

function intro(issue) {
  const w = issue.window;
  if (issue.quiet) return `Nothing crossed our bar ${w.catchup ? w.label : `in ${w.label}`}: no new recoupments, closings, openings, reported costs or capitalization figures, no big estimate moves, and no box office weeks on file.`;
  return w.catchup ? `Here is what moved in the money data ${w.label}.` : `Here is what moved in the money data in ${w.label}.`;
}

const capText = (cap) => (cap ? `${cap.upTo ? 'up to ' : ''}${esc(usd(cap.value))}` : null);
// "up 2.0% on" / "down 1.5% on" / "level with": read before "the same weeks last year".
const signed = (p) => (p === 0 ? 'level with' : `${p > 0 ? 'up' : 'down'} ${Math.abs(p).toFixed(1)}% on`);
const dayNoYear = (iso) => fmtDay(iso).replace(/, \d{4}$/, '');
const weekEnding = (key) => `the week ending ${esc(dayNoYear(key))}`;
// "Plus 2 more on the scorecard." when a section was cut at MAX_ITEMS.
const more = (total, shown) => (total > shown ? `<div style="color:${T.textMuted};font-size:13px;padding-top:8px">Plus ${total - shown} more on the scorecard.</div>` : '');

function boxOfficeSection(b, w) {
  const span = b.weeks === 1 ? weekEnding(b.lastWeek) : `the ${b.weeks} weeks ending ${esc(dayNoYear(b.firstWeek))} through ${esc(dayNoYear(b.lastWeek))}`;
  const lines = [];
  lines.push(`Broadway grossed ${esc(usd(b.total))} across ${span}${b.yoyPct != null ? `, ${signed(b.yoyPct)} the same weeks last year` : ''}.`);
  const t = b.topWeek;
  if (b.weeks > 1 || t.record) {
    lines.push(`The top week was ${weekEnding(t.key)}: ${esc(usd(t.total))} from ${t.shows} shows${t.yoyPct != null ? `, ${signed(t.yoyPct)} a year earlier` : ''}.${t.record ? ` That beats every week at this time of year in our records (${t.comparableYears} earlier years, not adjusted for inflation).` : ''}`);
  }
  if (b.pendingWeek) lines.push(`The week ending ${esc(dayNoYear(b.pendingWeek))} is not published yet, so it is not included.`);
  const body = lines.map((l) => `<div style="color:${T.text};font-size:15px;line-height:1.6;margin-bottom:8px">${l}</div>`).join('');
  const top = b.topGrossers.length
    ? `<div style="color:${T.textMuted};font-size:13px;margin:6px 0 2px">Top grossers ${w.catchup ? 'in this period' : `in ${esc(w.label)}`}</div>${b.topGrossers.map((g) => row(g.url, g.title, `${esc(usd(g.gross))} over the ${b.weeks === 1 ? 'week' : `${b.weeks} weeks`}.`)).join('')}`
    : '';
  return section('Box office', body + top);
}

function closingDetail(c) {
  const bits = [c.opened ? `Opened ${esc(fmtDay(c.opened))}, closed ${esc(fmtDay(c.closed))}.` : `Closed ${esc(fmtDay(c.closed))}.`];
  bits.push(c.final ? `Final label: ${sitePill(c.designation)}` : 'No recoupment announced.');
  if (c.cap) bits.push(`Capitalization ${capText(c.cap)}.`);
  if (c.finalWeekGross) bits.push(`Last week on file grossed ${esc(usd(c.finalWeekGross))}.`);
  return bits.join(' ');
}

// A negative recoupment estimate reads as nonsense to a reader ("-3% of capitalization"), so say below zero.
const estimateText = (n) => (n < 0 ? 'below zero' : `${n}% of capitalization`);
function figureDetail(f) {
  const bits = [];
  if (f.cap) bits.push(`Capitalization ${capText(f.cap)}${f.cap.was != null ? ` (we had ${capText({ value: f.cap.was, upTo: f.cap.wasUpTo })})` : ''}.`);
  if (f.nut) bits.push(`Running cost about ${esc(usd(f.nut.value))} a week${f.nut.was != null ? ` (we had ${esc(usd(f.nut.was))})` : ''}.`);
  if (f.outlets.length) bits.push(`Source: ${f.outlets.map(esc).join(', ')}.`);
  if (f.move) bits.push(`Our recoupment estimate moved from ${estimateText(f.move.from)} to ${estimateText(f.move.to)}.`);
  return bits.join(' ');
}

function openingDetail(o) {
  const bits = [`Opened ${esc(dayNoYear(o.opened))}.`];
  if (o.cap) bits.push(`Capitalization ${capText(o.cap)}.`);
  if (o.lastWeek) bits.push(`${weekEnding(o.lastWeek.key).replace(/^the/, 'The')}: ${esc(usd(o.lastWeek.gross))}${o.lastWeek.capacity != null ? ` at ${Math.round(o.lastWeek.capacity)}% capacity` : ''}.`);
  return bits.join(' ');
}

function renderHtml(issue, { unsubscribeUrl = '{{{RESEND_UNSUBSCRIBE_URL}}}', campaign } = {}) {
  const s = issue.sections;
  const parts = [];
  if (s.recoupments.length) {
    parts.push(section('Recouped', s.recoupments.map((r) => row(r.url, r.title, `Recouped in ${esc(monthName(r.date))}${r.designation ? `, labeled ${esc(r.designation)}` : ''}.`)).join('') + more(issue.totals.recoupments, s.recoupments.length)));
  }
  if (issue.boxOffice) parts.push(boxOfficeSection(issue.boxOffice, issue.window));
  if (s.closings.length) {
    parts.push(section('Closed', s.closings.map((c) => row(c.url, c.title, closingDetail(c))).join('') + more(issue.totals.closings, s.closings.length)));
  }
  if (s.openings.length) {
    const noCap = s.openings.filter((o) => !o.cap).length;
    const capNote = noCap ? `<div style="color:${T.textMuted};font-size:13px;padding-top:8px">${noCap === s.openings.length ? 'None of these has' : `${noCap} of these have not`} published a capitalization yet.</div>` : '';
    parts.push(section('Opened', s.openings.map((o) => row(o.url, o.title, openingDetail(o))).join('') + more(issue.totals.openings, s.openings.length) + capNote));
  }
  if (s.figures.length) {
    parts.push(section('New figures', s.figures.map((f) => row(f.url, f.title, figureDetail(f))).join('') + more(issue.totals.figures, s.figures.length)));
  }
  if (s.moves.length) {
    parts.push(section('Biggest estimate moves', s.moves.map((m) => row(m.url, m.title, `Our recoupment estimate went from ${estimateText(m.from)} to ${estimateText(m.to)} (${m.delta > 0 ? '+' : ''}${m.delta} points)${m.reason === 'box office' ? ', with its cost figures unchanged' : `, on a new ${m.reason} figure`}.`)).join('') + more(issue.totals.moves, s.moves.length)));
  }
  if (issue.stat) {
    parts.push(section('One number', `<div style="color:${T.text};font-size:15px;line-height:1.6">Of the ${issue.stat.total} closed Broadway shows with a final money label, ${issue.stat.recouped} recouped (${issue.stat.pct}%).</div>`));
  }
  const html = `<!doctype html><html><body style="margin:0;background:${T.surface};font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${T.surface}"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${T.surfaceRaised};color:${T.text}">
<tr><td style="padding:24px"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T.brand}">Broadway Scorecard · Profitability Scorecard</div>
<div style="font-size:26px;font-weight:700;line-height:1.25;margin-top:8px">${esc(issue.window.catchup ? 'Money update' : `Money update, ${issue.window.label}`)}</div>
<div style="color:${T.textMuted};font-size:15px;line-height:1.6;margin-top:10px">${esc(intro(issue))}</div></td></tr>
${parts.join('\n')}
<tr><td style="padding:0 24px 24px 24px"><a href="${SITE}/biz" style="display:inline-block;background:${T.brand};color:${T.surface};text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px">Open the Profitability Scorecard</a></td></tr>
<tr><td style="padding:16px 24px 28px 24px;border-top:1px solid ${T.border};color:${T.textDim};font-size:12px;line-height:1.6">You are getting this because you signed up for the Profitability Scorecard. Estimates are ours, built from public filings and trade reports. <a href="${esc(unsubscribeUrl)}" style="color:${T.textMuted}">Unsubscribe</a></td></tr>
</table></td></tr></table></body></html>`;
  return applyUtm(html, { source: 'money-list', medium: 'email', campaign: campaign || `money-monthly-${issue.window.monthKey}`, listLink: true });
}

module.exports = { renderHtml };
