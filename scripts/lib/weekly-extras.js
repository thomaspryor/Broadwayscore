'use strict';
/**
 * weekly-extras.js (BRO-9305): the parts of the retired Monday growth brief
 * that the weekly traffic email did not already have, folded into that email.
 *
 *   - Google search: impressions, clicks and average position from Search
 *     Console, last 7 days vs a typical week of the 4 before (data trails ~3 days);
 *   - ticket commission: affiliate payout for the same Monday-Sunday week vs a
 *     typical week;
 *   - calendar: a holiday in the week or in the comparison weeks.
 *
 * The owner (2026-12-14) asked why the growth brief existed: its accounts and
 * social sections repeated the traffic email word for word, so one email now
 * carries everything. A source that fails is named in the email, never hidden.
 *
 * gather*() talk to the network; everything else is pure and tested.
 */
const DAY = 86400000;
const addDays = (iso, n) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(Date.parse(iso)); const w = d.getUTCDay() || 7; return addDays(iso, -(w - 1)); };

/** The last full Monday-Sunday UTC week before `now`, plus the 4 weeks before it (the comparison weeks). */
function lastFullWeek(now = new Date()) {
  const today = new Date(now).toISOString().slice(0, 10);
  const start = addDays(mondayOf(today), -7);
  return { start, end: addDays(start, 6), baselineStart: addDays(start, -28), baselineEnd: addDays(start, -1) };
}

const nthWeekday = (year, month, weekday, n) => { // month 0-11, weekday 0=Sun; n-th occurrence
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return new Date(Date.UTC(year, month, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7)).toISOString().slice(0, 10);
};

/** Calendar facts that move Broadway traffic, as [{date,name,note}] falling in [from,to]. */
function calendarEvents(from, to) {
  const y0 = Number(from.slice(0, 4)); const out = [];
  const holiday = 'holiday weeks swing both ways: fewer people plan ahead, more visitors look for shows';
  const weekend = 'a holiday weekend usually softens traffic';
  for (const y of [y0, y0 + 1]) {
    out.push({ date: nthWeekday(y, 10, 4, 4), name: 'Thanksgiving', note: 'holiday weeks usually run differently from ordinary weeks (travel, shopping, family plans)' });
    out.push({ date: `${y}-12-25`, name: 'Christmas', note: holiday });
    out.push({ date: `${y}-01-01`, name: 'New Year', note: holiday });
    out.push({ date: `${y}-12-31`, name: 'New Year', note: holiday });
    out.push({ date: nthWeekday(y, 8, 1, 1), name: 'Labor Day', note: weekend });
    out.push({ date: `${y}-07-04`, name: 'July 4th', note: weekend });
    out.push({ date: new Date(Date.UTC(y, 4, 31 - ((new Date(Date.UTC(y, 4, 31)).getUTCDay() + 6) % 7))).toISOString().slice(0, 10), name: 'Memorial Day', note: weekend });
  }
  return out.filter((e) => e.date >= from && e.date <= to);
}

/** One line when last week or the comparison weeks held a holiday. */
function calendarContext(win) {
  const inWeek = calendarEvents(win.start, win.end);
  const inBase = calendarEvents(win.baselineStart, win.baselineEnd);
  const parts = [];
  if (inWeek.length) parts.push(`Last week included ${[...new Set(inWeek.map((e) => e.name))].join(' and ')}: ${inWeek[0].note}. A dip may be the calendar, not the site.`);
  if (inBase.length && !inWeek.length) parts.push(`The comparison weeks included ${[...new Set(inBase.map((e) => e.name))].join(' and ')}, which can make a normal week look different from usual.`);
  return parts;
}

const fmtN = (n) => Math.round(n).toLocaleString('en-US');
const fmtUsd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const fmtDay = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pct = (x, y) => (y ? Math.round(((x - y) / y) * 100) : null);
const errText = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 100);

