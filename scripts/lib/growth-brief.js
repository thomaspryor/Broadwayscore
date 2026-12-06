'use strict';
/**
 * growth-brief.js (BRO-8688): the pure half of scripts/weekly-growth-brief.js.
 * No I/O here (CLAUDE.md rule 15): the script fetches, this ranks, explains and
 * renders. The brief compares the last full Mon-Sun week with the mean of the
 * four weeks before it, ranks the biggest movements, attaches possible causes
 * from data we already hold (shows.json dates, commit subjects) and says
 * "cause unknown" otherwise. Prose is templated, never model-written.
 */

const DAY = 86400000;
const MAX_PROSE_WORDS = 250;

const addDays = (iso, n) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(Date.parse(iso)); const w = d.getUTCDay() || 7; return addDays(iso, -(w - 1)); };

/** Last full UTC Mon-Sun week before `now`, plus the four weeks before it. */
function lastFullWeek(now = new Date()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const start = addDays(mondayOf(today), -7);
  const weeks = [-28, -21, -14, -7, 0].map((n) => addDays(start, n));
  return { start, end: addDays(start, 6), baselineStart: weeks[0], baselineEnd: addDays(start, -1), weeks, current: start };
}

/** Rows of { date, key, sessions } -> { key: { weekStart: total } } (UTC Monday weeks). */
function weeklyByKey(rows, valueField = 'sessions') {
  const out = {};
  for (const r of rows || []) {
    const w = mondayOf(r.date);
    (out[r.key] = out[r.key] || {})[w] = ((out[r.key] || {})[w] || 0) + (Number(r[valueField]) || 0);
  }
  return out;
}

/** series ({key:{week:total}}) -> items for rankMovements. */
function itemsFromSeries(series, win, { section, label = (k) => k, include = () => true } = {}) {
  const baseWeeks = win.weeks.slice(0, 4);
  const items = [];
  for (const [key, byWeek] of Object.entries(series)) {
    if (!include(key)) continue;
    const current = byWeek[win.current] || 0;
    const baseline = baseWeeks.reduce((t, w) => t + (byWeek[w] || 0), 0) / baseWeeks.length;
    items.push({ section, key, label: label(key), current, baseline });
  }
  return items;
}

/**
 * Rank by absolute change vs baseline. `minVolume` drops tiny sources (either
 * side); a baseline under minVolume/3 is flagged `isNew` and keeps pct null so
 * a source that appeared this week is "new", never "up infinity percent".
 */
function rankMovements(items, { minVolume = 30, topN = 5 } = {}) {
  return items
    .filter((m) => Math.max(m.current, m.baseline) >= minVolume)
    .map((m) => {
      const delta = m.current - m.baseline;
      const isNew = m.baseline < minVolume / 3;
      return { ...m, delta, isNew, pct: isNew || m.baseline === 0 ? null : Math.round((delta / m.baseline) * 100) };
    })
    .filter((m) => m.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, topN);
}

/**
 * Possible causes from evidence we hold. Wording is "possible link", never
 * "caused by". evidence: { shows: Map(slug -> show), commits: [{date, subject}] }.
 * A page movement matches its show's opening/closing date inside the window
 * (three days of slack before it for previews and press). Commits match only
 * when their subject names the page's show slug or title, or (for search
 * movements) is about indexing. Anything else is "cause unknown".
 */
