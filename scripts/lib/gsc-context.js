// Pure helpers for reading Search Console in context (BRO-9736): week buckets,
// same-week-last-year, query/page movers, branded vs not. No network here;
// scripts/gsc-search-context.js does the fetching.
'use strict';

const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (iso) => { const d = new Date(`${iso}T00:00:00Z`); return addDays(iso, -((d.getUTCDay() + 6) % 7)); };

/** Sum daily rows ({date, clicks, impressions, position}) into Monday weeks; position is impression-weighted. */
function weekly(rows) {
  const m = new Map();
  for (const r of rows) {
    const w = mondayOf(r.date);
    const a = m.get(w) || { week: w, days: 0, clicks: 0, impressions: 0, posW: 0 };
    a.days += 1; a.clicks += r.clicks; a.impressions += r.impressions; a.posW += r.position * r.impressions;
    m.set(w, a);
  }
  return [...m.values()].sort((x, y) => x.week.localeCompare(y.week)).map((a) => ({
    week: a.week, days: a.days, clicks: a.clicks, impressions: a.impressions,
    ctr: a.impressions ? a.clicks / a.impressions : 0, position: a.impressions ? a.posW / a.impressions : 0,
  }));
}

/** The week 52 weeks earlier (same weekday alignment), or null. */
function sameWeekLastYear(weeks, week) { return weeks.find((w) => w.week === addDays(week, -364)) || null; }

/**
 * Rows keyed by one dimension for a current window and a baseline window that is
 * `baseWeeks` long. Returns per-key weekly-average change, biggest losers and gainers by clicks.
 */
function movers(cur, base, { baseWeeks = 4, top = 12, minClicks = 5 } = {}) {
  const b = new Map(base.map((r) => [r.keys[0], r]));
  const keys = new Set([...cur.map((r) => r.keys[0]), ...b.keys()]);
  const c = new Map(cur.map((r) => [r.keys[0], r]));
  const out = [];
  for (const k of keys) {
    const x = c.get(k) || { clicks: 0, impressions: 0, position: 0 };
    const y = b.get(k) || { clicks: 0, impressions: 0, position: 0 };
    const yc = y.clicks / baseWeeks, yi = y.impressions / baseWeeks;
    if (Math.max(x.clicks, yc) < minClicks) continue;
    out.push({ key: k, clicks: x.clicks, baseClicks: +yc.toFixed(1), diff: +(x.clicks - yc).toFixed(1), impressions: x.impressions, baseImpressions: Math.round(yi), position: +(x.position || 0).toFixed(1), basePosition: +(y.position || 0).toFixed(1) });
  }
  out.sort((p, q) => p.diff - q.diff);
  return { losers: out.slice(0, top), gainers: out.slice(-top).reverse(), count: out.length };
}

const BRAND_RE = /score ?card|broadway ?score|bwsc/i;
function brandSplit(queryRows) {
  const s = { brand: { clicks: 0, impressions: 0 }, other: { clicks: 0, impressions: 0 } };
  for (const r of queryRows) { const t = BRAND_RE.test(r.keys[0]) ? s.brand : s.other; t.clicks += r.clicks; t.impressions += r.impressions; }
  return s;
}

module.exports = { addDays, mondayOf, weekly, sameWeekLastYear, movers, brandSplit, BRAND_RE };
