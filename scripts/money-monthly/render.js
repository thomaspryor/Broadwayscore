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
// eslint-disable-next-line no-unused-vars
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

// BRO-9171 (owner, Dec 14): rows read like the site's profitability card, not prose.
// [thumbnail] [title + the site's tiles] [the site's range and bar]. Ranges come from the site's
// own display (issue rows carry `site`), so the email never shows a sharper number than the page.
const THUMB = 56;
function thumbCell(x) {
  const inner = x.thumb
    ? `<img src="${esc(x.thumb)}" alt="${esc(x.title)}" width="${THUMB}" height="${THUMB}" style="display:block;width:${THUMB}px;height:${THUMB}px;object-fit:cover;border-radius:8px;background:${T.surfaceOverlay}">`
    : `<div data-no-image="${esc(x.title)}" style="width:${THUMB}px;height:${THUMB}px;border-radius:8px;background:${T.surfaceOverlay}">&nbsp;</div>`;
  return `<td width="${THUMB}" valign="top" style="width:${THUMB}px;padding:0 12px 0 0"><a href="${esc(x.url)}" style="text-decoration:none">${inner}</a></td>`;
}
const bar = (w, color) => `<div style="width:96px;height:6px;background:${T.surfaceOverlay};border-radius:3px;margin:6px 0 0 auto"><div style="width:${Math.max(3, Math.min(100, Math.round(w)))}%;height:6px;background:${color};border-radius:3px"></div></div>`;
// Each bit on its own line: "a · b" wrapped mid-row on a phone and left a dot at a line start.
const meta = (bits) => bits.filter(Boolean).map((b) => `<div>${b}</div>`).join('');
function rangeCell(site, caption) {
  if (!site || !site.range) return '<td width="1"></td>';
  return `<td width="104" valign="top" align="right" style="width:104px;text-align:right"><div style="color:${T.text};font-size:18px;font-weight:700;white-space:nowrap">${esc(site.range)}</div><div style="color:${T.textMuted};font-size:11px;white-space:nowrap">${esc(caption)}</div>${site.bar != null ? bar(site.bar, T.brand) : ''}</td>`;
}
const pillCell = (label, color) => `<td width="104" valign="top" align="right" style="width:104px;text-align:right">${sitePill(label, { color, bg: T.surfaceOverlay })}</td>`;
const showRow = (x, metaBits, right, extra = '') => `<table width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid ${T.borderSubtle}"><tr><td style="padding:10px 0"><table width="100%" cellpadding="0" cellspacing="0"><tr>${thumbCell(x)}<td valign="top"><a href="${esc(x.url)}" style="color:${T.text};text-decoration:none;font-weight:600;font-size:16px;line-height:1.3">${esc(x.title)}</a><div style="color:${T.textMuted};font-size:13px;line-height:1.6;margin-top:3px">${meta(metaBits)}</div>${extra}</td>${right}</tr></table></td></tr></table>`;
const tilesOf = (x) => [x.site && x.site.cap ? `Capitalization ${esc(x.site.cap)}` : (x.cap ? `Capitalization ${capText(x.cap)}` : null), x.site && x.site.weekly ? `Weekly cost ${esc(x.site.weekly)}` : null];

// Stat tiles, like the site's tile row.
const tiles = (items) => `<table width="100%" cellpadding="0" cellspacing="0"><tr>${items.map(([v, l]) => `<td valign="top" style="padding:0 4px"><div style="background:${T.surfaceOverlay};border-radius:10px;padding:12px 8px;text-align:center"><div style="color:${T.text};font-size:22px;font-weight:700">${v}</div><div style="color:${T.textMuted};font-size:11px;line-height:1.3;margin-top:2px">${esc(l)}</div></div></td>`).join('')}</tr></table>`;

