'use strict';
// The network half of the Monday email's short top (BRO-9736): weekly series the insight gate
// needs (scripts/lib/weekly-brief.js judges them). Only scripts/build-weekly-extras.js requires
// this file. Every gather returns {error} instead of throwing, so one source can never stop the email.
const fs = require('fs');
const { execFileSync } = require('child_process');
const { addDays, errText } = require('./weekly-extras');
const { nyDay, TZ, within } = require('./monday-report-gather');

const DAY = 864e5;
const isoDay = (d) => new Date(d).toISOString().slice(0, 10);
const mondayOf = (iso) => addDays(iso, -((new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Sum a {date -> n} map into consecutive 7-day windows ending `end`, oldest first. */
function windowSums(byDate, end, n) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const wEnd = addDays(end, -7 * i);
    let t = 0;
    for (let k = 0; k < 7; k++) t += byDate[addDays(wEnd, -k)] || 0;
    out.push(t);
  }
  return out;
}

/**
 * Ticket sales per Monday-Sunday week (Impact actions; Partnerize reports no per-sale rows here),
 * the 9 weeks ending win.end, plus last week's commission and the best week since tracking began.
 */
const TICKETS_SINCE = '2026-03-30'; // first Monday of Impact data

async function gatherTicketWeeks(win, { fetchRange = require('./affiliate-stats').fetchImpactActionsRange, sleep } = {}) {
  try {
    const first = mondayOf(TICKETS_SINCE);
    const opts = { timeoutMs: require('./affiliate-stats').CI_FETCH_TIMEOUT_MS };
    const acts = [];
    // Impact caps one call at 45 days: walk the whole history in 35-day pieces.
    const pieces = [];
    for (let from = first; from < addDays(win.end, 2); from = addDays(from, 35)) {
      // Two days past Sunday: a Sunday-evening New York sale is already Monday in UTC.
      const to = addDays(from, 35) > addDays(win.end, 2) ? addDays(win.end, 2) : addDays(from, 35);
      pieces.push([new Date(`${from}T00:00:00Z`), new Date(`${to}T00:00:00Z`)]);
    }
    // Three at a time, one retry each, after a pause if Impact is rate-limiting or down: the history grows by a piece every 35 days.
    const one = ([a, b]) => require('./provider-fetch-retry').fetchWithOneRetry(() => fetchRange(a, b, opts), 'impact', { logPrefix: '[monday-email]', ...(sleep ? { sleep } : {}) });
    for (let i = 0; i < pieces.length; i += 3) for (const rows of await Promise.all(pieces.slice(i, i + 3).map(one))) acts.push(...rows);
    const seen = new Set();
    const byWeek = {}; const pay = {}; const byMonth = {};
    for (const a of acts) {
      if (seen.has(a.Id)) continue; seen.add(a.Id);
      const d = nyDay(a.EventDate || a.CreationDate); // New York days, like every other number
      if (d < first || d > win.end) continue;
      const w = mondayOf(d);
      byWeek[w] = (byWeek[w] || 0) + 1;
      pay[w] = (pay[w] || 0) + (parseFloat(a.Payout) || 0);
      byMonth[d.slice(0, 7)] = (byMonth[d.slice(0, 7)] || 0) + (parseFloat(a.Payout) || 0);
    }
    const all = []; const allPay = [];
    for (let w = first; w <= win.start; w = addDays(w, 7)) { all.push(byWeek[w] || 0); allPay.push(pay[w] || 0); }
    return { weeks: all.slice(-9), payWeeks: allPay.slice(-9), long: { sales: all.slice(-26), pay: allPay.slice(-26) }, months: byMonth, commission: pay[win.start] || 0, allTimeMax: Math.max(0, ...all.slice(0, -1)), since: first };
  } catch (e) { return { error: `ticket sales did not load (${errText(e)})` }; }
}

/**
 * The daily record of what our pages tell Google (recent-changes.js), kept by the owner dashboard
 * job in the private data checkout. Without it nothing can be recommended: see judgePages.
 */
function savedTexts(file = '/tmp/core-data-checkout/analytics/ceo-dashboard.json') {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).cache.search.data.texts || null; } catch { return null; }
}

/**
 * Google search, final data only (Search Console's last 2-3 days are provisional and read as a
 * drop): 17 seven-day windows ending at the last final day, plus 28 days of query+page rows for
 * the click-rate-by-position check (gsc-context.js).
 */
