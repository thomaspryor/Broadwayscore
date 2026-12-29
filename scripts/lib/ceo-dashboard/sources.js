'use strict';
/**
 * Everything the owner's dashboard reads (BRO-9749). Network only: model.js does the maths.
 *
 * REQUIRED sources (website analytics, ticket orders, accounts) are joined to each other person
 * by person, so if one fails nothing is published and yesterday's page stays. OPTIONAL sources
 * are summaries; build-ceo-dashboard.js keeps the last good one, with its date.
 * This repo's logs are public: errors become a source name and a short code, never a provider's text.
 */
const { phQueryFull, REAL_USERS_WHERE, IPHONE_RELEASE_WHERE, HAS_STARS } = require('../posthog-query');
const { siteQueries, gatherSite } = require('../monday-report-gather');
const { addDays, dayIndex, nyDay, parseTs, nyMidnight, TZ } = require('./dates');

const WEEKS = 26;
const APP_FROM = '2026-12-14'; // earlier App Store builds sent no usage data (BRO-9242)
const ACCOUNTS_FROM = '2026-10-05';
const nyBound = (iso) => `toDateTime('${iso} 00:00:00', '${TZ}')`;
const sqlStr = (v) => `'${String(v).replace(/[\\']/g, '')}'`;

/** HogQL for the funnel, by the same visitor rule as the Monday email. */
function funnelQueries(end) {
  const { people, SRC, SEEN, D, E } = siteQueries(end, REAL_USERS_WHERE).parts;
  const span = WEEKS * 7;
  const from = `timestamp>=${nyBound(addDays(end, 1 - span))}`; const to = `timestamp<${nyBound(addDays(end, 1))}`;
  const shows = "countIf(event='$pageview' AND startsWith(properties.$pathname,'/show/'))";
  const by = (n, dims = '') => `SELECT per${dims ? `,${dims}` : ''}, count(), countIf(sp>0), countIf(tc>0), countIf(pc>0) FROM (SELECT v.per per, v.src src, v.dev dev, v.sp sp, v.tc tc, v.pc pc FROM (SELECT person_id, intDiv(${E}-${D},${n}) per, argMinIf(${SRC},timestamp,event='$pageview') src, anyIf(properties.$device_type,event='$pageview') dev, countIf(event='$pageview') pv, ${shows} sp, countIf(event='ticket_click') tc, countIf(event='ticket_click' AND properties.platform IN ('TodayTix','SeatPlan')) pc FROM events WHERE ${SEEN} AND ${D}>${E}-${span} GROUP BY person_id,per HAVING pv>0) v INNER JOIN (${people}) w ON v.person_id=w.person_id WHERE w.q<=${E}-${n}*v.per) GROUP BY per${dims ? `,${dims}` : ''} ORDER BY per LIMIT 2000`;
  return {
    weekly: by(7), monthly: by(28), bySource: by(28, 'src'), byDevice: by(28, 'dev'), daily: by(1),
    landings: `SELECT per,src,count(),countIf(startsWith(lp,'/show/')) FROM (SELECT v.per per, v.src src, v.lp lp FROM (SELECT person_id, intDiv(${E}-${D},28) per, argMinIf(${SRC},timestamp,event='$pageview') src, argMinIf(properties.$pathname,timestamp,event='$pageview') lp, countIf(event='$pageview') pv FROM events WHERE ${SEEN} AND ${D}>${E}-56 GROUP BY person_id,per HAVING pv>0) v INNER JOIN (${people}) w ON v.person_id=w.person_id WHERE w.q<=${E}-28*v.per) GROUP BY per,src ORDER BY per LIMIT 100`,
    byAccount: `SELECT if(a.person_id IS NULL OR toString(a.person_id)='00000000-0000-0000-0000-000000000000','anon','acct') k, count(), countIf(v.sp>0), countIf(v.tc>0) FROM (SELECT person_id, countIf(event='$pageview') pv, ${shows} sp, countIf(event='ticket_click') tc FROM events WHERE ${SEEN} AND ${D}>${E}-28 GROUP BY person_id HAVING pv>0) v INNER JOIN (${people}) w ON v.person_id=w.person_id LEFT JOIN (SELECT DISTINCT person_id FROM events WHERE event='sign_in_completed') a ON a.person_id=v.person_id WHERE w.q<=${E} GROUP BY k LIMIT 10`,
    signedInTappers: `SELECT DISTINCT distinct_id FROM events WHERE event='ticket_click' AND person_id IN (SELECT person_id FROM events WHERE event='sign_in_completed') LIMIT 20000`,
    taps: `SELECT toUnixTimestamp64Milli(timestamp),distinct_id,toString(person_id),properties.platform,properties.page_type,properties.show_id FROM events WHERE event='ticket_click' AND ${from} AND ${to} AND ${REAL_USERS_WHERE} LIMIT 50000`,
    tapperVisits: `SELECT toString(person_id) p, min(toUnixTimestamp64Milli(timestamp)) s, argMin(${SRC},timestamp) src, any(properties.$device_type) FROM events WHERE event='$pageview' AND ${from} AND ${to} AND ${REAL_USERS_WHERE} AND person_id IN (SELECT person_id FROM events WHERE event='ticket_click' AND ${from} AND ${to}) GROUP BY p, properties.$session_id LIMIT 50000`,
    showViewers: `SELECT properties.$pathname p, uniq(person_id) FROM events WHERE event='$pageview' AND properties.$host='broadwayscorecard.com' AND startsWith(p,'/show/') AND timestamp>=${nyBound(addDays(end, -27))} AND ${to} AND ${REAL_USERS_WHERE} GROUP BY p ORDER BY 2 DESC LIMIT 1500`,
    accountDays: `SELECT toString(properties.user_id) u, toString(toDate(toTimeZone(timestamp,'${TZ}'))) d FROM events WHERE timestamp>=${nyBound(ACCOUNTS_FROM)} AND ${to} AND properties.user_id IS NOT NULL AND toString(properties.user_id)!='' AND properties.$lib IS NOT NULL AND ${REAL_USERS_WHERE} GROUP BY u,d LIMIT 50000`,
    actions: `SELECT intDiv(${E}-${D},7) k, event, count(), count(DISTINCT person_id) FROM events WHERE event IN ('sign_in_prompt_shown','sign_in_started','sign_in_completed','rating_submitted','watchlist_add','email_captured','money_gate_unlocked','search_performed','page_crash') AND ${from} AND ${to} AND ${REAL_USERS_WHERE} AND ifNull(properties.$lib,'web')!='posthog-react-native' AND (event!='rating_submitted' OR ${HAS_STARS}) GROUP BY 1,2 LIMIT 2000`,
  };
}

