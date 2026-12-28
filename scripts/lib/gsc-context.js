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

/** [date, query] rows of one page, per day before `split` and from it on. Most-shown searches first. */
function splitRows(rows, split) {
  const days = { before: new Set(), after: new Set() };
  const m = new Map();
  for (const r of rows) {
    const side = r.keys[0] < split ? 'before' : 'after';
    days[side].add(r.keys[0]);
    const x = m.get(r.keys[1]) || { query: r.keys[1], before: { clicks: 0, impressions: 0, posW: 0 }, after: { clicks: 0, impressions: 0, posW: 0 } };
    x[side].clicks += r.clicks; x[side].impressions += r.impressions; x[side].posW += r.position * r.impressions;
    m.set(r.keys[1], x);
  }
  const per = (e, n) => ({ clicks: n ? +(e.clicks / n).toFixed(1) : 0, impressions: n ? Math.round(e.impressions / n) : 0, position: e.impressions ? +(e.posW / e.impressions).toFixed(1) : null });
  return [...m.values()].sort((a, b) => (b.before.impressions + b.after.impressions) - (a.before.impressions + a.after.impressions))
    .map((x) => ({ query: x.query, before: per(x.before, days.before.size), after: per(x.after, days.after.size) }));
}

const BRAND_RE = /score ?card|broadway ?score|bwsc/i;
function brandSplit(queryRows) {
  const s = { brand: { clicks: 0, impressions: 0 }, other: { clicks: 0, impressions: 0 } };
  for (const r of queryRows) { const t = BRAND_RE.test(r.keys[0]) ? s.brand : s.other; t.clicks += r.clicks; t.impressions += r.impressions; }
  return s;
}

