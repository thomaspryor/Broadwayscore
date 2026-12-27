'use strict';
// BRO-6773: HTML for the monthly Profitability Scorecard email. Same dark look
// as the Sunday newsletter (TOKENS from email-components). Copy follows
// ~/.claude/anti-slop-rules.md: no em dashes, no filler openers.
const { TOKENS, esc, sitePill, thumbImg, wordmark, button, sectionHeading, sectionCard, sectionWrap } = require('../lib/email-components');
const { applyUtm } = require('../lib/email-utm');
const { buildAppStoreBadgeHtml } = require('../lib/app-store-email');
const L = require('./lib');
const { usd, fmtDay } = L;
const { costRangeText } = require('../lib/cost-range');
const { FOOTER_PREFS_LABEL } = require('../../src/lib/email-topics.js');

const SITE = 'https://broadwayscorecard.com';
const T = TOKENS;

// Owner (Dec 15): built from the Sunday newsletter's pieces (white heading, rounded card, "See ... →"
// link in every card), and every heading links to the page ("no where to click until the bottom").
const BIZ = `${SITE}/biz`;
const SEE = { [BIZ]: 'See the Profitability Scorecard', [`${SITE}/box-office`]: 'See the Box Office Scorecard' };
const lead = (html) => `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;padding:10px 0 2px">${html}</div>`;
// The card's "See ..." link has its own top rule, so the last row drops its bottom one (no double line).
const ROW_RULE = `<table width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid ${T.borderSubtle}">`;
const dropLastRule = (html) => { const i = html.lastIndexOf(ROW_RULE); return i < 0 ? html : `${html.slice(0, i)}<table width="100%" cellpadding="0" cellspacing="0">${html.slice(i + ROW_RULE.length)}`; };
const section = (title, body, href = BIZ, { note = null } = {}) => sectionWrap(sectionHeading(title, { href, note }),
  sectionCard(dropLastRule(body), { seeAll: href ? { href, label: SEE[href.split('#')[0]] || 'See the Profitability Scorecard' } : null }));
// eslint-disable-next-line no-unused-vars
const row = (url, title, detail) => `<div style="padding:8px 0;border-bottom:1px solid ${T.borderSubtle}"><a href="${esc(url)}" style="color:${T.text};text-decoration:none;font-weight:600;font-size:16px">${esc(title)}</a><div style="color:${T.textMuted};font-size:14px;line-height:1.5;margin-top:2px">${detail}</div></div>`;

const MN = ['January','February','March','April','May','June','July','August','September','October','November','December'];
// "9 months" from an opening date (YYYY-MM-DD) to a recoupment month (YYYY-MM).
// Short form ("Dec 2026") for row lines, so they fit on one line on a phone (owner, Dec 15).
const monthShort = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? `${MN[Number(m[2]) - 1].slice(0, 3)} ${m[1]}` : String(ym || ''); };
const monthName = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? `${MN[Number(m[2]) - 1]} ${m[1]}` : String(ym || ''); };

function intro(issue) {
  const w = issue.window;
  if (issue.quiet) return `Nothing crossed our bar in ${w.label}: no new recoupments, closings, filings or reported costs, and no box office weeks on file.`;
  return `What moved${w.catchup ? `, ${dayNoYear(w.start)} to ${dayNoYear(w.end)}` : ` in ${w.label}`}`;
}

const capText = (cap) => (cap ? `${cap.upTo ? 'up to ' : ''}${esc(usd(cap.value))}` : null);
// "up 2.0% on" / "down 1.5% on" / "level with": read before "the same weeks last year".
const signed = (p) => (p === 0 ? 'level with' : `${p > 0 ? 'up' : 'down'} ${Math.abs(p).toFixed(1)}% on`);
const dayNoYear = (iso) => fmtDay(iso).replace(/, \d{4}$/, '');
const weekEnding = (key) => `the week ending ${esc(dayNoYear(key))}`;

function yoyLine(y, w) {
  const span = y.weeks === 1 ? `the week ending ${esc(dayNoYear(y.lastWeek))}` : (y.firstWeek ? `the weeks ending ${esc(dayNoYear(y.firstWeek))} to ${esc(dayNoYear(y.lastWeek))}` : `${w.catchup ? 'this period' : esc(w.label)}`);
  return `Broadway grossed ${esc(usd(y.total))} across ${span}, ${signed(y.pct)} the same weeks last year.`;
}

