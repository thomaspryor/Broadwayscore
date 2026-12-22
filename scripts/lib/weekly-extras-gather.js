// The network half of the Monday email's extras (BRO-9305): ticket commission and
// Google search totals. Kept apart from weekly-extras.js so the email step, which only
// formats the saved file, never imports code that reads these keys.
// Only scripts/build-weekly-extras.js requires this file.
const { addDays, errText, lastFullWeek, calendarContext } = require('./weekly-extras');

async function gatherAffiliate(win, { getAffiliateStats = require('./affiliate-stats').getAffiliateStats } = {}) {
  try {
    // One Monday-to-Sunday Pacific week: now = the Monday after the window, 7:30am Pacific.
    const stats = await getAffiliateStats({ days: 7, includeWoW: true, completeDays: true, retry: true, timeoutMs: require('./affiliate-stats').CI_FETCH_TIMEOUT_MS, now: new Date(`${addDays(win.end, 1)}T15:30:00Z`) });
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

async function buildExtras({ now = new Date(), bots = [], gather = { gatherAffiliate, gatherSearch, buildBriefData: (o) => require('./weekly-brief-gather').buildBriefData(o) } } = {}) {
  const win = lastFullWeek(now);
  const { bounded } = require('./weekly-brief-gather');
  // All side by side, so the slowest one sets the time (the email job has 15 minutes for everything).
  // BRO-9736: brief = the weekly series and website numbers for the email itself.
  const commission = bounded(150000, gather.gatherAffiliate(win), 'ticket sales');
  const [affiliate, search, brief] = await Promise.all([
    commission,
    bounded(150000, gather.gatherSearch(new Date(now).toISOString().slice(0, 10)), 'Search Console'),
    gather.buildBriefData ? (async () => gather.buildBriefData({ now, win, bots, impactFree: commission }))().catch((e) => ({ error: errText(e) })) : undefined,
  ]);
  return { builtAt: new Date().toISOString(), week: { start: win.start, end: win.end }, calendar: calendarContext(win), affiliate, search, brief };
}

module.exports = { gatherAffiliate, gatherSearch, buildExtras };