async function gatherSearchWeeks(today, { client, texts = savedTexts(), fetchImpl } = {}) {
  if (!client && !process.env.GOOGLE_INDEXING_KEY) return { error: 'the Search Console key is not available in this run' };
  try {
    const G = require('./gsc-query');
    const C = require('./gsc-context');
    const q = client || G.gscClient(await G.gscToken());
    const daily = await q({ startDate: addDays(today, -200), endDate: today, dimensions: ['date'], rowLimit: 1000 });
    if (!daily.length) return { error: 'Search Console returned no data' };
    const lastFinal = daily[daily.length - 1].keys[0];
    const byDate = Object.fromEntries(daily.map((r) => [r.keys[0], r.clicks]));
    const qp = await G.gscAllRows(q, { startDate: addDays(lastFinal, -27), endDate: lastFinal, dimensions: ['query', 'page'] });
    const sf = await require('./recent-changes').judgePages({ q, qp, lastFinal, today, texts, fetchImpl });
    const allImpr = qp.reduce((t, r) => t + r.impressions, 0);
    const susImpr = qp.filter(C.isZeroClickSuspect).reduce((t, r) => t + r.impressions, 0);
    return { lastFinal, byDate, weeks: windowSums(byDate, lastFinal, 17), under: sf.under, early: sf.early, unsure: sf.unsure, suspectShare: allImpr ? susImpr / allImpr : 0, ctrStart: addDays(lastFinal, -27) };
  } catch (e) { return { error: `Search Console did not load (${errText(e)})` }; }
}

const TREND_TERMS = ['broadway', 'off broadway', 'broadway tickets', 'broadway reviews'];

/**
 * Google Trends daily interest (US) for the basket, on one shared scale (one request), as a
 * {date -> summed interest} map. Through ScrapingDog's Trends API (one call a week, a few
 * credits), because Google answers automated callers with 429s. Any failure is an {error} the
 * email names. WEEKLY_TRENDS_DISABLED=1 turns it off.
 */