async function gatherAffiliate(win, { getAffiliateStats = require('./affiliate-stats').getAffiliateStats } = {}) {
  try {
    // One Monday-to-Sunday Pacific week: now = the Monday after the window, 7:30am Pacific.
    const stats = await getAffiliateStats({ days: 7, includeWoW: true, completeDays: true, retry: true, now: new Date(`${addDays(win.end, 1)}T15:30:00Z`) });
    const f = stats.funnel || {};
    const base = stats.context && stats.context.baseline && stats.context.baseline.baselinePerDay ? stats.context.baseline.baselinePerDay.payout * 7 : null;
    // A provider error makes commission a partial sum that reads as a real drop: treat it as missing.
    const bad = (stats.errors || []).filter((e) => /impact|partnerize/.test(String(e.provider || e)));
    if (f.commission == null || base == null || bad.length || (stats.context && stats.context.partial)) {
      return { error: `ticket sales data was incomplete (${bad.map((e) => `${e.provider}: ${String(e.message || e).slice(0, 40)}`).join('; ') || (base == null ? 'no 4-week baseline' : 'partial data')})` };
    }
    return { commission: f.commission, baseline: base, clicks: f.ticketClicks == null ? null : f.ticketClicks };
  } catch (e) { return { error: `ticket sales data did not load (${errText(e)})` }; }
}

async function gatherSearch(today, { fetchImpl = fetch } = {}) {
  if (!process.env.GOOGLE_INDEXING_KEY) return { error: 'the Search Console key is not available in this run' };
  try {
    const sub = require('../submit-google-indexing');
    const token = await sub.getAccessToken(sub.loadServiceAccount(), sub.SCOPE_WEBMASTERS);
    // Search Console trails by ~3 days: the 7 days ending 3 days before today vs the 28 days before that.
    const end = addDays(today, -3);
    const start = addDays(end, -6);
    const baseEnd = addDays(start, -1);
    const baseStart = addDays(baseEnd, -27);
    const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(sub.SITE_URL_GSC)}/searchAnalytics/query`;
    const q = async (startDate, endDate) => {
      const res = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ startDate, endDate }), signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Search Console ${res.status}`);
      return ((await res.json()).rows || [])[0] || null;
    };
    const [c, b] = [await q(start, end), await q(baseStart, baseEnd)];
    if (!c || !b) return { error: 'Search Console returned no data' };
    return { start, end, current: { clicks: c.clicks, impressions: c.impressions, position: c.position }, baseline: { clicks: b.clicks / 4, impressions: b.impressions / 4, position: b.position } };
  } catch (e) { return { error: `Search Console did not load (${errText(e)})` }; }
}

/**
 * Google search in plain words. Average position is an average over every
 * search we showed up in, so when Google starts showing us for MORE searches
 * (often further down the page) the average gets worse while clicks grow. That
 * is growth, not a penalty (the growth brief got this wrong on Dec 7: impressions
 * up 18%, clicks up 3%, and it said Google was ranking us lower).
 */
function searchLine(s) {
  if (!s || s.error || !s.current || !s.baseline || !s.baseline.impressions) return null;
  const c = s.current; const b = s.baseline;
  const imp = pct(c.impressions, b.impressions); const clk = pct(c.clicks, b.clicks);
  const chg = (v) => (v === null ? 'new' : Math.abs(v) < 3 ? 'about usual' : `${v > 0 ? 'up' : 'down'} ${Math.abs(v)}%`);
  const worse = c.position - b.position; // higher number = further down the page
  const when = s.end ? `In the 7 days to ${fmtDay(s.end)} (Google's search numbers run 3 days behind), ` : '';
  const facts = `${when}Google showed the site in search results ${fmtN(c.impressions)} times (${chg(imp)}) and people clicked ${fmtN(c.clicks)} times (${chg(clk)}). Average spot in the results: ${c.position.toFixed(1)}, usually ${b.position.toFixed(1)} (lower is better).`;
  let verdict;
  if (imp >= 8 && clk !== null && clk < 0) verdict = `People saw us more but clicked less (${((c.clicks / c.impressions) * 100).toFixed(1)}% of the time, usually ${((b.clicks / b.impressions) * 100).toFixed(1)}%), so page titles in Google are the place to look.`;
  else if (imp >= 8 && worse >= 0.5) verdict = 'Google showed the site more often, often lower on the page, which pulls the average spot down. That usually means new searches rather than a lower ranking.';
  else if (worse >= 1 && imp < 8) verdict = 'The average spot slipped without more showings to explain it, which can mean Google is ranking the site a bit lower. Worth watching for another week.';
  else if (imp <= -8 && Math.abs(worse) < 1) verdict = 'Google showed the site less often while the average spot held, which usually means fewer searches rather than a lower ranking.';
  else if (clk !== null && clk >= 8) verdict = 'More search clicks than usual.';
  else verdict = 'Search was steady.';
  return `${facts} ${verdict}`;
}

