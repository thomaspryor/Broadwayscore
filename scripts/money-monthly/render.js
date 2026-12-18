'use strict';
// BRO-6773: HTML for the monthly Profitability Scorecard email. Same dark look
// as the Sunday newsletter (TOKENS from email-components). Copy follows
// ~/.claude/anti-slop-rules.md: no em dashes, no filler openers.
const { TOKENS, esc, sitePill, thumbImg, wordmark, button, sectionHeading, sectionCard, sectionWrap } = require('../lib/email-components');
const { applyUtm } = require('../lib/email-utm');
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

// Owner (Dec 15): this season so far beside the whole of last season, one row per outcome.
// Owner (Dec 18): "Is this table MECE?", "if 12 opened, and 0 are in the closed rows, how are only 10
// still running?", "Where does Closing without Recouping sit here?". Every show sits in exactly one row
// (a recouped show still running counts as recouped), running shows split by whether a closing date is
// set, and the outcome rows must add up to Opened.
function seasonTiles(b) {
  const closing = b.runningClosing || 0;
  const rows = [[b.recouped.length, 'Recouped'], [b.lost.length, 'Closed, not recouped'], [b.closedPending, 'Closed, result not in yet'],
    [closing, 'Running, closing date set'], [b.running - closing, 'Running, no closing date']];
  const sum = rows.reduce((t, [v]) => t + v, 0);
  if (sum !== b.total) throw new Error(`season table rows add to ${sum}, not the ${b.total} shows opened`);
  return [[b.total, 'Commercial shows opened'], ...rows];
}
const cell = (v, opts = {}) => `<td align="${opts.left ? 'left' : 'right'}" style="padding:${opts.left ? '7px 0' : '7px 0 7px 8px'};border-bottom:1px solid ${T.borderSubtle};color:${opts.muted ? T.textMuted : T.text};font-size:${opts.small ? 12 : 14}px;${opts.bold ? 'font-weight:700;' : ''}white-space:${opts.left ? 'normal' : 'nowrap'}">${v}</td>`;
// Owner (Dec 16): money in and money back per season. Shown only when every column has a figure for
// every show (an estimate fills a missing one); a show nothing can estimate would understate a season.
function capitalRows(b, same, prev) {
  const cols = [b, same, prev].filter(Boolean);
  if (!cols.every((x) => x.capital && x.capital.raised > 0 && x.capital.missing === 0)) return '';
  const m = (n) => `~${esc(usd(Math.round(n / 1e6) * 1e6))}`; // estimates: whole millions
  const na = `<span style="color:${T.textDim};font-weight:400">n/a</span>`;
  const row = (label, f) => `<tr>${cell(label, { left: true, muted: true })}${cell(f(b, 'now'), { bold: true })}${same ? cell(f(same, 'same'), { bold: true }) : ''}${prev ? cell(f(prev, 'prev'), { bold: true, muted: true }) : ''}</tr>`;
  return row('Capital raised', (x) => m(x.capital.raised)) + row('Paid back so far', (x, k) => (k === 'same' && x.capital.returnedUnknown ? na : m(x.capital.returned)));
}

// Owner (Dec 16): projected whole-season totals beside last season's final ones.
function projectionTiles(pr, b, prev) {
  if (!pr || !prev) return '';
  const m = (n) => `~${usd(Math.round(n / 1e6) * 1e6)}`;
  // A projection to the nearest $5M (a whole-million guess reads as more exact than it is).
  const m5 = ([lo, hi]) => { const a = Math.round(lo / 5e6) * 5; const b = Math.round(hi / 5e6) * 5; return a === b ? `~$${a}M` : `~$${a}–${b}M`; };
  const n = ([lo, hi]) => (lo === hi ? String(lo) : `${lo}–${hi}`);
  const prevCap = prev.capital && prev.capital.missing === 0 && prev.capital.raised > 0 ? m(prev.capital.raised) : null;
  return `<div style="height:10px"></div>` + tiles([
    [esc(n(pr.shows)), `Projected openings, ${b.season}`, `${esc(prev.season)}: ${prev.total}`],
    [esc(m5(pr.capital)), `Projected capital raised, ${b.season}`, prevCap ? `${esc(prev.season)}: ${esc(prevCap)}` : null],
  ]);
}