/** Visitors and tappers so far this week, beside the same days of the 8 weeks before. */
function soFarQuery(yesterday, days) {
  const { people, SEEN, D, E } = siteQueries(yesterday, REAL_USERS_WHERE).parts;
  return `SELECT v.per, count(), countIf(v.tc>0) FROM (SELECT person_id, intDiv(${E}-${D},7) per, countIf(event='$pageview') pv, countIf(event='ticket_click') tc FROM events WHERE ${SEEN} AND ${D}>${E}-63 AND modulo(${E}-${D},7)<${days} GROUP BY person_id,per HAVING pv>0) v INNER JOIN (${people}) w ON v.person_id=w.person_id WHERE w.q<=${E}-7*v.per GROUP BY v.per ORDER BY v.per LIMIT 20`;
}

/** Sign-in changes distinct_id. Count and exclude the same merged person on both sides of it. */
function appQueries(end, ownerIds) {
  let W = IPHONE_RELEASE_WHERE;
  if (ownerIds.length) W += ` AND person_id NOT IN (SELECT person_id FROM events WHERE properties.$lib='posthog-react-native' AND toString(properties.user_id) IN (${ownerIds.map(sqlStr).join(',')}) AND timestamp > now() - INTERVAL 400 DAY)`;
  const to = `timestamp<${nyBound(addDays(end, 1))}`; const week = `timestamp>=${nyBound(addDays(end, -6))} AND ${to}`;
  // A restart crosses sessions. Keep the original event stream separate from a
  // person's other phones and pre-sign-in history. Older releases lack $device_id.
  const timeline = 'PARTITION BY distinct_id, properties.$device_name, properties.$device_id ORDER BY timestamp ROWS BETWEEN 1 PRECEDING AND CURRENT ROW';
  const nyd = (x) => `toString(toDate(toTimeZone(${x},'${TZ}')))`;
  return {
    days: `SELECT e.id, e.d, fi.fd FROM (SELECT DISTINCT person_id AS id, ${nyd('timestamp')} AS d FROM events WHERE ${W} AND timestamp>=${nyBound(APP_FROM)} AND ${to}) e JOIN (SELECT person_id AS id, ${nyd('min(timestamp)')} AS fd FROM events WHERE ${W} AND ${to} GROUP BY person_id) fi ON fi.id=e.id LIMIT 50000`,
    counts: `SELECT event, count(), count(DISTINCT person_id) FROM events WHERE ${W} AND ${week} AND (event!='rating_submitted' OR ${HAS_STARS}) GROUP BY event ORDER BY count() DESC LIMIT 1000`,
    launch: `SELECT quantile(0.5)(toFloat(properties.process_to_home_ms)), count() FROM events WHERE ${W} AND ${week} AND event='app_launch_timing' AND toString(properties.start_type)='cold'`,
    cold: `SELECT id, person, ts, build, version, prevEvent, prevTs FROM (SELECT toString(uuid) AS id, person_id AS person, timestamp AS ts, event, toString(properties.$app_build) AS build, toString(properties.$app_version) AS version, lagInFrame(event) OVER (${timeline}) AS prevEvent, lagInFrame(timestamp) OVER (${timeline}) AS prevTs FROM events WHERE ${W} AND timestamp>=${nyBound(addDays(end, -7))} AND ${to} AND event!='app_launch_timing') WHERE event='Application Opened' AND ts>=${nyBound(addDays(end, -6))} ORDER BY ts LIMIT 5000`,
  };
}