// BRO-9171 (owner, Dec 14): rows read like the site's profitability card, not prose.
// [thumbnail] [title + the site's tiles] [the site's range and bar]. Ranges come from the site's
// own display (issue rows carry `site`), so the email never shows a sharper number than the page.
const THUMB = 56; // square tiles (owner Dec 16: "Do thumbnails. It's tighter"), from email-poster squareThumbUrl
function thumbCell(x) {
  return `<td width="${THUMB}" valign="top" style="width:${THUMB}px;padding:0 12px 0 0">${thumbImg(x.square || null, { size: THUMB, href: x.url, alt: x.title, name: x.title })}</td>`;
}
const bar = (w, color) => `<div style="width:96px;height:6px;background:${T.surfaceOverlay};border-radius:3px;margin:6px 0 0 auto"><div style="width:${Math.max(3, Math.min(100, Math.round(w)))}%;height:6px;background:${color};border-radius:3px"></div></div>`;
// Each bit on its own line: "a · b" wrapped mid-row on a phone and left a dot at a line start.
const meta = (bits) => bits.filter(Boolean).map((b) => `<div>${b}</div>`).join('');
function rangeCell(site, caption) {
  if (!site || !site.range) return '<td width="1"></td>';
  return `<td width="104" valign="top" align="right" style="width:104px;text-align:right"><div style="color:${T.text};font-size:18px;font-weight:700;white-space:nowrap">${esc(site.range)}</div><div style="color:${T.textMuted};font-size:11px;white-space:nowrap">${esc(caption)}</div>${site.bar != null ? bar(site.bar, T.brand) : ''}</td>`;
}
// Owner (Dec 16): the recoupment date goes under the pill ("Dec 2026", "after 21 mos").
// Owner (Dec 16): the date sits centered under the pill, so pill and date read as one block at the right edge.
const pillCell = (label, color, sub = null) => `<td width="104" valign="top" align="right" style="width:104px;text-align:right"><table cellpadding="0" cellspacing="0" align="right"><tr><td align="center" style="text-align:center">${sitePill(label, { color, bg: T.surfaceOverlay })}${sub ? `<div style="color:${T.textMuted};font-size:12px;line-height:1.4;margin-top:4px;white-space:nowrap;text-align:center">${sub}</div>` : ''}</td></tr></table></td>`;
const monthsShort = (opened, ym) => { const [y1, m1] = opened.split('-').map(Number); const [y2, m2] = ym.split('-').map(Number); const n = (y2 - y1) * 12 + (m2 - m1); return n >= 1 ? `after ${n} mo${n === 1 ? '' : 's'}` : 'within a month'; };
// Owner (Dec 15): what is next for the show: "Next: National tour from June 2027", "Also: West End since December 2025".
function nextText(next) {
  if (!Array.isArray(next) || !next.length) return null;
  const one = (n) => `${n.where === 'National tour' ? 'national tour' : n.where}${n.start ? ` ${n.started ? 'since' : 'from'} ${monthShort(n.start.slice(0, 7))}` : n.announced ? (n.year ? ` (announced for ${n.year})` : ' (announced, dates to come)') : ''}`;
  const now = next.filter((n) => n.started).map(one);
  const later = next.filter((n) => !n.started).map(one);
  return [now.length ? `Also running: ${now.join('; ')}` : null, later.length ? `Next: ${later.join('; ')}` : null].filter(Boolean).map((t) => `<span style="color:${T.text}">${esc(t)}</span>`).join('<br>');
}
// Owner (Dec 15): a running show with an announced closing says so in its row.
const shortDay = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${MN[Number(m[2]) - 1].slice(0, 3)} ${Number(m[3])}, ${m[1]}` : String(iso || ''); };
const likelyText = (x) => (x.likely ? `Likely outcome: <b style="color:${T.text}">${esc(x.likely)}</b>` : null);
const closesText = (x) => (x.closes ? `<span style="color:${T.text}">${x.closesExtended ? 'Extended to' : 'Closes'} ${esc(shortDay(x.closes))}</span>` : null);
// Owner (Dec 16): the title sits beside the right column; the details below it use the full card width
// (thumbnail aside), so rows stack less.
const showRow = (x, metaBits, right, extra = '') => `<table width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid ${T.borderSubtle}"><tr><td style="padding:10px 0"><table width="100%" cellpadding="0" cellspacing="0"><tr>${thumbCell(x)}<td valign="top" style="padding-right:10px"><a href="${esc(x.url)}" style="color:${T.text};text-decoration:none;font-weight:600;font-size:16px;line-height:1.3">${esc(x.title)}</a></td>${right}</tr><tr><td colspan="3" valign="top"><div style="color:${T.textMuted};font-size:13px;line-height:1.6;margin-top:6px">${meta([...metaBits, closesText(x), likelyText(x), nextText(x.next)])}</div>${extra}</td></tr></table></td></tr></table>`;
// Owner (Dec 15): the capitalization and weekly cost figures are bold so they stand out in a row.
// A word in place of a figure reads mid-sentence ("Capitalization undisclosed", not "Undisclosed").
// Site figures arrive as "$17.0M"; the email writes $17M (owner, Dec 16: no needless decimals).
const wholeDollars = (h) => h.replace(/\$(\d{1,3}(?:,\d{3})*)\.0([MK])\b/g, '$$$1$2');
const num = (html) => `<b style="color:${T.text};font-weight:700;white-space:nowrap">${/\d/.test(html) ? html : html.toLowerCase()}</b>`;
// Owner (Dec 15): rows were tall, so capitalization, weekly cost and the source share one line.
// Each item keeps together and the dot stays on the line it ends. The details span the card under the
// title (owner, Dec 16), so the longest item ("Capitalization up to $20.5M") fits a 375px phone.
const oneLine = (bits) => { const b = bits.filter(Boolean); return b.length ? b.map((x) => `<span style="white-space:nowrap">${x}</span>`).join('&nbsp;· ') : null; };
const tilesOf = (x, extra = null) => [oneLine([x.site && x.site.cap ? `Capitalization ${num(esc(x.site.cap))}` : (x.cap ? `Capitalization ${num(capText(x.cap))}` : null), x.site && x.site.weekly ? `Weekly cost ${num(esc(x.site.weekly))}` : null, extra])];