function scoreboardSection(b, prev, same, pr = null) {
  const a = seasonTiles(b); const p = prev ? seasonTiles(prev) : null; const q = same ? seasonTiles(same) : null;
  const sameLabel = same ? `${esc(same.season)}<br>by ${esc(shortDay(same.asOf).replace(/, \d{4}$/, ''))}` : '';
  const head = `<tr>${cell('', { left: true })}${cell(`${esc(b.season)}<br>so far`, { muted: true, small: true })}${q ? cell(sameLabel, { muted: true, small: true }) : ''}${p ? cell(`${esc(prev.season)}<br>whole season`, { muted: true, small: true }) : ''}</tr>`;
  const body = a.map(([v, l], i) => `<tr>${cell(esc(l), { left: true, muted: true })}${cell(v, { bold: true })}${q ? cell(q[i][0], { bold: true }) : ''}${p ? cell(p[i][0], { bold: true, muted: true }) : ''}</tr>`).join('')
    + capitalRows(b, same, prev);
  const rows = [];
  rows.push(`<div style="color:${T.textMuted};font-size:12px;line-height:1.5;margin-top:6px">Each show counts in one row, so the rows add up to the shows opened. A show that has recouped counts as recouped even if it is still open, so the running rows are shows that have not recouped yet.</div>`);
  return section(prev ? 'This season vs last season' : 'This season so far', `<table width="100%" cellpadding="0" cellspacing="0">${head}${body}</table>` + rows.join('') + projectionTiles(pr, b, prev));
}