// Click rate is judged against what is normal at the same Google position for the same
// kind of page, from our own non-brand searches (BRO-9736). A page "under-clicks" only
// when its shortfall is well beyond chance, not when its raw rate looks low.
const posBucket = (p) => (p < 10.5 ? String(Math.max(1, Math.round(p))) : p < 15.5 ? '11-15' : p < 20.5 ? '16-20' : '21+');
const pageKind = (url) => { const path = url.replace(/^https?:\/\/[^/]+/, ''); return /^\/show\//.test(path) ? 'show' : /^\/(best|browse|lists?|rankings?)\b/.test(path) ? 'list' : 'other'; };

// What the person wants, because the same position earns very different clicks. "How long is the
// Dolly show" is answered on Google's own page, so hardly anyone clicks through; "Dolly reviews" is
// not. Dec 28 2026: the Dolly page, shown mostly for running-time searches, was held to the click
// rate of reviews searches and called weak (BRO-10177). A page is only compared like with like.
// Order matters: show titles hold words like "good" and "top" (Good Night, Oscar; Top Hat).
const FACT_RE = /\b(how long|how many|how old|run ?time|running time|duration|intermission|what time|when (is|does|did|will)|where (is|are)|seating chart|best (\w+ ){0,2}seats|parking|age (limit|recommendation|rating)|closing date|opening (date|night))\b/i;
const REVIEW_RE = /\b(reviews?|reviewed|critics?|ratings?|rated|worth (it|seeing)|any good)\b|\bbest\b.*\b(shows|plays|musicals|broadway|theat(er|re))\b|\btop (\d+|rated|shows|plays|musicals|broadway|off)\b/i;
const FACT_WEAK_RE = /\b(cast|songs?|lyrics|soundtrack|plot|synopsis|wiki(pedia)?|length)\b/i;
const searchIntent = (q) => (FACT_RE.test(q) ? 'facts' : REVIEW_RE.test(q) ? 'reviews' : FACT_WEAK_RE.test(q) ? 'facts' : 'other');

// One search showing a page 1,000+ times near the top with zero clicks is not people: real
// searchers click results on page one (our lowest norm at positions 1-10 is ~0.4%, so 1,000
// showings would expect 4+ clicks and zero is under a 2% chance; usually far more). Dec 2026: "jukebox musical" showed our
// guide 28,441 times, all on computers, 0 clicks. Such rows are left out of the norm and the
// page check, and listed on their own (BRO-9736).
const isZeroClickSuspect = (r) => r.clicks === 0 && r.impressions >= 1000 && r.position <= 10;

/** rows: query+page rows ({keys:[query,page], clicks, impressions, position}). Returns {kind:{bucket:{clicks,impressions,ctr}}}, non-brand only. */
function ctrByPosition(rows) {
  const out = {};
  for (const r of rows) {
    if (BRAND_RE.test(r.keys[0]) || isZeroClickSuspect(r)) continue;
    const kinds = ['all', pageKind(r.keys[1])];
    for (const kind of [...kinds, ...kinds.map((k) => `${k}|${searchIntent(r.keys[0])}`)]) {
      const b = ((out[kind] = out[kind] || {})[posBucket(r.position)] = out[kind][posBucket(r.position)] || { clicks: 0, impressions: 0 });
      b.clicks += r.clicks; b.impressions += r.impressions;
    }
  }
  for (const k of Object.values(out)) for (const b of Object.values(k)) b.ctr = b.impressions ? b.clicks / b.impressions : 0;
  return out;
}

/**
 * Per page: clicks expected if every query it showed for got the normal click rate for its
 * position, page kind and kind of search, from the OTHER pages (a page never sets its own norm; a thin
 * bucket falls back to all pages for the same kind of search, never to another kind of search). Flags a page only when it has enough impressions and the gap is
 * beyond chance (shortfall > 3 x sqrt(expected), a Poisson-style test) and at least 40% under.
 */
function clickShortfall(rows, curve, { minImpressions = 1000, minBucketImpressions = 500, top = 10 } = {}) {
  const own = new Map(); // page -> "intent|bucket" -> {clicks, impressions}: taken out of the norm (leave-one-out)
  const nb = rows.filter((r) => !BRAND_RE.test(r.keys[0]) && !isZeroClickSuspect(r));
  for (const r of nb) {
    const b = `${searchIntent(r.keys[0])}|${posBucket(r.position)}`;
    const pk = own.get(r.keys[1]) || {}; own.set(r.keys[1], pk);
    const e = (pk[b] = pk[b] || { clicks: 0, impressions: 0 }); e.clicks += r.clicks; e.impressions += r.impressions;
  }
  const normFor = (page, kind, intent, b) => {
    const mine = own.get(page)[`${intent}|${b}`];
    for (const k of [`${kind}|${intent}`, `all|${intent}`]) {
      const c = curve[k] && curve[k][b];
      if (!c) continue;
      const imp = c.impressions - mine.impressions, clk = c.clicks - mine.clicks;
      if (imp >= minBucketImpressions) return clk / imp;
    }
    return null;
  };
  const pages = new Map();
  for (const r of nb) {
    const kind = pageKind(r.keys[1]);
    const ref = normFor(r.keys[1], kind, searchIntent(r.keys[0]), posBucket(r.position));
    if (ref == null) continue;
    const p = pages.get(r.keys[1]) || { page: r.keys[1], kind, clicks: 0, impressions: 0, expected: 0, posW: 0 };
    p.clicks += r.clicks; p.impressions += r.impressions; p.expected += r.impressions * ref; p.posW += r.position * r.impressions;
    pages.set(r.keys[1], p);
  }
  // Note: with these thresholds a page needs about 57+ expected clicks before it can be flagged.
  const all = [...pages.values()].filter((p) => p.impressions >= minImpressions).map((p) => ({
    page: p.page, kind: p.kind, clicks: p.clicks, impressions: p.impressions, position: +(p.posW / p.impressions).toFixed(1),
    expected: +p.expected.toFixed(1), ratio: p.expected ? +(p.clicks / p.expected).toFixed(2) : null,
    beyondChance: p.expected - p.clicks > 3 * Math.sqrt(Math.max(p.expected, 1)) && p.clicks < 0.6 * p.expected,
  }));
  all.sort((a, b) => (a.clicks - a.expected) - (b.clicks - b.expected));
  return { under: all.filter((p) => p.beyondChance).slice(0, top), all };
}

module.exports = { searchIntent, splitRows, isZeroClickSuspect, posBucket, pageKind, ctrByPosition, clickShortfall, addDays, mondayOf, weekly, sameWeekLastYear, movers, brandSplit, BRAND_RE };
