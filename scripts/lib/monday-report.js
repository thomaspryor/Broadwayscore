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
const { moneyBars } = require('./private-money-bars');
const { escapeHtml, FONT } = require('./email-templates');
const { judgeSeries, searchShare } = require('./weekly-brief');
const { addDays } = require('./weekly-extras');
const { shareVerdict, levelVerdict, driver } = require('./trend-judge');
const { SHOWN, totalsOf, ranked } = require('./monday-report-gather');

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
const REGION = new Intl.DisplayNames(['en'], { type: 'region' });
const country = (c) => { if (c === 'US' || c === 'GB') return c === 'US' ? 'US' : 'UK'; try { return REGION.of(c) || c; } catch { return c; } };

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
const swatch = (c) => `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background-color:${c};margin-right:7px;"></span>`;
/**
 * Weekly numbers as small bars, the past 4 weeks in blue: 26 weeks become 13 two-week bars, 13 or
 * fewer stay one bar a week. Each bar is a cell's bottom border: the lightest markup that Gmail
 * keeps, because it cuts off any email over 102 KB and there are about 35 of these.
 */
function spark(series) {
  let v = series; let blue = 4;
  if (series.length > 13) { v = []; blue = 2; for (let i = series.length % 2; i < series.length; i += 2) v.push((series[i] + series[i + 1]) / 2); }
  v = v.map((x) => (Number.isFinite(x) ? x : 0)); // a week with nothing recorded draws as an empty bar
  const max = Math.max(...v) || 1;
  return `<table role="presentation" cellpadding="0" cellspacing="1" height="26" style="border-collapse:separate"><tr>${v.map((x, i) => `<td width="4" style="border-bottom:${Math.max(1, Math.round((x / max) * 24))}px solid ${i >= v.length - blue ? C.blue : '#c5ccd6'}"></td>`).join('')}</tr></table>`;
}
const p1 = (x) => x < 0.0005 ? '0%' : `${(x * 100).toFixed(x < 0.0995 ? 1 : 0)}%`;
function badge(t) {
  const on = t.dir && t.label !== 'One person';
  const col = !on ? C.muted : t.dir === 'up' ? '#1d4ed8' : '#c2410c';
  // A level row whose 6-month move is the news says both, or "2,741 → 2,517 ▲ Up" reads as a mistake.
  return `${on && !t.recent ? `<span style="color:${C.muted};">Normal</span><br>` : ''}<span style="color:${col};white-space:nowrap;${on ? 'font-weight:600;' : ''}">${on ? (t.dir === 'up' ? '▲ ' : '▼ ') : ''}${t.label}</span>`;
}
/** rows: [{name, series, fmt, now, before, dir, label}] */
function trendTable(rows, head = ['', '6 months', 'Before → now', 'Real change?']) {
  const td = 'padding:7px 3px;border-top:1px solid #eef0f3;font-size:14px;vertical-align:middle;';
  const th = `text-align:left;font-weight:500;color:${C.muted};font-size:14px;padding:4px 3px;`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-top:4px;"><tr>${head.map((h) => `<th style="${th}">${h}</th>`).join('')}</tr>${rows.map((t) => `<tr><td style="${td}">${escapeHtml(t.name)}</td><td style="${td}">${spark(t.series)}</td><td style="${td}white-space:nowrap;">${t.fmt(t.before)} → <b>${t.fmt(t.now)}</b>${t.old == null ? '' : `<br><span style="color:${C.muted};">earlier: ${t.fmt(t.old)}</span>`}</td>${t.label ? `<td style="${td}line-height:1.2;">${badge(t)}</td>` : ''}</tr>`).join('')}</table>`;
}
function heat(rate, lo, hi) {
  if (rate == null) return `<span style="color:${C.muted};">too soon</span>`;
  const a = Math.max(0, Math.min(1, (rate - lo) / (hi - lo)));
  const mix = (c) => Math.round(255 - (255 - c) * (0.08 + 0.42 * a));
  return `<span style="display:block;background-color:rgb(${mix(37)},${mix(125)},${mix(224)});padding:6px 5px;">${rate.toFixed(1)}%</span>`;
}