// BRO-9171 (owner, Dec 14): explain the move, not just the total. Gross = tickets x average price,
// then who was playing: shows in both years, new arrivals, and shows that have since closed.
const pctTxt = (p) => (Number.isFinite(p) ? `${p > 0 ? '+' : p < 0 ? '&minus;' : ''}${Math.abs(p).toFixed(1)}%` : 'n/a');
const word = (p, up, down) => (p > 0 ? up : down);
const mUsd = (n) => esc(usd(n));
const titles = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a>`).join(', ');
// Ranked by dollars, so show dollars (a % list read out of order: "+37%, +70%").
const moverList = (arr) => arr.map((x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(x.title)}</a> <span style="white-space:nowrap">(${signedUsd(x.delta)})</span>`).join(', ');
const shows_ = (n) => `${n} show${n === 1 ? '' : 's'}`;
const price = (n) => `$${Math.round(n)}`;
// Ticket counts: "302K" for a week, "1.79M" for a period.
const tix = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : `${Math.round(v / 1000)}K`);
// Whole millions from $10M up (owner, Dec 16: no needless decimals on big amounts).
const signedUsd = (n) => `${n >= 0 ? '+' : '&minus;'}${mUsd(Math.abs(n) >= 1e7 ? Math.round(Math.abs(n) / 1e6) * 1e6 : Math.abs(n))}`;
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
  // Name the real weeks: the newest grosses week can trail the period end, so "November and December"
  // would claim weeks the data does not have yet.
  const span = y.first && y.last && y.weeks > 1 ? `weeks ending ${esc(dayNoYear(y.first))} to ${esc(dayNoYear(y.last))}` : (y.last ? weekEnding(y.last) : esc(w.label));
  // Owner (Dec 16): Broadway compares by season, so the second block is the season to date (week 1 is
  // the week after Memorial Day, as the Broadway League counts it) against the same weeks last season.
  const isSeason = !!y.seasonStart;
  const ago = isSeason ? 'last season' : 'a year ago';
  const lead = isSeason ? '' : `All shows combined, ${span}, against the same weeks a year earlier.`;
  const g = y.gross; const t = y.tickets; const pr = y.price;
  const parts = [];
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">${isSeason ? `This season so far (${esc(y.label)})` : y.weeks > 1 ? `The last ${y.weeks} weeks together` : 'That week'}</div>${lead ? `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:6px">${lead}</div>` : ''}`);
  // Owner (Dec 16): season totals are whole numbers ($981M, 7,792,000), never "$980.6M" or "7.79M".
  const tTix = isSeason ? (v) => (Math.round(v / 1000) * 1000).toLocaleString('en-US') : tix;
  parts.push(tiles([
    [mUsd(g.now), 'Total gross', `${pctTxt(g.pct)} from ${mUsd(g.then)} ${ago}`],
    [tTix(t.now), 'Tickets sold', `${pctTxt(t.pct)} from ${tTix(t.then)} ${ago}`],
    [price(pr.now), 'Average ticket price', `${pctTxt(pr.pct)} from ${price(pr.then)} ${ago}`],
    // Owner (Dec 17, analyst's read): more shows splitting less money says more than the show count alone.
    y.insights && y.insights.perShowWeek && isSeason
      ? [`$${(y.insights.perShowWeek.now / 1e6).toFixed(2)}M`, 'Gross per show, per week', `${pctTxt(Math.round((y.insights.perShowWeek.now / y.insights.perShowWeek.then - 1) * 1000) / 10)} from $${(y.insights.perShowWeek.then / 1e6).toFixed(2)}M. An average of ${y.showsPerWeek.now} shows ran each week, ${y.showsPerWeek.now > y.showsPerWeek.then ? 'up' : y.showsPerWeek.now < y.showsPerWeek.then ? 'down' : 'the same as'} ${y.showsPerWeek.now === y.showsPerWeek.then ? 'last season' : `from ${y.showsPerWeek.then}`}.`]
      : [String(y.showsPerWeek.now), 'Shows running, weekly average', `against ${y.showsPerWeek.then} ${ago}`],
  ]));
  // Where the change came from, in plain dollars: the same shows, shows that are new, shows that have closed.
  const tr = (label, value, note) => `<tr><td style="padding:8px 0;border-bottom:1px solid ${T.borderSubtle};color:${T.text};font-size:14px;line-height:1.4">${label}${note ? `<div style="color:${T.textMuted};font-size:12px;line-height:1.5;margin-top:2px">${note}</div>` : ''}</td><td align="right" valign="top" style="padding:8px 0 8px 8px;border-bottom:1px solid ${T.borderSubtle};color:${T.text};font-size:14px;font-weight:700;white-space:nowrap">${value}</td></tr>`;
  const rows = [];
  // Season scale: whole millions (owner, Dec 16), rounded before the sum so the rows still add up.
  const rnd = (v) => (isSeason && Math.min(g.now, g.then) >= 1e8 ? Math.round(v / 1e6) * 1e6 : v);
  const total = rnd(g.now) - rnd(g.then);
  // Owner (Dec 17): "a more thoughtful comparison, like the shows that have been running for more than
  // 2 years are grossing less this year by X% and X amount of dollars, and the limited runs from last
  // year ...". One row per kind of show, each with its dollars and percent; the rows add up to the total.
  const groups = y.groups || [];
  // Each row's amount is its own rounded was-to-now, so "$559M -> $632M" always sits next to +$73M; only
  // when those do not add up to the total does largest-remainder rounding decide.
  const own = groups.map((x) => rnd(x.now) - rnd(x.then));
  const shares = own.reduce((p, v) => p + v, 0) === total ? own : L.roundToTotal(groups.map((x) => x.delta), total, rnd(1.5e6) !== 1.5e6 ? 1e6 : 0);
  const wholePct = (p) => { const r = Math.round(p); return `${r > 0 ? '+' : r < 0 ? '&minus;' : ''}${Math.abs(r)}%`; };
  // A subtitle in brackets is dropped in lists, so brackets never nest (fresh-eyes review, Dec 17).
  const link = (x) => `<a href="${esc(x.url)}" style="color:${T.text}">${esc(String(x.title).replace(/\s*\([^)]*\)\s*$/, ''))}</a>`;
  // Owner (Dec 17): "Why is there no comp for this?": every row is shows of one age against the same
  // age group last season, so each has its own comparison. Names only, one short line each.
  const LABEL = {
    older: () => 'Long runners (fourth season or later)',
    third: () => 'Shows in their third season',
    second: () => 'Shows in their second season',
    newOpen: () => 'New open-ended shows',
    newLimited: () => 'New limited runs',
    other: () => 'Other shows',
  };
  const lastP = isSeason ? 'last season' : 'a year ago';
  const LastP = isSeason ? 'Last season' : 'A year ago';
  // Owner (Dec 17): "were there really only two shows in the second season?": the count always comes
  // first, then the two biggest names, then how many more.
  // Owner (Dec 17): "Why say '+1 more' when could just say the 1 show?": with three shows or fewer, name
  // them all; "and N more" only when it saves two names or more.
  const names = (arr, count) => {
    const n = count || arr.length;
    if (n <= 3 && arr.length >= n) return arr.slice(0, n).map(link).join(', ');
    return `${arr.slice(0, 2).map(link).join(', ')} and ${n - Math.min(2, arr.length)} more`;
  };
  const nShows = (k) => `${k} show${k === 1 ? '' : 's'}`;
  // Owner (Dec 17): "Jesus this is still so unclear in general". Every note is short sentences, one fact
  // each, in words a theatre fan reads once: "$X last season, $Y now", then who is in the group.
  const thisP = isSeason ? 'This season' : 'Now';
  groups.forEach((x, i) => {
    // When rounding had to move a row's amount, its "last season" figure moves with it, so the two
    // figures always match the amount beside them.
    const wasNow = `<b style="color:${T.text}">${mUsd(rnd(x.now) - shares[i])} ${lastP}, ${mUsd(rnd(x.now))} now.</b>`;
    let note;
    if (x.key === 'older') {
      note = [wasNow,
        x.same ? `The ${nShows(x.same.showsThen)} that ${x.same.showsThen === 1 ? 'was' : 'were'} in this group last season grossed <b style="color:${T.text}">${mUsd(Math.abs(rnd(x.same.now) - rnd(x.same.then)))} ${x.same.now < x.same.then ? 'less' : 'more'} (${wholePct(x.same.pct)})</b>.` : '',
        x.joined ? `${x.joined.shows} show${x.joined.shows === 1 ? '' : 's'} that opened in ${x.seasonEarlier} moved up into this group (${names(x.joined.top, x.joined.shows)}), grossing ${mUsd(rnd(x.joined.gross))}.` : ''];
    } else if (x.key === 'other') {
      note = [wasNow];
    } else {
      const opened = (season) => ((x.key === 'second' || x.key === 'third') && season ? ` that opened in ${season}` : '');
      note = [wasNow,
        x.topNow.length ? `${thisP}: ${nShows(x.showsNow)}${opened(x.key === 'third' ? x.seasonBefore : x.lastSeason)} (${names(x.topNow, x.showsNow)}).` : '',
        x.topThen.length ? `${LastP}: ${nShows(x.showsThen)}${opened(x.key === 'third' ? x.seasonEarlier : x.seasonBefore)} (${names(x.topThen, x.showsThen)}).` : ''];
    }
    const shownPct = rnd(x.now) - shares[i] ? (shares[i] / (rnd(x.now) - shares[i])) * 100 : null;
    const pctLine = shownPct != null && Math.abs(shownPct) <= 100 ? `<div style="color:${T.textMuted};font-size:12px;font-weight:400;margin-top:2px">${wholePct(shownPct)}</div>` : '';
    rows.push(tr(LABEL[x.key](x), `${signedUsd(shares[i])}${pctLine}`, note.filter(Boolean).join(' ')));
  });
  rows.push(`<tr><td style="padding:8px 0;color:${T.text};font-size:14px;font-weight:700">Total</td><td align="right" style="padding:8px 0 8px 8px;color:${T.text};font-size:14px;font-weight:700;white-space:nowrap">${signedUsd(total)}</td></tr>`);
  // Owner (Dec 17): an analyst's read ("BE BETTER"), led by "2 shows over 200/ticket vs 7 is really the
  // lead insight", in plain sentences ("this is still so unclear"). Up to four findings, each a short
  // bold lead and two or three short sentences with their numbers.
  const ins = y.insights || {};
  const finds = [];
  // BRO-9171 (Dec 18 audit): "so the change is price" was wrong for Wicked, which also sold 14% fewer
  // tickets. Say both what the average ticket did and what the number of tickets did.
  const swingWhy = (x) => {
    if (!x.priceThen || !x.priceNow || x.attendanceFilledIn) return '';
    if (!x.ticketsNow || !x.ticketsThen) return ` Its average ticket ${went(x.priceThen, x.priceNow)}.`;
    const tix = (x.ticketsNow / x.ticketsThen - 1) * 100;
    const tixTxt = Math.abs(tix) < 2 ? 'it sold about as many tickets' : `it sold ${Math.abs(Math.round(tix))}% ${tix < 0 ? 'fewer' : 'more'} tickets`;
    return ` Its average ticket ${went(x.priceThen, x.priceNow)}, and ${tixTxt}.`;
  };
  const pctOf = (x, y0) => Math.round(((x - y0) / y0) * 100);
  const went = (from, to) => (Math.abs(to - from) / from < 0.015 ? `stayed about ${price(to)}` : `${to < from ? 'fell' : 'rose'} from ${price(from)} to ${price(to)}`);
  const pm = ins.premium;
  if (pm && pm.then.count !== pm.now.count) {
    const fewer = pm.now.count < pm.then.count;
    const big = fewer ? pm.then : pm.now; const small = fewer ? pm.now : pm.then;
    // Dec 18 audit: most of last season's $200+ shows were limited runs that closed; say so.
    const goneN = fewer ? big.shows.filter((x) => x.closed).length : 0;
    const smallNames = small.count && small.count <= 3 ? ` (${small.shows.map((x) => esc(x.title)).join(', ')})` : '';
    // The analyst's takeaway (owner, Dec 17: "MAKE THESE CLEAR AND INSIGHTFUL"): set the $200+ shows
    // aside and say what the rest of Broadway did.
    const rest = (rnd(g.now) - rnd(pm.now.gross)) - (rnd(g.then) - rnd(pm.then.gross));
    const restTxt = Math.sign(rest) !== Math.sign(total) && total ? ` The rest of Broadway is ${rest > 0 ? 'up' : 'down'} ${mUsd(Math.abs(rest))}.` : '';
    const bigWhen = fewer ? LastP : thisP; const smallWhen = fewer ? thisP.toLowerCase() : lastP;
    finds.push([fewer ? `Fewer shows charging ${price(L.PREMIUM_PRICE)}+.` : `More shows charging ${price(L.PREMIUM_PRICE)}+.`,
      `${bigWhen} ${nShows(big.count)} ${fewer ? 'averaged' : 'average'} ${price(L.PREMIUM_PRICE)}+ a ticket, grossing ${mUsd(rnd(big.gross))}${fewer && goneN ? `; ${goneN} ${goneN === 1 ? 'has' : 'have'} since closed` : ''}. ${smallWhen[0].toUpperCase()}${smallWhen.slice(1)} ${small.count ? `${small.count} ${fewer ? (small.count === 1 ? 'does' : 'do') : 'did'}${smallNames}, grossing ${mUsd(rnd(small.gross))}` : `none ${fewer ? 'do' : 'did'}`}.${restTxt}`]);
  }
  if (t.pct != null && pr.pct != null) {
    const crowd = Math.abs(t.pct) < 2 ? 'Same crowds' : t.pct < 0 ? 'Smaller crowds' : 'Bigger crowds';
    const cost = Math.abs(pr.pct) < 1.5 ? 'same prices' : pr.pct < 0 ? 'cheaper tickets' : 'pricier tickets';
    const tixLine = Math.abs(t.pct) < 0.05 ? 'The same number of tickets sold.' : Math.abs(t.pct) < 2 ? `About as many tickets sold (${pctTxt(t.pct)}).` : `Tickets sold ${pctTxt(t.pct)}.`;
    finds.push([`${crowd}, ${cost}.`, `${tixLine} The average ticket ${went(pr.then, pr.now)}.`]);
  }
  const k = ins.kinds || {};
  if (k.musicals && k.plays && k.musicals.then && k.plays.then && Math.sign(k.musicals.now - k.musicals.then) * Math.sign(k.plays.now - k.plays.then) === -1) {
    const one = (x, n) => { const d = rnd(x.now) - rnd(x.then); const wn = Math.round(x.weeklyNow); const wt = Math.round(x.weeklyThen); return `${n} grossed ${mUsd(Math.abs(d))} ${d < 0 ? 'less' : 'more'} (${wn} running${n === 'Musicals' ? ' in an average week' : ''}${wn === wt ? ', the same as last season' : `, ${wn < wt ? 'down' : 'up'} from ${wt}`}).`; };
    const musUp = k.musicals.now > k.musicals.then;
    const otherD = total - (rnd(k.musicals.now) - rnd(k.musicals.then)) - (rnd(k.plays.now) - rnd(k.plays.then));
    const otherTxt = Math.abs(otherD) >= rnd(1e6) && otherD ? ` Concerts and specials grossed ${mUsd(Math.abs(otherD))} ${otherD > 0 ? 'more' : 'less'}.` : '';
    finds.push([musUp ? 'More from musicals, less from plays.' : 'Less from musicals, more from plays.', `${one(k.musicals, 'Musicals')} ${one(k.plays, 'Plays')}${otherTxt}`]);
  }
  const sw = ins.swing;
  if (sw && total && Math.abs(sw.delta) >= 0.2 * Math.abs(total)) {
    // Share of the unrounded change; more than the whole change means other shows offset it.
    const share = Math.abs(sw.delta) / Math.abs(g.now - g.then);
    const same = Math.sign(sw.delta) === Math.sign(total);
    const word = total < 0 ? 'drop' : 'rise';
    const part = !same ? '' : share > 1 ? ` That is more than the whole ${word}.` : share >= 0.6 ? ` That is most of the ${word}.` : share >= 0.4 ? ` That is almost half of Broadway's ${mUsd(Math.abs(total))} ${word}.` : '';
    finds.push([`${esc(sw.title)} alone ${sw.delta < 0 ? 'fell' : 'rose'} ${mUsd(Math.abs(rnd(sw.delta)))}.`, `${part.trim()} It played every week of both seasons.${swingWhy(sw)}`.trim()]);
  }
  const findHtml = finds.slice(0, 4).map(([lead, body]) => `<tr><td valign="top" style="padding:4px 8px 4px 0;color:${T.brand};font-size:14px;line-height:1.5">&bull;</td><td style="padding:4px 0;color:${T.text};font-size:14px;line-height:1.5"><b>${lead}</b> <span style="color:${T.textMuted}">${body}</span></td></tr>`).join('');
  // Where this season stands against past seasons: one plain line under the heading, never a bullet.
  let context = '';
  if (isSeason && ins.history && ins.history.length >= 3) {
    const best = ins.history.reduce((m, h) => (h.gross > m.gross ? h : m));
    const prev = ins.history[1];
    const all = [...ins.history.map((h) => h.gross), g.now];
    const top = all.filter((v) => v > g.now).length === 0 && !ins.history.some((h) => h.gross === g.now);
    const since = ins.history[ins.history.length - 1].season.slice(0, 4);
    // Owner (Dec 17): "By these weeks, do you mean?": name the stretch (week count, late May to the latest
    // week). No "Memorial Day": Tom cut that as caveat text on Dec 16.
    // Dec 18 audit: "to December 13, last season grossed" read as this year's date; say it is the
    // same weeks of each season.
    const part = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return 'now'; const d = Number(m[2]); return `${d <= 10 ? 'early' : d <= 20 ? 'mid' : 'late'}-${MN[Number(m[1]) - 1]}`; };
    const stretch = y.weeks === 1 ? 'In the first week of each season' : `In the first ${y.weeks} weeks of each season (late May to ${part(y.last)})`;
    if (top) context = `${stretch}, this season grossed ${mUsd(rnd(g.now))}, more than any season since records began in ${since}.`;
    else if (best === ins.history[0] && prev) context = `${stretch}, ${lastP} grossed ${mUsd(rnd(best.gross))}, more than any season since records began in ${since}. This season grossed ${mUsd(rnd(g.now))} over the same stretch: ${Math.abs(pctOf(g.now, best.gross))}% less, but ${Math.abs(pctOf(g.now, prev.gross))}% ${g.now >= prev.gross ? 'more' : 'less'} than ${prev.season}.`;
    else context = `${stretch}, this season grossed ${mUsd(rnd(g.now))}. The most for that stretch since records began in ${since} was ${mUsd(rnd(best.gross))}, in ${best.season}.`;
  }
  const head = total === 0 ? `Why gross is level with ${isSeason ? 'last season' : 'last year'}` : `Why gross is ${total < 0 ? 'down' : 'up'} ${mUsd(Math.abs(total))} ${isSeason ? 'from last season' : 'from last year'}`;
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">${head}</div>${context ? `<div style="color:${T.textMuted};font-size:13px;line-height:1.5;margin-bottom:6px">${context}</div>` : ''}${findHtml ? `<table width="100%" cellpadding="0" cellspacing="0">${findHtml}</table>` : ''}${finds.length > 1 ? `<div style="color:${T.textMuted};font-size:12px;line-height:1.5;margin-top:4px">Some shows count in more than one of these reasons, so they do not add up to ${mUsd(Math.abs(total))}.</div>` : ''}`);
  parts.push(`<div style="color:${T.text};font-size:15px;font-weight:600;margin:18px 0 6px">By how long shows have been running</div><table width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table>`);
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
  if (s.figures.length) parts.push(section('New filings and reported figures', s.figures.map(figureRow).join('')));
  if (issue.closingWatch && issue.closingWatch.length) {
    parts.push(section('Closing Watch', lead('Grossing under break-even, no firm closing date.') + issue.closingWatch.map(closingWatchRow).join(''), `${BIZ}#closing-watch`));
  }
  // The /biz page's split (owner Dec 15): an announced closing moves a struggling show out of At Risk.
  if (issue.closingUnrecouped && issue.closingUnrecouped.length) {
    parts.push(section('Closing Before Recouping', lead('Grossing under break-even, under 30% paid back, closing announced.') + issue.closingUnrecouped.map(atRiskRow).join('')));
  }
  if (issue.atRisk && issue.atRisk.length) {
    parts.push(section('At Risk', lead('Grossing under break-even, under 30% paid back, no firm closing date.') + issue.atRisk.map(atRiskRow).join('')));
  }
  // Owner (Dec 16): a show already carded above is not repeated; this list is "every other" running show.
  const shownAbove = new Set([...s.figures, ...(issue.closingWatch || []), ...(issue.closingUnrecouped || []), ...(issue.atRisk || [])].map((x) => x.slug).filter(Boolean));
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
  // Owner (Dec 18): "Remove this. Get straight to the content. You could put the definitions towards the end".
  const glossary = `<tr><td style="padding:24px 4px 0">${sectionCard(`<div style="padding:10px 0;color:${T.textMuted};font-size:13px;line-height:1.5"><span style="color:${T.text}">Capitalization</span>: money raised to open a show. <span style="color:${T.text}">Paid back</span>: share of it returned to investors; <span style="color:${T.text}">recouped</span> means all of it. <span style="color:${T.text}">Weekly cost</span>: what it costs to run a show each week. <span style="color:${T.text}">Break-even</span>: weekly gross needed to cover that plus royalties and the theater's share.</div>`)}</td></tr>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark only"><meta name="supported-color-schemes" content="dark only"><title>${esc(L.buildSubject(issue))}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:${T.surface};font-family:${FONT};color:#f3f4f6">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${T.surface}"><tr><td align="center" bgcolor="${T.surface}" style="padding:24px 10px;background-color:${T.surface}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px">
<tr><td align="center" style="padding:0 4px 14px">${wordmark({ size: 22, href: SITE })}</td></tr>
<tr><td align="center" style="padding:0 4px 4px"><a href="${BIZ}" style="text-decoration:none;font-size:26px;font-weight:800;line-height:1.2;color:${T.brand}">Profitability Scorecard</a></td></tr>
<tr><td align="center" style="padding:0 4px 16px"><div style="font-size:13px;color:#9ca3af">${esc(intro(issue))}</div></td></tr>
${parts.join('\n')}
${glossary}
<tr><td align="center" style="padding:28px 4px 4px">${button('Open the Profitability Scorecard', BIZ)}</td></tr>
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