// Stat tiles, like the site's tile row.
// Owner (Dec 15): the label sits above the number. Optional third item: a line under the number
// saying what it is compared with.
const tile = ([v, l, sub]) => `<td valign="top" width="50%" style="padding:4px"><div style="background:${T.surfaceOverlay};border-radius:10px;padding:12px 10px;text-align:center"><div style="color:${T.textMuted};font-size:12px;line-height:1.3;margin-bottom:4px">${esc(l)}</div><div style="color:${T.text};font-size:22px;font-weight:700;white-space:nowrap">${v}</div>${sub ? `<div style="color:${T.textMuted};font-size:12px;line-height:1.4;margin-top:4px">${sub}</div>` : ''}</div></td>`;
// Two to a row, so each tile has room for its comparison line on a phone.
const tiles = (items) => {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(`<tr>${tile(items[i])}${items[i + 1] ? tile(items[i + 1]) : '<td width="50%"></td>'}</tr>`);
  return `<table width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>`;
};

// BRO-9568: the season table and box office words come from season-words.js, which the /biz pages use too.
const W = require('./season-words');
const { seasonTiles } = W;
// A run list (season-words.js) as email HTML: bold and links in the text colour, minus signs as &minus;.
const txt = (s) => esc(s).replace(/\u2212/g, '&minus;');
const runsHtml = (runs) => runs.map((r) => (typeof r === 'string' ? txt(r) : r.b != null ? `<b style="color:${T.text}">${txt(r.b)}</b>` : `<a href="${esc(r.a.url)}" style="color:${T.text}">${esc(r.a.title)}</a>`)).join('');
const cell = (v, opts = {}) => `<td align="${opts.left ? 'left' : 'right'}" style="padding:${opts.left ? '7px 0' : '7px 0 7px 8px'};border-bottom:1px solid ${T.borderSubtle};color:${opts.muted ? T.textMuted : T.text};font-size:${opts.small ? 12 : 14}px;${opts.bold ? 'font-weight:700;' : ''}white-space:${opts.left ? 'normal' : 'nowrap'}">${v}</td>`;