function attachCauses(m, win, { shows = new Map(), commits = [] } = {}) {
  const causes = [];
  const slugMatch = String(m.key).match(/^\/(?:show|opera)\/([^/?#]+)/);
  const show = slugMatch ? shows.get(slugMatch[1]) : null;
  const from = addDays(win.start, -3);
  if (show) {
    if (show.openingDate && show.openingDate >= from && show.openingDate <= win.end) causes.push(`possible link: ${show.title} opened on ${show.openingDate}`);
    if (show.closingDate && show.closingDate >= from && show.closingDate <= win.end) causes.push(`possible link: ${show.title} closed on ${show.closingDate}`);
  }
  const words = show ? [slugMatch[1], String(show.title || '').toLowerCase()].filter((w) => w.length >= 6) : [];
  const seo = m.section === 'search';
  for (const c of commits) {
    if (c.date < win.start || c.date > win.end) continue;
    const s = String(c.subject || '').toLowerCase();
    const named = words.some((w) => w && s.includes(w));
    const indexing = seo && /\b(sitemap|robots|noindex|canonical|redirect|indexing|seo)\b/.test(s);
    if (named || indexing) causes.push(`possible link: change on ${c.date} ("${String(c.subject).slice(0, 80)}")`);
    if (causes.length >= 3) break;
  }
  return causes;
}

// ---- Explain layer (BRO-8715): say WHY with evidence we hold, in plain sentences. ----

const nthWeekday = (year, month, weekday, n) => { // month 0-11, weekday 0=Sun; n-th occurrence
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return new Date(Date.UTC(year, month, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7)).toISOString().slice(0, 10);
};

/** Calendar facts that move Broadway traffic. Returns [{date,name,note}] falling in [from,to]. */
function calendarEvents(from, to) {
  const y0 = Number(from.slice(0, 4)); const out = [];
  for (const y of [y0, y0 + 1]) {
    const thanks = nthWeekday(y, 10, 4, 4);
    out.push({ date: thanks, name: 'Thanksgiving', note: 'holiday weeks usually run differently from ordinary weeks (travel, shopping, family plans)' });
    out.push({ date: `${y}-12-25`, name: 'Christmas', note: 'holiday weeks swing both ways: fewer people plan ahead, more visitors look for shows' });
    out.push({ date: `${y}-01-01`, name: 'New Year', note: 'holiday weeks swing both ways: fewer people plan ahead, more visitors look for shows' });
    out.push({ date: `${y}-12-31`, name: 'New Year', note: 'holiday weeks swing both ways: fewer people plan ahead, more visitors look for shows' });
    out.push({ date: nthWeekday(y, 8, 1, 1), name: 'Labor Day', note: 'a holiday weekend usually softens traffic' });
    out.push({ date: `${y}-07-04`, name: 'July 4th', note: 'a holiday weekend usually softens traffic' });
    out.push({ date: new Date(Date.UTC(y, 4, 31 - ((new Date(Date.UTC(y, 4, 31)).getUTCDay() + 6) % 7))).toISOString().slice(0, 10), name: 'Memorial Day', note: 'a holiday weekend usually softens traffic' });
  }
  return out.filter((e) => e.date >= from && e.date <= to);
}

/** One line when the last week or the baseline weeks held a holiday. */
function calendarContext(win) {
  const inWeek = calendarEvents(win.start, win.end);
  const inBase = calendarEvents(win.baselineStart, win.baselineEnd);
  const parts = [];
  if (inWeek.length) parts.push(`Last week included ${[...new Set(inWeek.map((e) => e.name))].join(' and ')}: ${inWeek[0].note}. A dip this week may be calendar, not the site.`);
  if (inBase.length && !inWeek.length) parts.push(`The comparison weeks included ${[...new Set(inBase.map((e) => e.name))].join(' and ')}, which can make a normal week look like growth.`);
  return parts;
}

/**
 * Is a drop (or gain) in outside-referred landing pages spread out or driven by a few pages?
 * pageItems: itemsFromSeries items for section 'page'. Returns a sentence or null.
 */
function concentration(pageItems, { pageLabel = (m) => m.label.replace(/^Page: /, '') } = {}) {
  const items = (pageItems || []).filter((m) => m.baseline >= 10 || m.current >= 10);
  const total = items.reduce((t, m) => t + (m.current - m.baseline), 0);
  if (Math.abs(total) < 100) return null;
  const sign = total < 0 ? -1 : 1;
  const same = items.filter((m) => Math.sign(m.current - m.baseline) === sign).sort((a, b) => Math.abs(b.current - b.baseline) - Math.abs(a.current - a.baseline));
  const sameSum = same.reduce((t, m) => t + Math.abs(m.current - m.baseline), 0);
  const top = same.slice(0, 3);
  const share = sameSum ? Math.round((top.reduce((t, m) => t + Math.abs(m.current - m.baseline), 0) / sameSum) * 100) : 0;
  const dir = sign < 0 ? 'loss' : 'gain';
  const names = top.map((m) => pageLabel(m)).join(', ');
  if (share >= 50) return `The ${dir} in visits landing on pages is concentrated: ${names} account for ${share}% of the ${dir} across pages that moved that way. Check those pages first.`;
  return `The ${dir} in visits landing on pages is spread across ${same.length} pages (the top three, ${names}, are only ${share}% of the ${dir} across pages that moved that way), which points to something site-wide or seasonal, not one page.`;
}

/** Search Console totals ({clicks,impressions,position}) this week vs weekly baseline -> demand-or-ranking sentence. */
function searchDiagnosis(t) {
  if (!t || !t.current || !t.baseline || !t.baseline.impressions) return null;
  const c = t.current; const b = t.baseline;
  const pct = (x, y) => (y ? Math.round(((x - y) / y) * 100) : null);
  const imp = pct(c.impressions, b.impressions); const clk = pct(c.clicks, b.clicks);
  const chg = (v) => (v === null ? 'new, no clicks in the comparison weeks' : `${v >= 0 ? 'up' : 'down'} ${Math.abs(v)}%`);
  const pos = c.position - b.position; // higher number = lower ranking
  const ctrC = c.impressions ? (c.clicks / c.impressions) * 100 : 0; const ctrB = (b.clicks / b.impressions) * 100;
  const facts = `Google showed the site ${fmtN(c.impressions)} times (${chg(imp)}), got ${fmtN(c.clicks)} clicks (${chg(clk)}), average position ${c.position.toFixed(1)} vs ${b.position.toFixed(1)}${t.window ? `, search data for ${t.window}` : ''}.`;
  let verdict;
  if (clk !== null && Math.abs(clk) < 8 && Math.abs(imp) < 8) verdict = 'Search itself was steady.';
  else if (imp <= -8 && Math.abs(pos) < 1) verdict = 'Fewer people searched for what we rank for while rankings held, so this looks like lower demand, not a ranking problem.';
  else if (pos >= 1) verdict = 'Our average ranking slipped, so part of this is Google ranking us lower.';
  else if (imp >= 8 && clk !== null && clk < 0) verdict = `People saw us more but clicked less (click rate ${ctrC.toFixed(1)}% vs ${ctrB.toFixed(1)}%), so titles or snippets are the place to look.`;
  else if (clk === null || clk >= 8) verdict = 'More search clicks than usual.';
  else verdict = 'Rankings held, so the change looks driven by how many people searched.';
  return `${facts} ${verdict}`;
}

const fmtN = (n) => Math.round(n).toLocaleString('en-US');
const fmtUsd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;

function describe(m) {
  const money = m.unit === 'usd';
  const f = money ? fmtUsd : fmtN;
  const dir = m.delta > 0 ? 'up' : 'down';
  const change = m.isNew ? 'new this week' : `${dir} ${Math.abs(m.pct)}%`;
  return `${m.label}: ${f(m.current)} vs ${f(m.baseline)} a typical week (${change}).${m.causes && m.causes.length ? ` ${m.causes.join('; ')}.` : ''}`;
}

/**
 * Sources: { posthog, affiliate, gsc } each { ok, reason, windowLabel }.
 * PostHog sessions are the core source: without it there is no brief.
 * Affiliate and GSC missing -> "Partial". Both missing -> no brief either, the
 * email would be a traffic report with nothing explained.
 */
function completeness(sources) {
  const missing = Object.entries(sources).filter(([, s]) => !s || !s.ok || s.reason).map(([k, s]) => `${k}: ${(s && s.reason) || 'not run'}`);
  const core = sources.posthog && sources.posthog.ok;
  const secondary = ['affiliate', 'gsc'].filter((k) => sources[k] && sources[k].ok).length;
  return { canSend: Boolean(core && secondary >= 1), partial: missing.length > 0, missing };
}

function unexplainedLine(n, total, holiday = false) {
  if (!n) return '';
  if (holiday === 'baseline') return `${n === total ? 'None' : n} of these ${n === total ? 'tie' : 'have no link'} to a show opening or closing or a site change. The comparison weeks included a holiday, which may explain part of the gap, so wait for next week before reading anything into them.`;
  if (holiday) return `${n === total ? 'None' : n} of these ${n === total ? 'tie' : 'have no link'} to a show date or a site change. The holiday is the most likely reason, so wait for next week before reading anything into them.`;
  if (n === total) return 'None of these tie to a show opening or closing, a site change, or the calendar, so treat them as ordinary week-to-week variation unless they repeat next week.';
  return `${n} of these have no link to a show date, a site change or the calendar, so treat them as ordinary variation unless they repeat.`;
}

function countWords(s) { return String(s).trim().split(/\s+/).filter(Boolean).length; }

/**
 * Markdown body (the shape traffic-report-email.buildHtml renders). Prose is
 * capped at MAX_PROSE_WORDS by dropping the lowest-ranked movements first.
 * movements: ranked items with .causes. sections: { posthog, affiliate, gsc } status.
 */
function buildBrief({ win, movements, sources, totals = {}, explain = [], holiday = false }) {
  const label = `${win.start} to ${win.end}`;
  const status = completeness(sources);
  const title = `# Weekly growth brief, ${label}`;
  const intro = totals.sessions != null
    ? `**In short.** The site had ${fmtN(totals.sessions)} visits last week, ${totals.sessionsPct == null ? 'with no baseline to compare' : (totals.sessionsPct === 0 ? 'about the same as' : `${Math.abs(totals.sessionsPct)}% ${totals.sessionsPct > 0 ? 'more' : 'fewer'} than`) + ' a typical week'}.`
    : '**In short.** Visit totals were not available this week.';
  const notes = [];
  if (status.missing.length) notes.push(`Not included this week: ${status.missing.join('; ')}.`);
  const dated = Object.entries(sources).filter(([, s]) => s && s.ok && s.windowLabel).map(([k, s]) => `${k} ${s.windowLabel}`);
  if (dated.length) notes.push(`Dates covered: ${dated.join('; ')}.`);

  let kept = movements.slice();
  let lines;
  let words;
  let unexplained = 0;
  do {
    lines = kept.map((m) => `- ${describe(m)}`);
    unexplained = kept.filter((m) => !m.causes || !m.causes.length).length;
    words = countWords([intro, ...explain, ...lines, unexplainedLine(unexplained, kept.length, holiday), ...notes].join(' '));
    if (words <= MAX_PROSE_WORDS || kept.length <= 1) break;
    kept = kept.slice(0, -1);
  } while (true);

  const why = explain.length ? ['## What probably explains it', '', ...explain.map((e) => `- ${e}`), ''] : [];
  const gap = unexplainedLine(unexplained, kept.length, holiday);
  const body = [title, '', intro, '', ...why, '## What moved', '', lines.length ? lines.join('\n') : 'Nothing moved enough to report.', ...(gap ? ['', gap] : []), '', ...notes.map((n) => `_${n}_`)].join('\n');
  const subject = `${status.partial ? 'Partial: ' : ''}Weekly growth brief, ${label}${totals.sessions != null ? `: ${fmtN(totals.sessions)} visits` : ''}`;
  return { subject, markdown: body, words, shown: kept.length, canSend: status.canSend, missing: status.missing };
}

/** Three Chart.js configs (rendered to PNG by QuickChart): weekly visits, top movers, affiliate or search. */
function chartConfigs({ win, weeklyTotals, movements, secondary }) {
  const charts = {};
  if (weeklyTotals && weeklyTotals.length) {
    charts.weekly = {
      type: 'bar',
      data: { labels: weeklyTotals.map((w) => w.week.slice(5)), datasets: [{ label: 'Visits per week', data: weeklyTotals.map((w) => Math.round(w.value)), backgroundColor: weeklyTotals.map((w) => (w.week === win.current ? '#2563eb' : '#cbd5e1')) }] },
      options: { plugins: { legend: { display: false }, title: { display: true, text: 'Visits per week (blue = last full week)' } } },
    };
  }
  const visit = movements.filter((m) => !m.unit);
  if (visit.length) {
    charts.movers = {
      type: 'bar',
      data: { labels: visit.map((m) => String(m.label).slice(0, 28)), datasets: [{ label: 'Change vs typical week', data: visit.map((m) => Math.round(m.delta)), backgroundColor: visit.map((m) => (m.delta >= 0 ? '#047857' : '#b91c1c')) }] },
      options: { indexAxis: 'y', plugins: { legend: { display: false }, title: { display: true, text: 'Biggest movers (visits vs typical week)' } } },
    };
  }
  if (secondary && secondary.labels && secondary.labels.length) {
    charts.secondary = {
      type: 'line',
      data: { labels: secondary.labels, datasets: [{ label: secondary.title, data: secondary.values, borderColor: '#2563eb', fill: false }] },
      options: { plugins: { legend: { display: false }, title: { display: true, text: secondary.title } } },
    };
  }
  return charts;
}

const CHART_META = { weekly: ['growth-weekly', 'Visits per week'], movers: ['growth-movers', 'Biggest movers'], secondary: ['growth-secondary', 'Second trend'] };

module.exports = { lastFullWeek, weeklyByKey, itemsFromSeries, rankMovements, attachCauses, calendarContext, calendarEvents, unexplainedLine, concentration, searchDiagnosis, completeness, buildBrief, chartConfigs, countWords, addDays, mondayOf, MAX_PROSE_WORDS, CHART_META };

/** Search Console rows ({keys:[page], clicks, impressions}) -> items; baseline is per-week mean. */
function gscItems(thisRows, baseRows, { baseWeeks = 4, pathOf = (u) => u } = {}) {
  const total = (rows, f) => { const o = {}; for (const r of rows || []) { const k = pathOf(r.keys[0]); o[k] = (o[k] || 0) + (r[f] || 0); } return o; };
  const out = [];
  for (const field of ['clicks', 'impressions']) {
    const cur = total(thisRows, field);
    const base = total(baseRows, field);
    for (const k of new Set([...Object.keys(cur), ...Object.keys(base)])) {
      out.push({ section: 'search', unit: field, key: k, label: `Search ${field}, ${k}`, current: cur[k] || 0, baseline: (base[k] || 0) / baseWeeks });
    }
  }
  return out;
}
module.exports.gscItems = gscItems;