/** Which queries may never come back empty: an empty answer there is a fault, not a quiet week. */
const NEVER_EMPTY = ['weekly', 'monthly', 'bySource', 'byDevice', 'daily', 'landings', 'taps', 'tapperVisits', 'showViewers', 'accountDays', 'actions', 'soFar'];

/** PostHog returns at most 50,000 rows. As many rows as asked for means some are missing. */
const TOP_LISTS = ['showViewers', 'counts']; // ordered, so only the smallest are cut
const isCut = (name, sql, rows) => { const n = /LIMIT (\d+)$/.exec(sql); return !!n && !TOP_LISTS.includes(name) && rows.length >= Math.min(+n[1], 50000); };

/** Three at a time (PostHog refuses more), each retried by phQueryFull; the first failure ends it. */
async function runQueries(queries, { phQuery = phQueryFull } = {}) {
  const names = Object.keys(queries); const out = {};
  const worker = async () => {
    while (names.length) {
      const n = names.shift();
      try { out[n] = (await phQuery(queries[n])).results || []; } catch (e) { names.length = 0; throw Object.assign(new Error(`query ${n}`), { cause: e }); }
      if (NEVER_EMPTY.includes(n) && !out[n].length) { names.length = 0; throw new Error(`query ${n} came back empty`); }
      if (isCut(n, queries[n], out[n])) { names.length = 0; throw new Error(`query ${n} came back cut short`); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

/** Every ticket order from `fromIso` to now, in windows Impact accepts, without duplicates. */
async function gatherOrders(fromIso, now, { fetchRange = require('../affiliate-stats').fetchImpactActionsRange } = {}) {
  const DAY = 864e5; const stop = now.getTime() + DAY; const byId = new Map();
  const get = async (a, b) => {
    const rows = await fetchRange(new Date(a), new Date(b), { timeoutMs: 60000 });
    // The API gives one page and no total. A round hundred may be a full page: ask again in halves.
    if (rows.length >= 100 && rows.length % 100 === 0 && b - a > DAY) { const m = a + Math.round((b - a) / 2 / DAY) * DAY; await get(a, m); await get(m, b); return; }
    if (rows.length >= 100 && rows.length % 100 === 0) throw new Error('incomplete'); // one day still fills a page
    for (const r of rows) byId.set(r.Id, r);
  };
  for (let t = Date.parse(`${fromIso}T00:00:00Z`); t < stop; t += 30 * DAY) await get(t, Math.min(t + 30 * DAY, stop));
  if (!byId.size) throw new Error('no orders');
  return [...byId.values()];
}

/** Accounts as {id, day created, counts} plus the owner's own ids. Emails never leave this function. */
async function gatherUsers(ownerEmails, { fetchImpl = fetch, env = process.env } = {}) {
  const { classifyAccount } = require('../account-metrics');
  const base = env.NEXT_PUBLIC_SUPABASE_URL; const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('no key');
  const users = []; const ownerIds = [];
  for (let page = 1; page <= 500; page++) {
    const r = await fetchImpl(`${base}/auth/v1/admin/users?page=${page}&per_page=200`, { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const rows = (await r.json()).users || [];
    if (!rows.length) break;
    for (const u of rows) {
      const e = String(u.email || '').toLowerCase();
      const kind = e.endsWith('@broadwayscorecard.com') ? 'owner' : classifyAccount(e, ownerEmails);
      if (kind === 'owner') ownerIds.push(u.id);
      const confirmed = !!u.email_confirmed_at || (u.app_metadata || {}).provider !== 'email';
      if (confirmed && kind === 'person') users.push({ id: u.id, created: u.created_at });
    }
  }
  if (!users.length) throw new Error('no accounts');
  return { users, ownerIds };
}

/** Google clicks by day, and the pages that get fewer clicks than their position usually brings. */
async function gatherSearch(end, today, known = {}) {
  // Checked here because the key loader ends the whole process when the key is missing or unreadable.
  try { JSON.parse(Buffer.from(process.env.GOOGLE_INDEXING_KEY || '', 'base64').toString('utf8')); } catch { throw new Error('no key'); }
  const { gscClient, gscAllRows, gscToken } = require('../gsc-query');
  const { judgePages } = require('../recent-changes');
  const q = gscClient(await gscToken());
  const rows = (await q({ startDate: addDays(end, -7 * WEEKS + 1 - 7), endDate: today, dimensions: ['date'], rowLimit: 1000 })).map((r) => [r.keys[0], r.clicks, r.impressions, r.position]);
  if (rows.length < 28) throw new Error('too few days');
  const lastFinal = rows[rows.length - 1][0];
  const pages = await gscAllRows(q, { startDate: addDays(lastFinal, -27), endDate: lastFinal, dimensions: ['query', 'page'] });
  // Reads what every busy page tells Google today and compares it with yesterday, so a page changed lately is not called weak.
  const { under, early, unsure, texts } = await judgePages({ q, qp: pages, lastFinal, today, texts: known.texts, track: 'all' });
  const path = (x) => x.page.replace(/^https:\/\/(www\.)?broadwayscorecard\.com/, '') || '/';
  return { lastFinal, days: rows, texts, under: under.map((x) => ({ path: path(x), clicks: x.clicks, usual: x.expected, shown: x.impressions, ...(x.changedOn && { changedOn: x.changedOn, since: x.since }) })), early: early.map((x) => ({ path: path(x), changedOn: x.changedOn, judgeOn: x.judgeOn })), unsure: unsure.map((x) => ({ path: path(x), judgeOn: x.judgeOn })) };
}

/** Reader emails of the last 30 days: how many people got each one and how many clicked. */
async function gatherEmailClicks({ fetchImpl = fetch, env = process.env, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!env.RESEND_API_KEY) throw new Error('no key');
  let after = ''; const groups = {}; const stopAt = Date.now() + 5 * 60000;
  for (let i = 0; i < 400; i++) {
    if (Date.now() > stopAt) throw new Error('took too long');
    const r = await fetchImpl(`https://api.resend.com/emails?limit=100${after ? `&after=${after}` : ''}`, { headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` }, signal: AbortSignal.timeout(30000) });
    if (r.status === 429) { await sleep(1000); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    for (const e of j.data || []) { const k = `${nyDay(parseTs(e.created_at))}|${e.subject}`; const g = groups[k] = groups[k] || { got: 0, clicked: 0 }; if (e.last_event === 'clicked') { g.got++; g.clicked++; } else if (e.last_event === 'delivered' || e.last_event === 'opened') g.got++; }
    if (!j.has_more || !(j.data || []).length || parseTs(j.data[j.data.length - 1].created_at) < Date.now() - 30 * 864e5) break; // newest first
    after = j.data[j.data.length - 1].id; await sleep(200);
  }
  // 100+ people got it, so it went to a list: a one-to-one email's subject never reaches the page.
  const sends = Object.entries(groups).filter(([, g]) => g.got >= 100).map(([k, g]) => ({ date: k.slice(0, 10), subject: k.slice(11), ...g })).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.got - a.got));
  if (!sends.length) throw new Error('no sends');
  return sends.slice(0, 10);
}

/** Views and reactions by network for the last 8 full weeks (the social email's Buffer reader). */
async function gatherSocial(end) {
  const B = require('../../build-social-report');
  const { sent, truncated } = await B.fetchPosts(await B.fetchOrgIds(), `${addDays(end, -62)}T00:00:00Z`, { maxPages: 30 });
  if (!sent.length || truncated) throw new Error('incomplete');
  const E = dayIndex(end); const out = {}; const nine = () => Array(8).fill(0);
  for (const p of sent) {
    const w = 7 - Math.floor((E - dayIndex(nyDay(parseTs(p.sentAt)))) / 7);
    if (w < 0 || w > 7) continue;
    const m = Object.fromEntries((p.metrics || []).map((x) => [x.type, x.value]));
    const o = out[p.service] = out[p.service] || { posts: nine(), views: nine(), likes: nine() };
    o.posts[w]++; o.views[w] += m.views ?? m.impressions ?? 0;
    for (const t of ['reactions', 'comments', 'shares', 'reposts', 'quotes', 'saves']) o.likes[w] += m[t] || 0;
  }
  return out;
}

const DATA_REPO = 'https://api.github.com/repos/thomaspryor/broadway-scorecard-data';
/** Email list sizes at each week's end. Past sizes come from the file's own history, once; then from `known`. */
async function gatherSubscribers(end, known = {}, { fetchImpl = fetch, token = process.env.REVIEW_TEXTS_TOKEN } = {}) {
  if (!token) throw new Error('no key');
  const get = async (url, accept) => { const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
  const at = async (file, day) => {
    const [c] = await get(`${DATA_REPO}/commits?path=${file}&until=${nyMidnight(addDays(day, 1))}&per_page=1`, 'application/vnd.github+json');
    if (!c) return 0;
    const n = (await get(`${DATA_REPO}/contents/${file}?ref=${c.sha}`, 'application/vnd.github.raw+json')).subscribers;
    if (!Array.isArray(n)) throw new Error('unreadable list');
    return n.length;
  };
  const days = [...Array(WEEKS + 1)].map((_, i) => addDays(end, -7 * (WEEKS - i))); const out = {};
  const todo = days.filter((d) => { if (known[d]) out[d] = known[d]; return !known[d]; });
  const worker = async () => { while (todo.length) { const d = todo.shift(); out[d] = { us: await at('subscribers.json', d), we: await at('subscribers-westend.json', d) }; } };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return Object.fromEntries(days.map((d) => [d, out[d]]));
}

/** Apple's first-time downloads by day, from the app repo's daily report, and the App Store rating count. */
async function gatherAppStore({ fetchImpl = fetch, token = process.env.APP_REPO_TOKEN || process.env.REVIEW_TEXTS_TOKEN } = {}) {
  if (!token) throw new Error('no key');
  const h = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
  const get = async (url, ms) => { const r = await fetchImpl(url, { headers: h, signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; };
  const list = await (await get('https://api.github.com/repos/thomaspryor/BroadwayScorecard-app/actions/artifacts?name=app-downloads&per_page=5', 20000)).json();
  const art = (list.artifacts || []).find((a) => !a.expired);
  // The app repo makes one a day; an old one would read as days without a download.
  if (!art || Date.now() - Date.parse(art.created_at) > 3 * 864e5) throw new Error('no recent report');
  const tmp = require('path').join(require('os').tmpdir(), `app-downloads-${process.pid}.zip`);
  require('fs').writeFileSync(tmp, Buffer.from(await (await get(art.archive_download_url, 30000)).arrayBuffer()));
  const d = JSON.parse(require('child_process').execFileSync('unzip', ['-p', tmp, 'app-downloads.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const byDate = ((d.reports || {})['App Downloads Standard'] || {}).firstTimeByDate;
  if (!byDate) throw new Error('no daily downloads');
  let ratings = null;
  try { const x = (await (await fetchImpl('https://itunes.apple.com/lookup?id=6760090370&country=us', { signal: AbortSignal.timeout(20000) })).json()).results?.[0]; if (x) ratings = { count: Number(x.userRatingCount) || 0, average: Number(x.averageUserRating) || 0 }; } catch { /* shown as not known */ }
  return { byDate, ratings };
}

/** Our Critic Score for a few shows, from the files the live site serves. */
async function gatherScores(ids, { fetchImpl = fetch } = {}) {
  const out = {};
  await Promise.all(ids.map(async (id) => { try { const r = await fetchImpl(`https://broadwayscorecard.com/data/shows/${encodeURIComponent(id)}.json`, { signal: AbortSignal.timeout(20000) }); if (r.ok) { const cs = (await r.json()).cs; if (typeof cs === 'number') out[id] = Math.round(cs); } } catch { /* shown as a dash */ } }));
  return out;
}

module.exports = { WEEKS, APP_FROM, ACCOUNTS_FROM, funnelQueries, soFarQuery, appQueries, runQueries, gatherSite, gatherOrders, gatherUsers, gatherSearch, gatherEmailClicks, gatherSocial, gatherSubscribers, gatherAppStore, gatherScores };