// Reviewer note (Dec 14): "0 recouped, 0 closed without recouping" reads oddly. A zero outcome tile is
// dropped; when nothing has resolved yet, one tile says so instead of two zeros.
function seasonTiles(b) {
  const out = [[b.total, 'Opened']];
  if (b.recouped.length) out.push([b.recouped.length, 'Recouped']);
  if (b.lost.length) out.push([b.lost.length, 'Closed, not recouped']);
  if (!b.recouped.length && !b.lost.length) out.push(b.closedPending ? [b.closedPending, 'Closed, result not in yet'] : ['None', 'Recouped or closed yet']);
  else if (b.closedPending) out.push([b.closedPending, 'Closed, result not in yet']);
  out.push([b.running, 'Still running']);
  return out;
}

function scoreboardSection(b) {
  const names = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a>`).join(', ');
  const rows = [];
  if (b.recouped.length) rows.push(`<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-top:10px">Recouped: ${names(b.recouped)}</div>`);
  if (b.lost.length) rows.push(`<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-top:6px">Closed without recouping: ${names(b.lost)}</div>`);
  return section(`${esc(b.season)} season so far`, `<div style="color:${T.textMuted};font-size:13px;margin-bottom:10px">Broadway shows that opened since June 1.</div>`
    + tiles(seasonTiles(b)) + rows.join(''));
}

// BRO-9171 (owner, Dec 14): explain the move, not just the total. Gross = tickets x average price,
// then who was playing: shows in both years, new arrivals, and shows that have since closed.
const pctTxt = (p) => (Number.isFinite(p) ? `${p > 0 ? '+' : ''}${p.toFixed(1)}%` : 'n/a');
const word = (p, up, down) => (p > 0 ? up : down);
const mUsd = (n) => esc(usd(n));
const titles = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a>`).join(', ');
const moverList = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a> (${x.pct > 0 ? '+' : ''}${Math.round(x.pct)}%)`).join(', ');
const shows_ = (n) => `${n} show${n === 1 ? '' : 's'}`;
const price = (n) => `$${Math.round(n)}`;
function boxOfficeSection(y, w) {
  const span = w.catchup ? 'this period' : esc(w.label);
  const lead = `Broadway took in ${mUsd(y.gross.now)} across ${span}, against ${mUsd(y.gross.then)} in the same ${y.weeks} weeks last year. It sold ${y.tickets.pct ? `${Math.abs(y.tickets.pct).toFixed(1)}% ${word(y.tickets.pct, 'more', 'fewer')} tickets` : 'the same number of tickets'}, at an average of ${price(y.price.now)} a ticket, against ${price(y.price.then)}.${y.full ? ` Houses were ${y.full.now}% full, against ${y.full.then}%.` : ''}`;
  const tr = (label, value, note) => `<tr><td style="padding:7px 0;border-bottom:1px solid ${T.borderSubtle};color:${T.textMuted};font-size:14px">${label}</td><td align="right" style="padding:7px 0;border-bottom:1px solid ${T.borderSubtle};color:${T.text};font-size:14px;font-weight:700;white-space:nowrap">${value}</td></tr>${note ? `<tr><td colspan="2" style="padding:0 0 8px 0;color:${T.textDim};font-size:12px;line-height:1.5">${note}</td></tr>` : ''}`;
  const rows = [];
  if (y.stayed.count && y.stayed.pct != null) rows.push(tr(`${shows_(y.stayed.count)} playing both years`, pctTxt(y.stayed.pct), [y.stayed.down.length ? `Down most: ${moverList(y.stayed.down)}` : '', y.stayed.up.length ? `Up most: ${moverList(y.stayed.up)}` : ''].filter(Boolean).join('. ')));
  if (y.arrivals.count) rows.push(tr(`${shows_(y.arrivals.count)} new since last year`, `+${mUsd(y.arrivals.gross)}`, y.arrivals.top.length ? `Led by ${titles(y.arrivals.top.slice(0, 2))}` : ''));
  if (y.departures.count) rows.push(tr(`${shows_(y.departures.count)} closed since last year`, `&minus;${mUsd(y.departures.gross)}`, y.departures.top.length ? `Led by ${titles(y.departures.top.slice(0, 2))}` : ''));
  if (y.apart) rows.push(tr(`${shows_(y.apart)} playing in only part of one period`, '', 'A break, a part run or a missing week, so not counted as an opening or a closing.'));
  return section('Box office: what moved', tiles([[pctTxt(y.gross.pct), 'Total gross'], [pctTxt(y.tickets.pct), 'Tickets sold'], [pctTxt(y.price.pct), 'Average ticket'], [`${y.showsPerWeek.now}<span style="font-size:13px;font-weight:400;color:${T.textMuted}"> vs ${y.showsPerWeek.then}</span>`, 'Shows a week']])
    + `<div style="color:${T.textMuted};font-size:14px;line-height:1.6;margin:12px 0 6px">${lead}</div>`
    + (rows.length ? `<table width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>` : ''));
}