function scoreboardSection(b, prev, same, pr = null) {
  const sw = W.scoreboardWords(b, prev, same, pr);
  const na = `<span style="color:${T.textDim};font-weight:400">n/a</span>`;
  const head = `<tr>${cell('', { left: true })}${sw.columns.map((c) => cell(c.lines.map(esc).join('<br>'), { muted: true, small: true })).join('')}</tr>`;
  const line = (r) => `<tr>${cell(esc(r.label), { left: true, muted: true })}${r.values.map((v, i) => cell(v == null ? na : esc(v), { bold: true, muted: !!sw.columns[i].muted })).join('')}</tr>`;
  const body = sw.rows.map(line).join('') + sw.capital.map(line).join('');
  const rows = [];
  const proj = sw.projection ? `<div style="height:10px"></div>` + tiles(sw.projection.map((x) => [esc(x.value), x.label, x.sub ? esc(x.sub) : null])) : '';
  return section(prev ? 'This season vs last season' : 'This season so far', `<table width="100%" cellpadding="0" cellspacing="0">${head}${body}</table>` + rows.join('') + proj);
}

const mUsd = (n) => esc(usd(n));
const price = (n) => `$${Math.round(n)}`;
// Ticket counts: "302K" for a week, "1.79M" for a period.
const tix = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : `${Math.round(v / 1000)}K`);
const vsTxt = (now, then, fmt) => {
  if (!Number.isFinite(now) || !Number.isFinite(then) || !then) return `<span style="color:${T.textDim}">n/a</span>`;
  const p = ((now - then) / then) * 100;
  return `${p > 0 ? '+' : p < 0 ? '&minus;' : ''}${Math.abs(p).toFixed(1)}%<div style="color:${T.textDim};font-size:11px;font-weight:400">from ${fmt(then)}</div>`;
};
// Owner (Dec 15): week-over-week and year-over-year for the newest week, every number saying what it is compared with.
function latestWeekBlock(lw) {
  const n = lw.now; const wb = lw.weekBefore; const yb = lw.yearBefore;
  const pctF = (v) => `${v}%`;
  const rows = [
    ['Gross', n.gross, wb && wb.gross, yb && yb.gross, mUsd],
    ['Tickets sold', n.tickets, wb && wb.tickets, yb && yb.tickets, tix],
    ['Average ticket', n.price, wb && wb.price, yb && yb.price, price],
  ];
  const body = rows.map(([l, now, w1, y1, fmt]) => `<tr>${cell(l, { left: true, muted: true })}${cell(Number.isFinite(now) ? fmt(now) : 'n/a', { bold: true })}${cell(vsTxt(now, w1, fmt), { small: true })}${cell(vsTxt(now, y1, fmt), { small: true })}</tr>`).join('');
  // The week before can be Thanksgiving week, Broadway's biggest; a drop after it needs that context.
  const prevEnd = new Date(`${n.key}T12:00:00Z`); prevEnd.setUTCDate(prevEnd.getUTCDate() - 7);
  const tg = (() => { const y = prevEnd.getUTCFullYear(); const d = new Date(Date.UTC(y, 10, 1, 12)); const first = (4 - d.getUTCDay() + 7) % 7; return new Date(Date.UTC(y, 10, 1 + first + 21, 12)); })();
  const afterThanksgiving = tg <= prevEnd && prevEnd - tg < 7 * 864e5;
  const full = n.full != null ? `<tr>${cell('Seats filled', { left: true, muted: true })}${cell(pctF(n.full), { bold: true })}${cell(wb && wb.full != null ? `${wb.full}%<div style="color:${T.textDim};font-size:11px">${afterThanksgiving ? 'Thanksgiving' : 'week before'}</div>` : 'n/a', { small: true })}${cell(yb && yb.full != null ? `${yb.full}%<div style="color:${T.textDim};font-size:11px">a year ago</div>` : 'n/a', { small: true })}</tr>` : '';
  const head = `<tr>${cell('', { left: true })}${cell('This week', { muted: true, small: true })}${cell(afterThanksgiving ? 'vs Thanksgiving<br>week' : 'vs week<br>before', { muted: true, small: true })}${cell('vs same week<br>a year ago', { muted: true, small: true })}</tr>`;
  return `<div style="color:${T.text};font-size:15px;font-weight:600;margin:4px 0 6px">Latest week: ending ${esc(dayNoYear(n.key))}</div><div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:6px">All ${n.shows} shows combined.</div><table width="100%" cellpadding="0" cellspacing="0">${head}${body}${full}</table>`;
}
function boxOfficeSection(y, w, lw) {
  const bw = W.boxOfficeWords(y, w);
  const parts = [];
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">${esc(bw.heading)}</div>${bw.lead ? `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:6px">${esc(bw.lead)}</div>` : ''}`);
  parts.push(tiles(bw.tiles.map((x) => [txt(x.value), x.label, txt(x.sub)])));
  const tr = (label, value, note) => `<tr><td style="padding:8px 0;border-bottom:1px solid ${T.borderSubtle};color:${T.text};font-size:14px;line-height:1.4">${label}${note ? `<div style="color:${T.textMuted};font-size:12px;line-height:1.5;margin-top:2px">${note}</div>` : ''}</td><td align="right" valign="top" style="padding:8px 0 8px 8px;border-bottom:1px solid ${T.borderSubtle};color:${T.text};font-size:14px;font-weight:700;white-space:nowrap">${value}</td></tr>`;
  const rows = bw.rows.map((r) => tr(r.label, `${txt(r.amount)}${r.pct ? `<div style="color:${T.textMuted};font-size:12px;font-weight:400;margin-top:2px">${txt(r.pct)}</div>` : ''}`, runsHtml(r.note)));
  rows.push(`<tr><td style="padding:8px 0;color:${T.text};font-size:14px;font-weight:700">Total</td><td align="right" style="padding:8px 0 8px 8px;color:${T.text};font-size:14px;font-weight:700;white-space:nowrap">${txt(bw.total)}</td></tr>`);
  const findHtml = bw.findings.map((f) => `<tr><td valign="top" style="padding:4px 8px 4px 0;color:${T.brand};font-size:14px;line-height:1.5">&bull;</td><td style="padding:4px 0;color:${T.text};font-size:14px;line-height:1.5"><b>${txt(f.lead)}</b> <span style="color:${T.textMuted}">${txt(f.body)}</span></td></tr>`).join('');
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">${txt(bw.whyHead)}</div>${bw.context ? `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:6px">${txt(bw.context)}</div>` : ''}${findHtml ? `<table width="100%" cellpadding="0" cellspacing="0">${findHtml}</table>` : ''}`);
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">${esc(bw.rowsHead)}</div><table width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>`);
  if (lw) parts.push(`<div style="margin-top:18px">${latestWeekBlock(lw)}</div>`);
  return section('Box office', parts.join(''), `${SITE}/box-office`);
}