/** Long moves name the old level: the 8-week 'before' column can't show them. */
const oldLevel = (v) => (!v.recent && v.long ? v.longBefore : null);
const longLabel = (v, fmt) => (!v.recent && v.long ? '6 months' : v.word);
/** One row per item of a share table, with its verdict and (for a real recent move) what drove it. */
function shareTrends(site, dim, n, nameOf, pageName) {
  const totals = totalsOf(site[dim]);
  return ranked(site[dim], n).map(([key, series]) => {
    const v = shareVerdict(series, totals);
    if (!v) return null;
    const shares = series.map((x, i) => (totals[i] ? x / totals[i] : 0));
    const raw = v.recent ? (site.why || {})[`${dim}:${key}`] : null; const d = driver(raw, v.recent);
    const one = d && d.kind === 'one-person';
    const early = totals.slice(0, 8).every(Boolean) ? sum(series.slice(0, 8)) / sum(totals.slice(0, 8)) : null; // about 6 months ago
    const t = { name: nameOf(key).replace('Bing, DuckDuckGo, Yahoo', 'Bing and others').replace('ChatGPT and other AI', 'ChatGPT, other AI'), series: shares, fmt: p1, now: v.now, before: v.before, dir: v.dir, recent: v.recent, old: oldLevel(v), label: one ? 'One person' : longLabel(v, p1), one, unchecked: Boolean(v.recent && !raw) };
    const move = `${p1(v.before)} to ${p1(v.now)}`;
    const names = d && d.kind === 'pages' ? d.pages.map((p) => escapeHtml(pageName(p))) : [];
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
    if (one && d.past) t.note = `<b>${escapeHtml(t.name)}</b> ${move}: one person made about ${n0(d.visits)} of the ${n0(d.of)} visits in a usual month before, and ${d.still ? `now makes ${n0(d.still)}` : 'stopped'}. Ignore it.`;
    else if (one) t.note = `<b>${escapeHtml(t.name)}</b> ${move}: one person made ${n0(d.visits)} of the ${n0(d.of)} visits. Ignore it.`;
    else if (v.recent) t.note = `<b>${escapeHtml(t.name)} ${v.recent}:</b> ${move}${raw ? `, ${n0(raw.now)} ${dim === 'sections' ? 'views' : 'visits'} from ${n0(raw.people)} people` : ''}.${list ? ` The biggest ${raw.now >= raw.before ? 'gains' : 'drops'}: ${list}.` : d && d.kind === 'spread' ? ' Spread across many pages.' : d && d.kind === 'total' ? ` Its own count did not move that way; the share did because the rest of the traffic went ${v.recent === 'up' ? 'down' : 'up'}.` : !raw ? ' We could not check what caused it this week, so treat it with care.' : ''}${early != null && v.recent === 'up' && v.now < early * 0.9 ? ` Still below six months ago (${p1(early)}).` : ''}${early != null && v.recent === 'down' && v.now > early * 1.1 ? ` Still above six months ago (${p1(early)}).` : ''}`;
    else if (!v.dir && Math.abs(v.now / v.before - 1) >= 0.15 && sum(series.slice(-4)) >= 200) {
      const p = shares.slice(-12, -4);
      t.wobble = `<b>${escapeHtml(t.name)}</b> ${move}: not a clear change. Single weeks before that ran from ${p1(Math.min(...p))} to ${p1(Math.max(...p))}${early != null ? `, and six months ago it was ${p1(early)}` : ''}.`;
    }
    return t;
  }).filter(Boolean);
}
const notes = (ts) => { const a = ts.flatMap((t) => [t.note, t.wobble]).filter(Boolean); return a.length ? say(a.join('<br>')) : ''; };

/** Is the newest group's 28-day return rate really different from the group before, and from the oldest shown? */
function cohortNote(cs) {
  const a = cs.find((c) => c.k === 1); const b = cs.find((c) => c.k === 2); const old = cs[cs.length - 1];
  if (!a || !b || !a.n || !b.n) return '';
  const real = (x, y) => { const q = (x.b28 + y.b28) / (x.n + y.n); const z = (x.b28 / x.n - y.b28 / y.n) / Math.sqrt(q * (1 - q) * (1 / x.n + 1 / y.n)); return Math.abs(z) >= 3 ? (z > 0 ? 'up' : 'down') : null; };
  const f = (c) => `${((c.b28 / c.n) * 100).toFixed(1)}%`;
  const m = real(a, b); const o = old && old !== b && old.n ? real(a, old) : null;
  return say(`${m ? `<b>The newest group comes back ${m === 'up' ? 'more' : 'less'}</b>: ${f(a)} within 28 days, from ${f(b)} for the group before.` : `<b>No real change on the group before</b>: ${n0(a.b28)} of ${n0(a.n)} came back within 28 days (${f(a)}), against ${n0(b.b28)} of ${n0(b.n)} (${f(b)}).`}${o ? ` Compared with ${range(old.from, old.to)} (${f(old)}) it is really ${o}.` : ''}`);
}

