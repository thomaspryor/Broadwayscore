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
  return causes.length ? causes : ['cause unknown'];
}

const fmtN = (n) => Math.round(n).toLocaleString('en-US');
const fmtUsd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;

function describe(m) {
  const money = m.unit === 'usd';
  const f = money ? fmtUsd : fmtN;
  const dir = m.delta > 0 ? 'up' : 'down';
  const change = m.isNew ? 'new this week' : `${dir} ${Math.abs(m.pct)}%`;
  return `${m.label}: ${f(m.current)} vs ${f(m.baseline)} a typical week (${change}). ${m.causes.join('; ')}.`;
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

function countWords(s) { return String(s).trim().split(/\s+/).filter(Boolean).length; }

/**
 * Markdown body (the shape traffic-report-email.buildHtml renders). Prose is
 * capped at MAX_PROSE_WORDS by dropping the lowest-ranked movements first.
 * movements: ranked items with .causes. sections: { posthog, affiliate, gsc } status.
 */
function buildBrief({ win, movements, sources, totals = {} }) {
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
  do {
    lines = kept.map((m) => `- ${describe(m)}`);
    words = countWords([intro, ...lines, ...notes].join(' '));
    if (words <= MAX_PROSE_WORDS || kept.length <= 1) break;
    kept = kept.slice(0, -1);
  } while (true);

  const body = [title, '', intro, '', '## What moved', '', lines.length ? lines.join('\n') : 'Nothing moved enough to report.', '', ...notes.map((n) => `_${n}_`)].join('\n');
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

module.exports = { lastFullWeek, weeklyByKey, itemsFromSeries, rankMovements, attachCauses, completeness, buildBrief, chartConfigs, countWords, addDays, mondayOf, MAX_PROSE_WORDS, CHART_META };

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