function trackSection(t) {
  const head = `<tr>${cell('', { left: true })}${cell('Recouped', { muted: true, small: true })}<td width="110" style="padding:7px 0 7px 8px;border-bottom:1px solid ${T.borderSubtle};color:${T.textMuted};font-size:12px">Share</td></tr>`;
  const body = t.rows.map((r) => `<tr><td style="padding:7px 0;border-bottom:1px solid ${T.borderSubtle};color:${r.key === 'all' ? T.text : T.textMuted};font-size:14px;${r.key === 'all' ? 'font-weight:600;' : ''}">${esc(r.label)}</td><td align="right" style="padding:7px 8px;border-bottom:1px solid ${T.borderSubtle};color:${T.textMuted};font-size:13px;white-space:nowrap">${r.recouped} of ${r.total}</td><td width="110" style="padding:7px 0 7px 8px;border-bottom:1px solid ${T.borderSubtle}"><table cellpadding="0" cellspacing="0" width="110"><tr><td style="color:${T.text};font-size:14px;font-weight:700;width:40px">${r.pct}%</td><td><div style="width:64px;height:6px;background:${T.surfaceOverlay};border-radius:3px"><div style="width:${Math.max(3, r.pct)}%;height:6px;background:${T.brand};border-radius:3px"></div></div></td></tr></table></td></tr>`).join('');
  const span = t.through > t.since ? `between ${t.since} and ${t.through}` : `in ${t.since}`;
  return section('How often shows pay back', `${lead(`Commercial shows that opened ${esc(span)} and have since closed.`)}<table width="100%" cellpadding="0" cellspacing="0">${head}${body}</table>`);
}

function closingRow(c) {
  const dates = [c.opened ? `Opened ${esc(shortDay(c.opened))}, closed ${esc(shortDay(c.closed))}` : `Closed ${esc(shortDay(c.closed))}`];
  if (c.final) return showRow(c, [...dates, ...tilesOf(c)], pillCell(c.designation, T.brand));
  return showRow({ ...c, likely: c.site && c.site.likely }, [...dates, ...tilesOf(c), 'No recoupment announced'], rangeCell(c.site, 'our est. paid back'));
}