/** A source's error, without the words assertClean looks for: a JavaScript error must not cost the whole layout. */
const why = (e) => escapeHtml(String(e).replace(/\b(NaN|Infinity|undefined|null)\b/g, 'nothing'));

/**
 * Real sign-ups per week from the accounts data ({date: New York day, newAccounts}), lined up with the
 * signed-in weeks. PostHog only knows accounts since October, so its "first seen" can call a member
 * from July new. Null when any week is missing: then "New accounts" makes no claim.
 */
function signupWeeks(aw, daily) {
  const by = Object.fromEntries((daily || []).map((d) => [d.date, d.newAccounts]));
  const out = aw.map((w) => [0, 1, 2, 3, 4, 5, 6].reduce((t, k) => t + by[addDays(w.end, -k)], 0));
  return out.length && out.every((n) => Number.isFinite(n)) ? out : null;
}

/**
 * A change in how visits are counted (analytics-cutovers.js) inside the 6 months shown can look like
 * growth. Google counts its own clicks, untouched by our tracking: if our Google visits per Google
 * click held steady across the change, the growth is real; if not, or unknown, say so.
 */
function trackingNote(site, search, cutovers = require('./analytics-cutovers').CUTOVERS) {
  const c = cutovers.filter((q) => q.date > addDays(site.end, -175) && q.date < addDays(site.end, -7)).pop();
  if (!c) return '';
  const at = site.sourceEnds.findIndex((e) => e >= c.date); // the week it changed in, left out of both sides
  const head = `<b>Is the growth just better counting?</b> Since ${day(c.date)} ad blockers hide fewer visitors from us.`;
  const G = site.sources.Google; const L = search && !search.error && search.long;
  if (!G || !L || L.length !== G.length || L.some((v) => !(v > 0)) || !sum(G.slice(0, at)) || !sum(G.slice(at + 1))) return say(`${head} We could not check that against Google's own numbers this week, so read "over 6 months" with care.`);
  // A week with none of our biggest source is an outage: Google kept counting, so it says nothing about the rate.
  const rate = (a, b) => { const on = G.map((v, i) => i).filter((i) => i >= a && i < b && G[i] > 0); return sum(on.map((i) => G[i])) / sum(on.map((i) => L[i])); };
  const was = rate(0, at); const is = rate(at + 1, G.length); const diff = is / was - 1;
  return say(`${head} ${Math.abs(diff) < 0.1 ? `It made little difference: for every 100 clicks Google counts, we counted ${Math.round(was * 100)} visits before and ${Math.round(is * 100)} since.` : `For every 100 clicks Google counts, we counted ${Math.round(was * 100)} visits before and ${Math.round(is * 100)} since. ${diff > 0 ? 'Part of any rise over 6 months is better counting, not more people.' : 'We now count fewer visits per click, so real growth may be higher than shown.'}`}`);
}