function trackSection(t) {
  const body = t.rows.map((r) => `<tr><td style="padding:7px 0;border-bottom:1px solid ${T.borderSubtle};color:${r.key === 'all' ? T.text : T.textMuted};font-size:14px;${r.key === 'all' ? 'font-weight:600;' : ''}">${esc(r.label)}</td><td align="right" style="padding:7px 8px;border-bottom:1px solid ${T.borderSubtle};color:${T.textMuted};font-size:13px;white-space:nowrap">${r.recouped} of ${r.total}</td><td width="110" style="padding:7px 0;border-bottom:1px solid ${T.borderSubtle}"><table cellpadding="0" cellspacing="0" width="110"><tr><td style="color:${T.text};font-size:14px;font-weight:700;width:40px">${r.pct}%</td><td><div style="width:64px;height:6px;background:${T.surfaceOverlay};border-radius:3px"><div style="width:${Math.max(3, r.pct)}%;height:6px;background:${T.brand};border-radius:3px"></div></div></td></tr></table></td></tr>`).join('');
  const span = t.through > t.since ? `between ${t.since} and ${t.through}` : `in ${t.since}`;
  return section('How often shows pay back', `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:8px">Broadway shows that opened ${esc(span)} and have since closed, where the outcome is known. Share that paid back their investors.</div><table width="100%" cellpadding="0" cellspacing="0">${body}</table>`);
}

function closingRow(c) {
  const dates = [c.opened ? `Ran ${esc(fmtDay(c.opened))} to ${esc(fmtDay(c.closed))}` : `Closed ${esc(fmtDay(c.closed))}`];
  if (c.final) return showRow(c, [...dates, ...tilesOf(c)], pillCell(c.designation, T.brand));
  const extra = `<div style="color:${T.textMuted};font-size:13px;margin-top:3px">No recoupment announced${c.site && c.site.likely ? `. Likely outcome: <span style="color:${T.text}">${esc(c.site.likely)}</span>` : ''}.</div>`;
  return showRow(c, [...dates, ...tilesOf(c)], rangeCell(c.site, 'est. paid back'), extra);
}

// A negative recoupment estimate reads as nonsense to a reader ("-3% of capitalization"), so say below zero.
const estimateText = (n) => (n < 0 ? 'below zero' : `${n}% of capitalization`);
function figureRow(f) {
  const bits = [];
  if (f.cap) bits.push(`Capitalization ${capText(f.cap)}${f.cap.was != null ? ` (was ${capText({ value: f.cap.was, upTo: f.cap.wasUpTo })})` : ''}`);
  if (f.nut) bits.push(`Weekly cost about ${esc(usd(f.nut.value))}${f.nut.was != null ? ` (was ${esc(usd(f.nut.was))})` : ''}`);
  const extra = f.outlets.length ? `<div style="color:${T.textDim};font-size:12px;margin-top:3px">Source: ${f.outlets.map(esc).join(', ')}</div>` : '';
  return showRow(f, bits, rangeCell(f.site, 'est. paid back'), extra);
}