// A negative recoupment estimate reads as nonsense to a reader ("-3% of capitalization"), so say below zero.
const estimateText = (n) => (n < 0 ? 'below zero' : `${n}% of capitalization`);
function figureRow(f) {
  const bits = [];
  // The same figures as every other row (the site's own display), so a show never reads "$12M" here and "$12.0M" below.
  // Only when the filing is about capitalization: a new weekly cost alone must not present an old cap as news.
  if (f.cap && f.site && f.site.cap) bits.push(`Capitalization ${num(esc(f.site.cap))}`);
  else if (f.cap) bits.push(`Capitalization ${num(capText(f.cap))}`);
  // BRO-9171: a private-source cost reads only as its range, and never next to an exact "was".
  if (f.nut && f.site && f.site.weekly) bits.push(`Weekly cost ${num(esc(f.site.weekly))}`);
  else if (f.nut) bits.push(f.nut.range ? `Weekly cost ${num(esc(costRangeText(f.nut.range)))}` : `Weekly cost about ${num(esc(usd(f.nut.value)))}`);
  // Nothing said twice (owner, Dec 15): an outlet the right column already cites is not repeated below.
  const cite = (f.site && f.site.reported && f.site.reported.cite) || '';
  const outlets = f.outlets.filter((o) => !cite.toLowerCase().includes(String(o).toLowerCase()));
  const extra = outlets.length ? `<div style="color:${T.textDim};font-size:12px;margin-top:3px">Source: ${outlets.map(esc).join(', ')}</div>` : '';
  return showRow(f, bits, paidBackCell(f.site, null), extra);
}

// Owner (Dec 15, "this is long"): shows with no figure yet go on one line of names, not a row each.
// A show whose page gives a reason ("Too early to estimate") keeps its own row with that reason.
// A known capitalization is worth its own row too (owner, Dec 16: Dolly $30M, Blueberries up to $7M).
const hasFigure = (e) => !!(e.previewsUntil || (e.site && (e.site.range || e.site.reported || e.site.hold || /\d/.test(e.site.cap || ''))) || (e.cap && e.cap.value));
function noEstimateLine(rows, anyAbove = true) {
  if (!rows.length) return '';
  const more = anyAbove ? ' more' : '';
  const names = rows.map((e) => `<a href="${esc(e.url)}" style="color:${T.text};text-decoration:none">${esc(e.title)}</a>${e.closes ? ` (${e.closesExtended ? 'extended to' : 'closes'} ${esc(shortDay(e.closes).replace(/, \d{4}$/, ''))})` : ''}`).join(', ');
  return `<div style="color:${T.textMuted};font-size:13px;line-height:1.6;padding:10px 0">No estimate yet for ${rows.length === 1 ? `one${more} show` : `${rows.length}${more} shows`}: ${names}.</div>`;
}
// Dec 18 audit: Dolly, still in previews, read "~0%" paid back. A show in previews has no estimate.
function previewsCell(opens) {
  const when = /^\d{4}-\d{2}-\d{2}/.test(opens || '') ? `opens ${esc(shortDay(opens))}` : 'not open yet';
  return `<td width="104" valign="top" align="right" style="width:104px;color:${T.textMuted};font-size:12px;line-height:1.4">In previews<br>${when}</td>`;
}
function estimateRow(e) {
  return showRow(e, tilesOf(e), e.previewsUntil ? previewsCell(e.previewsUntil) : paidBackCell(e.site, null));
}
// "Averaging $647K a week, 76% of its estimated $855K weekly break-even", or only what is known.
function grossVsBreakEven(x) {
  const g = Number.isFinite(x.avgWeeklyGross) && x.avgWeeklyGross > 0 ? x.avgWeeklyGross : null;
  const be = Number.isFinite(x.breakEven) && x.breakEven > 0 ? x.breakEven : null;
  // The % is worked from the two figures as shown, so a reader's own division agrees with it
  // ($983K of "$1.1M" read 89% against a printed 87%). Break-even at $1M+ shows two decimals.
  if (g && be) {
    const shown = (n, step) => Math.round(n / step) * step;
    const shownG = shown(g, g >= 1e6 ? 1e5 : 1e3);
    const shownBe = shown(be, be >= 1e6 ? 1e4 : 1e3);
    const beTxt = be >= 1e6 && shownBe % 1e5 !== 0 ? `$${(shownBe / 1e6).toFixed(2)}M` : mUsd(shownBe);
    return `Averaging ${mUsd(g)} a week, ${Math.round((100 * shownG) / shownBe)}% of its estimated ${beTxt} weekly break-even`;
  }
  if (g) return `Averaging ${mUsd(g)} a week`;
  return null;
}
// The same right-hand figure as the running-show list, so a show never reads two ways in one email.
function paidBackCell(site, hold) {
  if (site && site.reported) return `<td width="104" valign="top" align="right" style="width:104px;text-align:right"><div style="color:${T.text};font-size:18px;font-weight:700;white-space:nowrap">${esc(site.reported.value)}</div><div style="color:${T.textMuted};font-size:11px;line-height:1.3">reported paid back<br>${esc(site.reported.cite)}</div></td>`;
  if (site && site.range) return rangeCell(site, 'our est. paid back');
  return `<td width="104" valign="top" align="right" style="width:104px;color:${T.textMuted};font-size:12px;line-height:1.4">${esc((site && site.hold) || hold || 'No estimate yet')}</td>`;
}
function atRiskRow(x) {
  return showRow(x, [grossVsBreakEven(x)], paidBackCell(x.site, x.modelHoldLabel));
}
function closingWatchRow(x) {
  const r = x.recentUnder;
  const weeks = r && r.of >= 2
    ? (r.under === 0 ? null : r.under === r.of ? `Under break-even in each of the last ${r.of} weeks` : `Under break-even in ${r.under} of the last ${r.of} weeks`)
    : Number.isFinite(x.weeksBelowBreakEven) && x.weeksBelowBreakEven > 0 ? `${x.weeksBelowBreakEven} week${x.weeksBelowBreakEven === 1 ? '' : 's'} in a row under break-even` : null;
  return showRow(x, [grossVsBreakEven(x), weeks], paidBackCell(x.site, null));
}

