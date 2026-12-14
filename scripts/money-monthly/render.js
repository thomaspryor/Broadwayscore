'use strict';
// BRO-6773: HTML for the monthly Profitability Scorecard email. Same dark look
// as the Sunday newsletter (TOKENS from email-components). Copy follows
// ~/.claude/anti-slop-rules.md: no em dashes, no filler openers.
const { TOKENS, esc, sitePill } = require('../lib/email-components');
const { applyUtm } = require('../lib/email-utm');
const { usd, fmtDay } = require('./lib');
const { FOOTER_PREFS_LABEL } = require('../../src/lib/email-topics.js');

const SITE = 'https://broadwayscorecard.com';
const T = TOKENS;

const section = (title, body) => `<tr><td style="padding:0 24px 24px 24px">
<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T.brand};padding-bottom:8px;border-bottom:1px solid ${T.border};margin-bottom:12px">${esc(title)}</div>${body}</td></tr>`;
const row = (url, title, detail) => `<div style="padding:8px 0;border-bottom:1px solid ${T.borderSubtle}"><a href="${esc(url)}" style="color:${T.text};text-decoration:none;font-weight:600;font-size:16px">${esc(title)}</a><div style="color:${T.textMuted};font-size:14px;line-height:1.5;margin-top:2px">${detail}</div></div>`;

const MN = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const monthName = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? `${MN[Number(m[2]) - 1]} ${m[1]}` : String(ym || ''); };

function intro(issue) {
  const w = issue.window;
  if (issue.quiet) return `Nothing crossed our bar ${w.catchup ? w.label : `in ${w.label}`}: no new recoupments, closings, filings or reported costs, and no box office weeks on file.`;
  return w.catchup ? `Here is what moved in the money data ${w.label}.` : `Here is what moved in the money data in ${w.label}.`;
}

const capText = (cap) => (cap ? `${cap.upTo ? 'up to ' : ''}${esc(usd(cap.value))}` : null);
// "up 2.0% on" / "down 1.5% on" / "level with": read before "the same weeks last year".
const signed = (p) => (p === 0 ? 'level with' : `${p > 0 ? 'up' : 'down'} ${Math.abs(p).toFixed(1)}% on`);
const dayNoYear = (iso) => fmtDay(iso).replace(/, \d{4}$/, '');
const weekEnding = (key) => `the week ending ${esc(dayNoYear(key))}`;
// "Plus 2 more on the scorecard." when a section was cut at MAX_ITEMS.
const more = (total, shown) => (total > shown ? `<div style="color:${T.textMuted};font-size:13px;padding-top:8px">Plus ${total - shown} more on the scorecard.</div>` : '');

function yoyLine(y, w) {
  const span = y.weeks === 1 ? `the week ending ${esc(dayNoYear(y.lastWeek))}` : `${w.catchup ? 'this period' : esc(w.label)}`;
  return `Broadway grossed ${esc(usd(y.total))} across ${span}, ${signed(y.pct)} the same weeks last year.`;
}

function scoreboardSection(b) {
  const line = `Of ${b.total} Broadway shows that opened in the ${esc(b.season)} season, ${b.recouped.length} ${b.recouped.length === 1 ? 'has' : 'have'} recouped, ${b.lost.length} closed without recouping, and ${b.running} ${b.running === 1 ? 'is' : 'are'} still running.`;
  const names = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a>`).join(', ');
  const rows = [];
  if (b.recouped.length) rows.push(`<div style="color:${T.textMuted};font-size:14px;line-height:1.5;margin-top:6px">Recouped: ${names(b.recouped)}.</div>`);
  if (b.lost.length) rows.push(`<div style="color:${T.textMuted};font-size:14px;line-height:1.5;margin-top:6px">Did not recoup: ${names(b.lost)}.</div>`);
  return section(`${esc(b.season)} season scoreboard`, `<div style="color:${T.text};font-size:15px;line-height:1.6">${line}</div>${rows.join('')}`);
}

function closingDetail(c) {
  const bits = [c.opened ? `Opened ${esc(fmtDay(c.opened))}, closed ${esc(fmtDay(c.closed))}.` : `Closed ${esc(fmtDay(c.closed))}.`];
  bits.push(c.final ? `Final label: ${sitePill(c.designation)}` : 'No recoupment announced.');
  if (c.cap) bits.push(`Capitalization ${capText(c.cap)}.`);
  if (c.returned) bits.push(`Our estimate: investors got back about ${c.returned.cents} cents on the dollar (${esc(c.returned.quality)} confidence).`);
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

function estimateDetail(e) {
  const bits = [e.pct < 0 ? `Our estimate: it has not started paying investors back (${esc(e.quality)} confidence).` : `Our estimate: ${esc(estimateText(e.pct))} recouped so far (${esc(e.quality)} confidence).`];
  if (e.cap) bits.push(`Capitalization ${capText(e.cap)}.`);
  return bits.join(' ');
}

function renderHtml(issue, { unsubscribeUrl = '{{{RESEND_UNSUBSCRIBE_URL}}}', campaign } = {}) {
  const s = issue.sections;
  const parts = [];
  if (s.recoupments.length) {
    parts.push(section('Recouped', s.recoupments.map((r) => row(r.url, r.title, `Recouped in ${esc(monthName(r.date))}${r.designation ? `, labeled ${esc(r.designation)}` : ''}.`)).join('') + more(issue.totals.recoupments, s.recoupments.length)));
  }
  if (issue.scoreboard) parts.push(scoreboardSection(issue.scoreboard));
  if (s.closings.length) {
    parts.push(section('Closed', s.closings.map((c) => row(c.url, c.title, closingDetail(c))).join('') + more(issue.totals.closings, s.closings.length)));
  }
  if (s.figures.length) {
    parts.push(section('New filings and reported figures', s.figures.map((f) => row(f.url, f.title, figureDetail(f))).join('') + more(issue.totals.figures, s.figures.length)));
  }
  if (s.estimates.length) {
    parts.push(section('Running shows, our estimates', s.estimates.map((e) => row(e.url, e.title, estimateDetail(e))).join('') + more(issue.totals.estimates, s.estimates.length)
      + `<div style="color:${T.textMuted};font-size:13px;padding-top:8px">Only shows where our data quality is medium or high are listed.</div>`));
  }
  if (issue.yoy) parts.push(section('Box office', `<div style="color:${T.text};font-size:15px;line-height:1.6">${yoyLine(issue.yoy, issue.window)}</div>`));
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
<tr><td style="padding:16px 24px 28px 24px;border-top:1px solid ${T.border};color:${T.textDim};font-size:12px;line-height:1.6">You are getting this because you signed up for the Profitability Scorecard. Estimates are ours, built from public filings and trade reports. <a href="${esc(unsubscribeUrl)}" style="color:${T.textMuted}">${unsubscribeUrl.includes('RESEND_UNSUBSCRIBE_URL') ? `${FOOTER_PREFS_LABEL}, or unsubscribe` : 'Unsubscribe'}</a></td></tr>
</table></td></tr></table></body></html>`;
  return applyUtm(html, { source: 'money-list', medium: 'email', campaign: campaign || `money-monthly-${issue.window.monthKey}`, listLink: true });
}

module.exports = { renderHtml };