function estimateRow(e) {
  // Without the site's range (no profitOf), say only whether it has started paying back: never a bare point estimate.
  const right = e.site && e.site.range ? rangeCell(e.site, 'est. paid back so far') : `<td width="104" align="right" style="color:${T.textMuted};font-size:12px">${e.pct < 0 ? 'Not started' : 'See the page'}</td>`;
  return showRow(e, tilesOf(e), right);
}

function renderHtml(issue, { unsubscribeUrl = '{{{RESEND_UNSUBSCRIBE_URL}}}', campaign } = {}) {
  const s = issue.sections;
  const parts = [];
  if (s.recoupments.length) {
    parts.push(section('Recouped', s.recoupments.map((r) => showRow(r, [`Recouped ${esc(monthName(r.date))}`, ...tilesOf(r)], pillCell(r.designation || 'Recouped', T.open))).join('') + more(issue.totals.recoupments, s.recoupments.length)));
  }
  if (issue.scoreboard) parts.push(scoreboardSection(issue.scoreboard));
  if (s.closings.length) {
    parts.push(section('Closed', s.closings.map(closingRow).join('') + more(issue.totals.closings, s.closings.length)));
  }
  if (s.figures.length) {
    parts.push(section('New filings and reported figures', s.figures.map(figureRow).join('') + more(issue.totals.figures, s.figures.length)));
  }
  if (s.estimates.length) {
    parts.push(section('Running shows, our estimates', s.estimates.map(estimateRow).join('') + more(issue.totals.estimates, s.estimates.length)
      + `<div style="color:${T.textMuted};font-size:13px;padding-top:8px">Ranges are our estimates of how much of the investment has been paid back, the same ranges shown on each show page. Only shows with enough public data are listed.</div>`));
  }
  if (issue.why) parts.push(boxOfficeSection(issue.why, issue.window));
  else if (issue.yoy) parts.push(section('Box office', `<div style="color:${T.text};font-size:15px;line-height:1.6">${yoyLine(issue.yoy, issue.window)}</div>`));
  if (issue.track) parts.push(trackSection(issue.track));
  const html = `<!doctype html><html><body style="margin:0;background:${T.surface};font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${T.surface}"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${T.surfaceRaised};color:${T.text}">
<tr><td style="padding:24px"><div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:${T.brand}">Broadway Scorecard · Profitability Scorecard</div>
<div style="font-size:26px;font-weight:700;line-height:1.25;margin-top:8px">${esc(issue.window.catchup ? 'Profitability update' : `Profitability update, ${issue.window.label}`)}</div>
<div style="color:${T.textMuted};font-size:15px;line-height:1.6;margin-top:10px">${esc(intro(issue))}</div></td></tr>
${parts.join('\n')}
<tr><td style="padding:0 24px 24px 24px"><a href="${SITE}/biz" style="display:inline-block;background:${T.brand};color:${T.surface};text-decoration:none;font-weight:600;padding:10px 18px;border-radius:8px">Open the Profitability Scorecard</a></td></tr>
<tr><td style="padding:16px 24px 28px 24px;border-top:1px solid ${T.border};color:${T.textDim};font-size:12px;line-height:1.6">You are getting this because you signed up for the Profitability Scorecard. Estimates are ours, built from public filings and trade reports. <a href="${esc(unsubscribeUrl)}" style="color:${T.textMuted}">${unsubscribeUrl.includes('RESEND_UNSUBSCRIBE_URL') ? `${FOOTER_PREFS_LABEL}, or unsubscribe` : 'Unsubscribe'}</a></td></tr>
</table></td></tr></table></body></html>`;
  return applyUtm(html, { source: 'money-list', medium: 'email', campaign: campaign || `money-monthly-${issue.window.monthKey}`, listLink: true });
}

module.exports = { seasonTiles, trackSection, renderHtml };