const listOf = (a) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} or ${a[a.length - 1]}` : a[0]);
const avg8 = (a) => sum(a.slice(0, 8)) / 8;
const UNUSUAL = (j) => j && (j.verdict === 'up' || j.verdict === 'down');

/** Lines for "What moved": only series outside their normal weekly range. */
function whatMoved({ site, tickets, search, accountsNew }) {
  const out = []; const names = []; const judged = []; const few = [];
  // Outage weeks (no visits recorded at all) are not low weeks: out of the history, never out of last week.
  const up = (series) => series.filter((v, i) => i === series.length - 1 || site.weeks[site.weeks.length - series.length + i].visits > 0);
  const add = (name, series, fmt = n0, when = 'last week') => {
    const j = judgeSeries(series);
    (j && j.verdict !== 'too-few' ? judged : few).push(name.toLowerCase());
    if (!UNUSUAL(j)) return;
    names.push(`${name.replace(/^(?!Google)./, (c) => c.toLowerCase())} ${j.verdict}`);
    const hist = j.history; const best = hist.length >= 8 && (j.verdict === 'up' ? j.current > Math.max(...hist) : j.current < Math.min(...hist));
    out.push(`<b>${name} ${j.verdict}:</b> ${fmt(j.current)} ${when} against a usual ${fmt(j.mean)}${best ? `, the ${j.verdict === 'up' ? 'highest' : 'lowest'} in ${hist.length + 1} weeks` : ''}.`);
  };
  add('Visitors', up(site.weeks.slice(-9).map((w) => w.visitors)));
  if (tickets && !tickets.error) add('Ticket sales', tickets.weeks);
  for (const [k, l] of SOURCES) if (site.sources[k]) add(`Visits from ${k === 'Direct' ? 'direct' : k === 'Email' ? 'our emails' : k === 'Other search' ? 'Bing and others' : l}`, up(site.sources[k].slice(-9)));
  if (search && !search.error && search.weeks) add('Google search clicks', search.weeks, n0, search.lastFinal === site.end || !search.lastFinal ? 'last week' : `in the 7 days to ${day(search.lastFinal)}`);
  if (accountsNew) add('New accounts', accountsNew);
  return { lines: out, names, judged, few };
}

/**
 * @param x.week {start,end}; x.site gatherSite(); x.tickets, x.search, x.app from weekly-brief-gather
 * @param x.accountTotal number|null; x.pageName path => human name
 */
function buildMondayReport(x) {
  const { week, site, tickets, search, app } = x;
  // A show called "Voyage Into Infinity" is a name, not a hole in the numbers: an invisible break keeps assertClean off it.
  const pageName = (path) => String(x.pageName ? x.pageName(path) : path).replace(/\b(N|I|u|n)(aN|nfinity|ndefined|ull)\b/g, '$1\u200b$2');
  if (!site || site.error) throw new Error(site ? site.error : 'no website data');
  const now = site.roll[site.roll.length - 1]; const prev = site.roll[site.roll.length - 2];
  const ret = (r) => r.stayed + r.wereNew + r.back;
  const W = site.weeks.slice(-9); const last = W[8]; const base = W.slice(0, 8).filter((w) => w.visits > 0); const outs = W.length - 1 - base.length;
  const avg = (k) => sum(base.map((w) => w[k])) / Math.max(1, base.length);
  const s28 = (k, a = W) => [sum(a.slice(5).map((w) => w[k])), sum(a.slice(1, 5).map((w) => w[k]))];
  const [v28, v28b] = s28('visits'); const [p28, p28b] = s28('pages');
  const T = tickets && !tickets.error && tickets.payWeeks && tickets.weeks.length === 9 ? tickets : null;
  const weekLabel = range(week.start, week.end);
  // BRO-10215: without this a Christmas week read as an unexplained 31% drop. Only a holiday inside
  // last week (calendarContext's first line shape), never one in the comparison weeks.
  const holiday = (x.calendar || []).find((l) => l.startsWith('Last week included '));

  // Short box.
  const signups = signupWeeks(site.accountWeeks, x.signups);
  const signups28 = signups ? sum(x.signups.filter((d) => d.date > addDays(week.end, -28) && d.date <= week.end).map((d) => d.newAccounts)) : null;
  const moved = whatMoved({ site, tickets, search, accountsNew: signups && signups.slice(-9) });
  const p = now.visitors / prev.visitors - 1;
  const levelLine = `${n0(now.visitors)} visitors in the last 28 days, ${Math.abs(p) < 0.05 ? 'level with' : `${change(now.visitors, prev.visitors)} on`} the 28 before.`;
  // A page changed lately never gets here as "under": recent-changes.js holds it back until it can be judged.
  const urlName = (u) => escapeHtml(pageName(u.replace(/^https?:\/\/[^/]+/, '')));
  const day1 = (iso) => `${mon(iso.slice(0, 7))} ${Number(iso.slice(8))}`;
  const under = ((search && search.under) || []).filter((r) => r.beyondChance)[0];
  const worth = under ? `rewrite the title Google shows for ${urlName(under.page)}. It got ${n0(under.clicks)} clicks${under.changedOn ? ` since ${day1(under.since)}` : ''} where our other pages at that position would get about ${n0(under.expected)}.${under.changedOn ? ` We last changed it on ${day1(under.changedOn)}, and that was not enough.` : ''}` : null;
  const early = ((search && search.early) || []).slice(0, 3).map((r) => `${urlName(r.page)}: what Google shows changed on ${day1(r.changedOn)}. ${r.judgeOn ? `Too early to judge until about ${day1(r.judgeOn)}.` : 'Too few searches since then to judge.'}`);
  const unsure = ((search && search.unsure) || []).slice(0, 3); // may be weak, but nobody can say it was not just changed
  const unsureOn = unsure.map((r) => r.judgeOn).filter(Boolean).sort()[0];
  if (unsure.length) early.push(`Not judged yet: ${unsure.map((r) => urlName(r.page)).join(', ')}. We have not watched ${unsure.length > 1 ? 'them' : 'it'} long enough to know if ${unsure.length > 1 ? 'they' : 'it'} just changed${unsureOn ? `. Fair from about ${day1(unsureOn)}` : ''}.`);

  // Charts.
  const partial = addDays(week.end, 1).slice(0, 7) === week.end.slice(0, 7); // the month is not over
  const thisMonth = week.end.slice(0, 7);
  const months = site.months.filter((m) => m.month > '2026-03' && m.month <= thisMonth).slice(-9);
  const mLabels = months.map((m, i) => mon(m.month) + (partial && i === months.length - 1 ? '*' : ''));
  const mNote = partial ? ` (*${mon(thisMonth)} 1–${Number(week.end.slice(8))} only)` : '';
  const grp = (ks) => site.sourceEnds.map((_, i) => sum(ks.map((k) => (site.sources[k] || [])[i] || 0)));
  const aw = site.accountWeeks.map((w, i) => (signups ? { ...w, signups: signups[i], returning: Math.max(0, w.returning + w.fresh - signups[i]) } : w));
  const charts = {
    visitors: { height: 150, alt: 'Visitors by month', config: barChart(mLabels, months.map((m) => Math.round(m.visitors / 100) / 10), C.blue, '#9cc3f1', partial) },
    sources: { height: 210, alt: 'Visits each week by source', config: { type: 'bar', data: { labels: site.sourceEnds.map(day), datasets: [set('Google', grp(['Google']), C.blue), set('Direct', grp(['Direct']), C.orange), set('Other search', grp(['Other search']), C.green), set('Social, email, links', grp(['Social', 'Email', 'AI', 'Other sites']), C.amber)] }, options: { legend, scales: { xAxes: [flat({ ...axis(true, { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 }), categoryPercentage: 0.95 })], yAxes: [axis(true, { maxTicksLimit: 5 })] } } } },
    returning: { height: 210, alt: 'Returning visitors: stayed, back after a gap, were new last time, and lost', config: { type: 'bar', data: { labels: site.roll.map((r) => day(r.end)), datasets: [set('Stayed', site.roll.map((r) => r.stayed), C.green), set('Back after a gap', site.roll.map((r) => r.back), C.orange), set('Were new last time', site.roll.map((r) => r.wereNew), C.blue), set('Lost', site.roll.map((r) => r.stayed - r.before), C.grey)] }, options: { legend, scales: { xAxes: [flat(axis(true, { maxRotation: 0 }))], yAxes: [axis(true, { maxTicksLimit: 6 })] } } } },
    accounts: { height: 170, alt: signups ? 'Signed-in people each week, returning and new' : 'Signed-in people each week', config: { type: 'line', data: { labels: aw.map((w) => day(w.end)), datasets: signups ? [line('Returning accounts', aw.map((w) => w.returning), C.green), line('New accounts', aw.map((w) => w.signups), C.blue)] : [line('Active accounts', aw.map((w) => w.returning + w.fresh), C.green)] }, options: { legend, scales: { xAxes: [flat(axis(false, { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 }))], yAxes: [axis(false, { maxTicksLimit: 5, min: 0 })] } } } },
  };
  // The sender submits every item in charts to an outside renderer.
  // The successful, complete Impact history has keys only for months
  // containing an order. A missing map still means unavailable.
  const commission = m => T.months && typeof T.months === 'object' && !Array.isArray(T.months)
    ? (Object.hasOwn(T.months, m.month) ? T.months[m.month] : 0) : null;
  const localCommission = T ? moneyBars(mLabels, [['Commission', months.map(commission)]]) : '';

  // Trends: is it moving, and is the move bigger than normal week-to-week wobble?
  const nameOf = pageName;
  const srcName = Object.fromEntries(SOURCES);
  const tr = {
    sources: shareTrends(site, 'sources', SHOWN.sources, (k) => srcName[k] || k, nameOf),
    countries: shareTrends(site, 'countries', SHOWN.countries, country, nameOf),
    devices: shareTrends(site, 'devices', SHOWN.devices, (k) => k, nameOf),
    sections: shareTrends(site, 'sections', SHOWN.sections, (k) => k, nameOf),
  };
  const level = (name, series, fmt, opts) => { const v = series && levelVerdict(series, opts); return v ? { name, series, fmt, now: v.now, before: v.before, dir: v.dir, recent: v.recent, longBefore: v.longBefore, old: oldLevel(v), label: longLabel(v, fmt) } : null; };
  const all = site.weeks; const L = T && T.long;
  tr.levels = [
    level('Visitors', all.map((w) => w.visitors), n0), level('Visits', all.map((w) => w.visits), n0), level('Page views', all.map((w) => w.pages), n0),
    level('Pages per visit', all.map((w) => (w.visits ? w.pages / w.visits : NaN)), (v) => v.toFixed(1), { rate: true }),
    level('Returning visitors', all.map((w) => w.returning), n0),
    search && !search.error && search.long && search.long.some((v) => v > 0) ? level('Google search clicks', search.long, n0) : null,
    L ? level('Ticket sales', L.sales, n0) : null, L ? level('Commission', L.pay, usd, { rate: true, basis: L.sales }) : null,
  ].filter(Boolean);
  const shifts = [
    ...tr.levels.filter((t) => t.recent).map((t) => `<b>${t.name} ${t.recent === 'up' ? 'up' : 'down'}:</b> ${t.fmt(t.before)} to ${t.fmt(t.now)} a week.`),
    ...['sources', 'countries', 'devices', 'sections'].flatMap((k) => tr[k].filter((t) => t.recent && !t.one && !t.unchecked).map((t) => t.note)),
  ];

  // "Level with the 28 before" next to a table of 6-month rises: say how both are true.
  const vis = tr.levels.find((t) => t.name === 'Visitors');
  const climb = vis && !vis.recent && vis.dir ? ` The bigger picture: a typical week has gone from ${n0(vis.longBefore)} to ${n0(vis.now)} visitors over 6 months. The last 4 weeks are within the normal range of the 8 before. We have no earlier year to compare with, so some of that may be the season.` : '';

  const unproven = ['sources', 'countries', 'devices', 'sections'].some((k) => tr[k].some((t) => t.recent));

  // Tables.
  const kpi = [
    ['Visitors', last.visitors, avg('visitors'), now.visitors, prev.visitors, n0],
    ['Visits', last.visits, avg('visits'), v28, v28b, n0],
    ['Page views', last.pages, avg('pages'), p28, p28b, n0],
    ['Pages/visit', last.pages / last.visits, avg('pages') / avg('visits'), p28 / v28, p28b / v28b, (v) => (Number.isFinite(v) ? v.toFixed(1) : '–')],
  ];
  if (T) {
    const f = (a) => [a[8], sum(a.slice(0, 8)) / 8, sum(a.slice(5)), sum(a.slice(1, 5))];
    const [, , c28, b28] = f(T.weeks); const small = Math.min(c28, b28) < MIN; // a few sales: the old number, not a percentage
    kpi.push(['Ticket sales', ...f(T.weeks), n0, small], ['Commission', ...f(T.payWeeks), usd, small]);
  }
  const src = SOURCES.filter(([k]) => site.sources[k]).map(([k, l]) => {
    const a = sum(site.sources[k].slice(-4)); const b = sum(site.sources[k].slice(-8, -4)); const cb = site.comeback[k];
    return [l, n0(a), share(a / v28), countChange(a, b), cb && cb.n >= 200 ? pct(cb.k / cb.n) : '–'];
  });
  const gained = (r) => (r.wereNew + r.back) / Math.max(1, r.before - r.stayed);
  const stay = (r) => (r.before ? r.stayed / r.before : 0);
  const stayDiff = Math.round((stay(now) - stay(prev)) * 100);
  const g = search && !search.error && search.weeks ? judgeSeries(search.weeks) : null;
  const gs = g && search.demand ? searchShare(search.weeks, search.demand, search.labels) : null;
  const A = site.account28;

  const html = (img) => {
    const pic = (k) => (img[k] ? `<img src="cid:${img[k]}" alt="${escapeHtml(charts[k].alt)}" width="420" style="display:block;width:100%;max-width:560px;height:auto;margin:6px 0 2px;">` : '');
    let h = `<div style="color:#4b5563;font-size:14px;">Broadway Scorecard · your Monday report</div><h1 style="font-size:20px;margin:0 0 10px;">Week of ${weekLabel}</h1>`;
    h += say(`<b>Last week</b><br>${moved.lines.length ? moved.lines.join('<br>') : `No unusual swing in ${listOf(['visitors', 'the main sources', ...['ticket sales', 'new accounts'].filter((k) => moved.judged.includes(k))])}.`}${moved.few.includes('ticket sales') && T ? `<br>Ticket sales: ${n0(T.weeks[8])}, ${n0(avg8(T.weeks))} in a usual week. Too few to judge.` : ''}${holiday ? `<br>${escapeHtml(holiday)}` : ''}<br>${levelLine}${climb}<br><b>Past 4 weeks, changes that look real</b><br>${shifts.length ? shifts.map((t) => `• ${t}`).join('<br>') : unproven ? 'Something moved, but nothing we could show is real: see the notes under the tables.' : 'None. Everything stayed within its normal movement.'}${worth ? `<br><b>Most worth doing:</b> ${worth}` : ''}${early.length ? `<br><b>${unsure.length ? 'Google pages to wait on' : 'Already changed'}</b><br>${early.map((t) => `• ${t}`).join('<br>')}` : ''}`);
    h += part('The website');
    h += table(['', 'Last week', '8-week average', 'Last 28 days', 'vs 28 days before'], kpi.map(([l, a, b, c, d, f, small]) => [l, `<b>${f(a)}</b>`, f(b), `<b>${f(c)}</b>`, small ? `was ${f(d)}` : change(c, d)]));
    h += sub('These are plain differences. The next table says which ones are bigger than normal ups and downs.', 'margin-top:6px;');
    if (outs) h += say(`<b>Tracking was down for ${outs === 1 ? 'a week' : `${outs} weeks`}</b> in this period: left out of the 8-week average, but the 28-day totals are missing those visits.`);
    if (!T) h += sub(`Ticket sales did not load this week${tickets && tickets.error ? ` (${why(tickets.error)})` : ''}.`);
    h += sec('Trends, in a typical week', 'Before is the 8 weeks before, now is the last 4 (blue). ▲ or ▼ 6 months: a real move from the earlier level, 2 to 6 months ago.') + trendTable(tr.levels) + trackingNote(site, search);
    h += sub(`Visitors by month, in thousands${mNote}`, 'margin-top:14px;') + pic('visitors');
    h += sec('Where visits come from', 'Visits each week') + pic('sources') + sub('Last 28 days, against the 28 days before', 'margin-top:12px;');
    h += table(['', 'Visits', 'Share', 'Change', 'Come back*'], src);
    h += sub(`*New visitors from ${day(site.comebackFrom)} to ${day(site.comebackTo)} who returned within 28 days. Email readers already knew us.`, 'margin-top:6px;');
    h += sub('Each source as a share of visits', 'margin-top:14px;') + trendTable(tr.sources) + notes(tr.sources);
    if (g) h += say(`<b>Clicks from Google search:</b> ${n0(g.current)} in the 7 days to ${day(search.lastFinal)}, usual about ${n0(g.mean)}.${gs && gs.verdict !== 'too-few' ? ` Set against how much people search for Broadway, that is ${gs.verdict === 'normal' ? 'about usual' : gs.verdict === 'down' ? 'below usual' : 'above usual'}.` : ''}`);
    else if (search && search.error) h += sub(`Google search clicks did not load this week (${why(search.error)}).`);
    if (T) h += sec('Ticket commission', `By month, in dollars${mNote}`) + localCommission;
    if (T && v28 && v28b) h += say(`<b>${usd((sum(T.payWeeks.slice(5)) / v28) * 1000)} for every 1,000 visits</b> in the last 28 days, from ${usd((sum(T.payWeeks.slice(1, 5)) / v28b) * 1000)} in the 28 before.`);
    h += sec('What they read', 'Each part of the site as a share of page views') + trendTable(tr.sections) + notes(tr.sections);
    h += sub('Top pages: views in 28 days, last 12 weeks in the bars', 'margin-top:14px;') + trendTable(site.pages.map((q) => ({ name: nameOf(q.path), series: q.weeks, fmt: n0, now: q.now, before: q.before })), ['', '12 weeks', 'Before → now']);
    h += sub('Single pages carry no verdict: most are shows, and a show page jumping at its opening and settling after is normal. The home page, lists and West End pages are judged in the table above.', 'margin-top:6px;');
    h += sec('Where they are', 'Each country as a share of visits') + trendTable(tr.countries) + notes(tr.countries);
    h += sec('What they use', 'Each device as a share of visits') + trendTable(tr.devices) + notes(tr.devices);

    h += part('The people') + sub('Last 28 days, against the 28 days before');
    h += cards([[n0(ret(now)), `returning visitors, ${change(ret(now), ret(prev))}`], [n0(now.fresh), `new visitors, ${change(now.fresh, prev.fresh)}`], [pct(now.multi / Math.max(1, ret(now))), 'of returning came on 2 or more days']]);
    h += sec('Why returning visitors moved') + table(null, [['Returning before', n0(now.before)], [`${swatch(C.grey)}Lost: no visit this time`, `−${n0(now.before - now.stayed)}`], [`${swatch(C.blue)}Were new last time, came back`, `+${n0(now.wereNew)}`], [`${swatch(C.orange)}Back after a longer gap`, `+${n0(now.back)}`], ['Returning now', n0(ret(now))]], { totalLast: true });
    h += pic('returning') + say(`<b>${gained(now).toFixed(1)} gained for each 1 lost</b>, ${gained(prev).toFixed(1)} in the 28 days before. ${pct(stay(now))} stayed${Math.abs(stayDiff) <= 2 ? ', about the same as before' : `, from ${pct(stay(prev))}`}.`);
    h += sec('Do new visitors come back?', 'Share who returned, by when they first came') + table(['First visit', 'In 7 days', 'In 28 days', 'Days 29–56'], site.cohorts.map((c) => [range(c.from, c.to), heat((c.b7 / c.n) * 100, 3, 7), heat((c.b28 / c.n) * 100, 4, 10), heat(c.k > 1 ? (c.b56 / c.n) * 100 : null, 0, 4)])) + cohortNote(site.cohorts);
    if (A && aw.length) {
      const lw = site.accountWeeks[site.accountWeeks.length - 1];
      h += sec('Accounts', x.accountTotal ? `${n0(x.accountTotal)} people have signed up` : '') + cards([[n0(A.perDay), 'active a day'], [n0(lw.fresh + lw.returning), 'last week'], [n0(A.now), `in 28 days, from ${n0(A.before)}`], [pct(A.perDay / Math.max(1, A.now)), 'come on a typical day']]);
      h += sub('Active each week', 'margin-top:12px;') + pic('accounts') + say(`<b>${n0(A.kept)} of ${n0(A.before)}</b> accounts active in the 28 days before are still here (${pct(A.kept / Math.max(1, A.before))}). ${n0(A.before - A.kept)} were lost, ${n0(A.fresh + A.back)} others came in${signups28 == null ? '. Sign-up numbers did not load this week' : `, counting new sign-ups (${n0(signups28)} in that time)`}.`);
    }
    if (app) {
      h += sec('iPhone app', app.error ? '' : 'Last week');
      if (app.error) h += sub(`App numbers did not load (${why(app.error)}).`);
      else h += cards([[n0(app.newUsers || 0), 'new users'], [n0(Math.max(0, (app.users || 0) - (app.newUsers || 0))), 'returning'], [app.downloads == null ? '–' : n0(app.downloads), app.downloads == null ? 'downloads did not load' : 'downloads so far']]) + sub(`${(app.users || 0) < 20 ? 'Too few to judge yet. ' : ''}App users are not in the website numbers.`, 'margin-top:6px;');
    }
    return h;
  };
  const foot = `<div style="color:${C.muted};font-size:14px;margin-top:20px;border-top:1px solid ${C.line};padding-top:10px;"><b>How we count</b><br>• A visitor is a browser that showed a sign of a person: a second page, a tap, or leaving the page normally. Silent one-page hits, mostly bots, are left out.<br>• A new phone, or Safari after a week away, can look new, so returning is a minimum.<br>• A change counts as real when it is at least 3 times what normal week-to-week movement would produce, and at least 10%. "Now" is the last 4 weeks and "before" is the 8 weeks earlier; "over 6 months" is the last 8 weeks against the 18 before.<br>• We have under a year of data, so we can't yet tell a holiday season effect from growth.<br>• Social posts have their own weekly email. The full report on every page is attached.</div>`;
  const subject = `Your week, ${weekLabel}: ${n0(last.visitors)} visitors${moved.names.length ? `, ${moved.names.slice(0, 2).join(', ')}` : ''}`;
  return { subject, weekLabel, moved: moved.lines, level: levelLine, shifts, trends: tr, worth, early, charts, html, foot };
}

/** Final guard: a hole in the data must send the older layout, never "NaN visitors". */
function assertClean(html) {
  const text = html.replace(/<[^>]+>/g, ' ');
  const bad = text.match(/\b(NaN|Infinity|undefined|null)\b/);
  if (bad) throw new Error(`the email text contains "${bad[0]}"`);
  return html;
}
const wrap = (inner) => `<div style="font-family:${FONT};font-size:15px;line-height:1.45;color:${C.ink};max-width:600px;">${inner}</div>`;

module.exports = { trackingNote, buildMondayReport, whatMoved, change, countChange, assertClean, wrap };