function affiliateLine(a) {
  if (!a || a.error) return null;
  const p = pct(a.commission, a.baseline);
  const move = p === null ? '' : Math.abs(p) < 5 ? ', about a typical week' : `, ${p > 0 ? 'up' : 'down'} ${Math.abs(p)}% on a typical week (${fmtUsd(a.baseline)})`;
  return `Ticket sales through the site earned ${fmtUsd(a.commission)} in commission${move}${a.clicks ? `, from ${fmtN(a.clicks)} ticket clicks` : ''}.`;
}

/** Markdown paragraph that goes right after "In short". Missing sources are said out loud. */
function extrasMarkdown(x) {
  if (!x) return '';
  const lines = [...(x.calendar || [])];
  const s = searchLine(x.search); if (s) lines.push(s);
  const a = affiliateLine(x.affiliate); if (a) lines.push(a);
  const missing = [x.search && x.search.error, x.affiliate && x.affiliate.error].filter(Boolean);
  if (missing.length) lines.push(`Not in this email: ${missing.join('; ')}.`);
  return lines.length ? `**Search, ticket sales and the calendar.** ${lines.join(' ')}` : '';
}

const signed = (p) => `${p >= 0 ? '+' : '−'}${Math.abs(p)}%`;

/** Two tiles for the email grid; they replace "Top referrer" (always Google) and "Top country" (always the US). */
function extrasTiles(x) {
  if (!x) return [];
  const tiles = [];
  const a = x.affiliate;
  if (a && !a.error) {
    const p = pct(a.commission, a.baseline);
    tiles.push({ label: 'Ticket commission', value: fmtUsd(a.commission), lines: [p === null ? null : `${signed(p)} vs typical week`, a.clicks ? `${fmtN(a.clicks)} ticket clicks` : null].filter(Boolean) });
  } else tiles.push({ label: 'Ticket commission', value: '—', lines: ['Did not load this week'] });
  const s = x.search;
  if (s && !s.error && s.current) {
    const p = pct(s.current.clicks, s.baseline.clicks);
    tiles.push({ label: 'Google search clicks', value: fmtN(s.current.clicks), lines: [p === null ? null : `${signed(p)} vs typical week`, `Avg spot ${s.current.position.toFixed(1)} (was ${s.baseline.position.toFixed(1)})`].filter(Boolean) });
  } else tiles.push({ label: 'Google search clicks', value: '—', lines: ['Did not load this week'] });
  return tiles;
}

function mergeTiles(tiles, x) {
  if (!Array.isArray(tiles) || !x) return tiles;
  const drop = new Set(['Top referrer', 'Top country']);
  return [...tiles.filter((t) => !drop.has(t.label)), ...extrasTiles(x)];
}

/** Insert the extras paragraph after the "In short" paragraph of the human summary. */
function insertExtras(md, x) {
  const para = extrasMarkdown(x);
  if (!para) return md;
  const lines = String(md).split('\n');
  const i = lines.findIndex((l) => l.startsWith('**In short.**'));
  // No "In short" line (a summary variant without one): put the paragraph first, never drop it.
  if (i === -1) return `${para}\n\n${md}`;
  lines.splice(i + 1, 0, '', para);
  return lines.join('\n');
}

async function buildExtras({ now = new Date(), gather = { gatherAffiliate, gatherSearch } } = {}) {
  const win = lastFullWeek(now);
  const [affiliate, search] = [await gather.gatherAffiliate(win), await gather.gatherSearch(new Date(now).toISOString().slice(0, 10))];
  return { builtAt: new Date().toISOString(), week: { start: win.start, end: win.end }, calendar: calendarContext(win), affiliate, search };
}

/** null when no path was given; an {error} shape for an unusable file, so the email says so. Stale = older than 3 days. */
function loadExtras(p, now = Date.now()) {
  if (!p) return null;
  const fs = require('fs');
  try {
    if (!fs.existsSync(p)) return { search: { error: 'the search and ticket-sales step did not run' } };
    const x = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!(now - Date.parse(x.builtAt) <= 3 * 86400000)) return { search: { error: 'the search and ticket-sales numbers were out of date' } };
    return x;
  } catch (e) { return { search: { error: `the search and ticket-sales file was unreadable (${errText(e)})` } }; }
}

module.exports = { lastFullWeek, calendarEvents, calendarContext, gatherAffiliate, gatherSearch, buildExtras, searchLine, affiliateLine, extrasMarkdown, extrasTiles, mergeTiles, insertExtras, loadExtras };