async function gatherDemand(end, n, { fetchImpl = fetch } = {}) {
  if (process.env.WEEKLY_TRENDS_DISABLED === '1') return { error: 'switched off (WEEKLY_TRENDS_DISABLED)' };
  const key = process.env.SCRAPINGDOG_API_KEY;
  if (!key) return { error: 'the Trends key is not available in this run' };
  try {
    const start = addDays(end, -(7 * n) - 3);
    const url = `https://api.scrapingdog.com/google_trends?api_key=${encodeURIComponent(key)}&query=${encodeURIComponent(TREND_TERMS.join(','))}&geo=US&data_type=TIMESERIES&tz=0&date=${encodeURIComponent(`${start} ${end}`)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) return { error: `Google Trends returned ${res.status}` };
    const tl = (((await res.json()) || {}).interest_over_time || {}).timeline_data || [];
    const byDate = {}; let lastFull = null;
    for (const x of tl) {
      const day = isoDay(Number(x.timestamp) * 1000);
      if ((x.values || []).length !== TREND_TERMS.length) continue;
      byDate[day] = x.values.reduce((t, v) => t + (Number(v.extracted_value ?? v.value) || 0), 0);
      if (!lastFull || day > lastFull) lastFull = day;
    }
    if (!lastFull || Object.keys(byDate).length < 7 * n) return { error: `Google Trends returned too few days (${Object.keys(byDate).length})` };
    return { terms: TREND_TERMS, lastFull, byDate };
  } catch (e) { return { error: `Google Trends did not load (${errText(e)})` }; }
}

/**
 * The iPhone app, last Monday-Sunday week: PostHog events from release builds (owner and bots
 * left out by the Real Users lens), App Store rating count, and Apple's first-time downloads
 * from the app repo's daily app-downloads artifact (needs APP_REPO_TOKEN; best effort).
 */
async function gatherApp(win, { phQuery = require('./posthog-query').phQueryFull, fetchImpl = fetch } = {}) {
  const out = {};
  try {
    const { REAL_USERS_WHERE } = require('./posthog-query');
    const A = `properties.$lib = 'posthog-react-native' AND properties.$app_build NOT IN ('', '1') AND properties.$app_build IS NOT NULL AND ${REAL_USERS_WHERE}`;
    const W = `timestamp >= toDateTime('${win.start} 00:00:00', '${TZ}') AND timestamp < toDateTime('${addDays(win.end, 1)} 00:00:00', '${TZ}')`;
    const r1 = await phQuery(`SELECT count(DISTINCT person_id), count(DISTINCT if(properties.user_id IS NOT NULL AND properties.user_id != '', person_id, NULL)),
      count(DISTINCT if(event IN ('rating_submitted', 'post_rating_sheet_action'), person_id, NULL)),
      count(DISTINCT if(event = 'watchlist_add', person_id, NULL)),
      count(DISTINCT if(event IN ('ticket_tapped', 'ticket_browser_opened'), person_id, NULL))
      FROM events WHERE ${A} AND ${W}`);
    const [users, signedIn, rated, saved, ticketTaps] = (r1.results || [])[0] || [];
    const r2 = await phQuery(`SELECT count(), countIf(days >= 2) FROM (SELECT person_id, min(timestamp) AS first, count(DISTINCT if(${W}, toDate(toTimeZone(timestamp, '${TZ}')), NULL)) AS days FROM events WHERE ${A} GROUP BY person_id) WHERE first >= toDateTime('${win.start} 00:00:00', '${TZ}') AND first < toDateTime('${addDays(win.end, 1)} 00:00:00', '${TZ}')`);
    const [newUsers, cameBack] = (r2.results || [])[0] || [];
    Object.assign(out, { users, signedIn, rated, saved, ticketTaps, newUsers, cameBack });
  } catch (e) { return { error: `app analytics did not load (${errText(e)})` }; }
  try {
    const r = await fetchImpl('https://itunes.apple.com/lookup?id=6760090370&country=us', { signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    out.ratings = j.results && j.results[0] ? (j.results[0].userRatingCount || 0) : null;
  } catch { out.ratings = null; }
  out.downloads = null;
  const token = process.env.APP_REPO_TOKEN;
  if (!token) out.downloadsError = 'not connected';
  else {
    try {
      const h = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
      const list = await (await fetchImpl('https://api.github.com/repos/thomaspryor/BroadwayScorecard-app/actions/artifacts?name=app-downloads&per_page=5', { headers: h, signal: AbortSignal.timeout(20000) })).json();
      const art = (list.artifacts || []).find((a) => !a.expired);
      if (!art) throw new Error('no recent app-downloads artifact');
      const zip = Buffer.from(await (await fetchImpl(art.archive_download_url, { headers: h, signal: AbortSignal.timeout(30000) })).arrayBuffer());
      const tmp = require('path').join(require('os').tmpdir(), `app-downloads-${Date.now()}.zip`);
      require('fs').writeFileSync(tmp, zip);
      const d = JSON.parse(execFileSync('unzip', ['-p', tmp, 'app-downloads.json'], { encoding: 'utf8' }));
      const rep = d.reports && d.reports['App Downloads Standard'];
      out.downloads = rep && rep.byType ? rep.byType['First-time download'] || 0 : null;
      out.downloadsAsOf = d.generatedAt || null;
    } catch (e) { out.downloadsError = errText(e); }
  }
  return out;
}

/** A source that hangs is named in the email like any other failure; the job has 15 minutes for everything. */
const MIN = 60000;
const bounded = (ms, p, what) => within(ms, p, what).catch((e) => ({ error: errText(e) }));

async function buildBriefData({ now = new Date(), win, bots = [], impactFree = null, gather = { gatherTicketWeeks, gatherSearchWeeks, gatherDemand, gatherApp, gatherSite: require('./monday-report-gather').gatherSite } } = {}) {
  const today = isoDay(now);
  // Side by side, each with its own limit: 8.5 minutes at the very worst, 30 seconds normally.
  let demand = null;
  const [tickets, search, [app, site]] = await Promise.all([
    // After the commission fetch in weekly-extras-gather.js: both ask Impact, which limits its rate.
    Promise.resolve(impactFree).then(() => bounded(6 * MIN, gather.gatherTicketWeeks(win), 'ticket sales')),
    (async () => {
      const s = await bounded(3 * MIN, gather.gatherSearchWeeks(today), 'Search Console');
      if (s && !s.error) demand = await bounded(2 * MIN, gather.gatherDemand(s.lastFinal, 17), 'Google Trends');
      return s;
    })(),
    (async () => { // both use PostHog, so one after the other
      const a = await bounded(3.5 * MIN, gather.gatherApp(win), 'app analytics');
      return [a, gather.gatherSite ? await gather.gatherSite(win, { limitMs: 4 * MIN, whyMs: MIN, realWhere: require('./posthog-query').realUsersWhere(bots) }) : null];
    })(),
  ]);
  if (search && !search.error) {
    if (demand && !demand.error) {
      // Both series on the same 7-day windows, ending at the earlier of the two last full days.
      const end = demand.lastFull < search.lastFinal ? demand.lastFull : search.lastFinal;
      if (end !== search.lastFinal) Object.assign(search, { weeks: windowSums(search.byDate, end, 17), lastFinal: end });
      search.demand = windowSums(demand.byDate, end, 17);
      search.terms = demand.terms;
    } else search.demandError = demand ? demand.error : 'not gathered';
    search.long = windowSums(search.byDate, search.lastFinal, 26); // for the 6-month trend
    delete search.byDate;
    search.labels = [...Array(17)].map((_, i) => addDays(search.lastFinal, -7 * (16 - i)));
  }
  return { tickets, search, app, site };
}

module.exports = { savedTexts, bounded, windowSums, gatherTicketWeeks, gatherSearchWeeks, gatherDemand, gatherApp, buildBriefData, TREND_TERMS };