function renderHtml(issue, { unsubscribeUrl = '{{{RESEND_UNSUBSCRIBE_URL}}}', campaign } = {}) {
  const s = issue.sections;
  const parts = [];
  // Owner (Dec 18): "Why isn't the table at the top or the bottom?" The season table opens the email,
  // before the lists of shows that recouped and closed.
  if (issue.scoreboard) parts.push(scoreboardSection(issue.scoreboard, issue.prevScoreboard, issue.sameScoreboard, issue.projection));
  if (s.recoupments.length) {
    parts.push(section('Recouped', s.recoupments.map((r) => showRow(r, [...tilesOf(r, r.sourceOutlet ? `Reported by ${esc(r.sourceOutlet)}` : r.source ? `<a href="${esc(r.source)}" style="color:${T.textMuted}">Source</a>` : null)], pillCell('Recouped', T.open, `${esc(monthShort(r.date))}${r.opened ? `<br>${monthsShort(r.opened, r.date)}` : ''}`))).join(''), BIZ));
  }
  if (s.closings.length) parts.push(section('Closed', s.closings.map(closingRow).join('')));
  // Owner rule no-repeats (BRO-9513): a show that closed or recouped this window is carded there, not again under filings.
  const closedOrRecouped = new Set([...s.recoupments, ...s.closings].map((x) => x.slug).filter(Boolean));
  const figures = s.figures.filter((x) => !(x.slug && closedOrRecouped.has(x.slug)));
  if (figures.length) parts.push(section('New filings and reported figures', figures.map(figureRow).join('')));
  // Owner rule no-repeats (BRO-9513): a show is carded once. The watch lists below skip any show a card
  // above already shows (a show with a new filing that is also At Risk keeps its filing card).
  const cardedAbove = new Set([...s.recoupments, ...s.closings, ...figures].map((x) => x.slug).filter(Boolean));
  const unseen = (list) => (list || []).filter((x) => { if (x.slug && cardedAbove.has(x.slug)) return false; if (x.slug) cardedAbove.add(x.slug); return true; });
  const closingWatch = unseen(issue.closingWatch);
  const closingUnrecouped = unseen(issue.closingUnrecouped);
  const atRisk = unseen(issue.atRisk);
  if (closingWatch.length) {
    parts.push(section('Closing Watch', lead('Grossing under break-even, no firm closing date.') + closingWatch.map(closingWatchRow).join(''), `${BIZ}#closing-watch`));
  }
  // The /biz page's split (owner Dec 15): an announced closing moves a struggling show out of At Risk.
  if (closingUnrecouped.length) {
    parts.push(section('Closing Before Recouping', lead('Grossing under break-even, under 30% paid back, closing announced.') + closingUnrecouped.map(atRiskRow).join('')));
  }
  if (atRisk.length) {
    parts.push(section('At Risk', lead('Grossing under break-even, under 30% paid back, no firm closing date.') + atRisk.map(atRiskRow).join('')));
  }
  // Owner (Dec 16): a show already carded above is not repeated; this list is "every other" running show.
  const shownAbove = cardedAbove;
  const others = s.estimates.filter((e) => !shownAbove.has(e.slug));
  if (others.length) {
    parts.push(section(shownAbove.size ? 'Every other running show' : 'Every running show', lead(`Still running and <b style="color:${T.text}">not recouped</b>.`)
      + others.filter(hasFigure).map(estimateRow).join('') + noEstimateLine(others.filter((e) => !hasFigure(e)), others.some(hasFigure))));
  }
  if (issue.why) parts.push(boxOfficeSection(issue.seasonBox || issue.why, issue.window, issue.latest));
  else if (issue.yoy) parts.push(section('Box office', `<div style="color:${T.text};font-size:15px;line-height:1.6">${yoyLine(issue.yoy, issue.window)}</div>`, `${SITE}/box-office`));
  if (issue.track) parts.push(trackSection(issue.track));
  const FONT = "'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";
  const prefs = `<a href="${esc(unsubscribeUrl)}" style="color:#9ca3af;text-decoration:none">${unsubscribeUrl.includes('RESEND_UNSUBSCRIBE_URL') ? `${FOOTER_PREFS_LABEL}, or unsubscribe` : 'Unsubscribe'}</a>`;
  // Frame, header and footer follow the Sunday newsletter (scripts/newsletter/generate.mjs): centered wordmark,
  // 560px column on the dark page, sections as rounded cards, centered footer.
  // Owner (Dec 18): his own note closes every issue, in his words, signed Tom. It replaced the definitions box ("We can cut that").
  const personalNote = `<tr><td style="padding:24px 4px 0">${sectionCard(`<div style="padding:10px 0;color:${T.text};font-size:15px;line-height:1.6">Many of these numbers are estimates or guesstimates. If you know or think a number is wrong, let me know.<br><br>Together we&rsquo;re making sense of making cents-on-the-dollar on Broadway,<br>Tom</div>`)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark only"><meta name="supported-color-schemes" content="dark only"><title>${esc(L.buildSubject(issue))}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:${T.surface};font-family:${FONT};color:#f3f4f6">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${T.surface}"><tr><td align="center" bgcolor="${T.surface}" style="padding:24px 10px;background-color:${T.surface}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px">
<tr><td align="center" style="padding:0 4px 14px">${wordmark({ size: 22, href: SITE })}</td></tr>
<tr><td align="center" style="padding:0 4px 4px"><a href="${BIZ}" style="text-decoration:none;font-size:26px;font-weight:800;line-height:1.2;color:${T.brand}">Profitability Scorecard</a></td></tr>
<tr><td align="center" style="padding:0 4px 16px"><div style="font-size:13px;color:#9ca3af">${esc(intro(issue))}</div></td></tr>
${parts.join('\n')}
${personalNote}
<tr><td align="center" style="padding:28px 4px 4px">${button('Open the Profitability Scorecard', BIZ)}</td></tr>
<tr><td align="center" style="padding:28px 4px 0"><div style="font-size:13px;color:#9ca3af;margin:0 0 8px">Broadway Scorecard is on iPhone.</div>${buildAppStoreBadgeHtml('money_monthly')}</td></tr>
<tr><td align="center" style="padding:32px 4px 8px"><div style="border-top:1px solid rgba(255,255,255,0.05);padding-top:24px">
<div>${wordmark({ size: 18, href: SITE })}</div>
<div style="font-size:13px;color:#9ca3af;margin-top:10px;line-height:1.5">You signed up for the Profitability Scorecard.</div>
<div style="font-size:11px;color:#6b7280;margin-top:14px"><a href="${SITE}/about" style="color:#9ca3af;text-decoration:none">About</a> &nbsp;&middot;&nbsp; <a href="${SITE}/methodology#commercial" style="color:#9ca3af;text-decoration:none">How we estimate</a> &nbsp;&middot;&nbsp; ${prefs}</div>
<div style="font-size:10px;color:#4b5563;margin-top:14px">&copy; ${esc(issue.window.end.slice(0, 4))} Broadway Scorecard&trade; LLC</div>
</div></td></tr>
</table></td></tr></table></body></html>`;
  return applyUtm(wholeDollars(html), { source: 'money-list', medium: 'email', campaign: campaign || `money-monthly-${issue.window.monthKey}`, listLink: true });
}

module.exports = { grossVsBreakEven, seasonTiles, trackSection, renderHtml, figureRow };
