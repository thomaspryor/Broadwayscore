'use strict';

// BRO-10248. A one-off comparison of Google entry pages. Impact actions are
// observations, never settled cash or incremental sales. No Partnerize data.
// Nothing from either provider (including exceptions) belongs in public logs.
const { phQueryFull, REAL_USERS_WHERE } = require('../posthog-query');
const { gatherOrders } = require('./orders');
const { isAppAction } = require('../affiliate-surfaces');
const { parseTs } = require('./dates');
const { DAY, WEEK, day, groups, bands, check, windowFor, cell, outcomes, states, validate, jobFile } = require('./ticket-entry-schema');
const CAP = 50000;
const clean = v => typeof v === 'string' ? v.trim() : '';
const seller = v => clean(v).toLowerCase();

// Select the first site view of each visit *before* testing Google and the
// entry path. A visit is the PostHog session, so one that crosses 00:00 UTC is
// one entry (BRO-10286); its day is the day it began. The click beacon sends no
// session id, so a click joins the session of that browser's last pageview in
// the previous 24 hours (PostHog's longest session); the 30-minute
// eligibility rule below still decides credit. Events with no session fall back to the UTC day.
// Partner clicks include non-Impact sellers while orders are Impact only, so
// read that before comparing pages.
// Retain competing clicks even in visits without a qualifying entry. Never
// send a customer identifier back in a query. The window count detects
// silent row truncation as well as a cap hit.
function query({ start, end }) {
  return `SELECT toString(toDate(startTs,'UTC')) AS dayUTC,
   multiIf(nPage=0 OR NOT (match(ref, '^(www[.])?google[.]([a-z]{2,3}|co[.][a-z]{2}|com[.][a-z]{2})$') OR ref='com.google.android.googlequicksearchbox'), -1,
     entry IN ('/best/highest-rated','/best/highest-rated/'), 1,
     entry IN ('/browse/best-off-broadway-shows','/browse/best-off-broadway-shows/'), 2,
     entry IN ('/browse/best-west-end-musicals','/browse/best-west-end-musicals/'), 3,
     entry IN ('/browse/broadway-ticket-prices','/browse/broadway-ticket-prices/'), 4,
     entry IN ('/browse/broadway-shows-for-teens','/browse/broadway-shows-for-teens/'), 5,
     entry IN ('/guides/best-broadway-shows-for-teens','/guides/best-broadway-shows-for-teens/'), 6, 0) AS g,
   if(nClick>0,did,'') AS tapper,firstView, nClick,toJSONString(taps) AS payload, count() OVER () AS totalRows
FROM (
 SELECT did,visit,min(ts) AS startTs,countIf(ev='$pageview') AS nPage,countIf(ev='ticket_click') AS nClick,
   argMinIf(route,tuple(ts,uid),ev='$pageview') AS entry,
   argMinIf(source,tuple(ts,uid),ev='$pageview') AS ref,
   minIf(toUnixTimestamp64Milli(ts),ev='$pageview') AS firstView,
   groupArrayIf(tuple(toUnixTimestamp64Milli(ts),seller,partner,
     toInt(ifNull(route=lastRoute AND notEmpty(route) AND isSite AND eligibleDevice,false)),uid),ev='ticket_click') AS taps
 FROM (
  SELECT did,visit,ts,ev,uid,source,route,seller,partner,isSite,eligibleDevice,
   argMaxIf(route,tuple(ts,uid),ev='$pageview')
    OVER (PARTITION BY did,visit ORDER BY ts,uid ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS lastRoute
  FROM (
   SELECT did,ts,ev,uid,source,route,seller,partner,isSite,eligibleDevice,
    multiIf(ev='$pageview' AND sid!='', sid,
      ev='ticket_click' AND priorSid!='' AND toUnixTimestamp(ts)-toUnixTimestamp(priorTs)<=86400, priorSid,
      concat('day:',toString(toDate(ts,'UTC')))) AS visit
   FROM (
    SELECT did,ts,ev,uid,source,route,seller,partner,isSite,eligibleDevice,sid,
     argMaxIf(sid,tuple(ts,uid),ev='$pageview')
      OVER (PARTITION BY did ORDER BY ts,uid ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS priorSid,
     argMaxIf(ts,tuple(ts,uid),ev='$pageview')
      OVER (PARTITION BY did ORDER BY ts,uid ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS priorTs
    FROM (
     SELECT distinct_id AS did,event AS ev,timestamp AS ts,toString(uuid) AS uid,
      coalesce(toString(properties.$session_id),'') AS sid,
      lower(coalesce(properties.$referring_domain,'')) AS source,
      if(event='$pageview',coalesce(properties.$pathname,''),path(properties.$current_url)) AS route,
      coalesce(properties.platform,'') AS seller, toInt(ifNull(properties.is_affiliate=true,false)) AS partner,
      domain(properties.$current_url)='broadwayscorecard.com' AS isSite,
      (${REAL_USERS_WHERE}) AS eligibleDevice
     FROM events
     WHERE timestamp>=toDateTime('${day(start)} 00:00:00','UTC') AND timestamp<toDateTime('${day(end)} 00:00:00','UTC')
       AND distinct_id NOT IN ('anonymous','')
       AND (event='ticket_click' OR (event='$pageview' AND properties.$host='broadwayscorecard.com' AND ${REAL_USERS_WHERE}))
    )
   )
  )
 ) GROUP BY did,visit
) WHERE nClick>0 OR g>=0 LIMIT ${CAP}`;
}

function indexDays(response, report, { start, end }) {
  const rows = response?.results;
  check(Array.isArray(rows) && rows.length && rows.length < CAP &&
    !response.hasMore && !response.has_more && !response.next && !response.error &&
    !response.is_partial && !response.truncated && !response.query_status?.error &&
    !response.query_status?.failed && response.query_status?.complete !== false);
  const coverage = new Set(), clicks = new Map(), uuids = new Set();
  for (const row of rows) {
    check(Array.isArray(row) && row.length === 7);
    const [iso, g, id, view, n, payload, total] = row;
    const t = Date.parse(iso);
    check(t >= start && t < end && day(t) === iso && total === rows.length);
    check(Number.isInteger(g) && g >= -1 && g < groups.length);
    check(Number.isSafeInteger(view) && ((view >= t && view < t + DAY) || (!view && g === -1)));
    const taps = JSON.parse(payload);
    check(Array.isArray(taps) && n === taps.length && (n ? clean(id) && id === clean(id) : id === '' && g >= 0));
    const band = bands[Math.floor((t - start) / (4 * WEEK))];
    const page = g < 0 ? null : report[band][groups[g]];
    if (page) { page.entries++; coverage.add(iso); }
    const visit = { page, clicked: false, ordered: false };
    for (const tuple of taps) {
      check(Array.isArray(tuple) && tuple.length === 5);
      const [ms, platform, partner, sameRoute, uuid] = tuple;
      check(Number.isSafeInteger(ms) && ms >= t && ms < t + 3 * DAY && typeof platform === 'string' &&
        [0, 1].includes(partner) && [0, 1].includes(sameRoute) && clean(uuid) && !uuids.has(uuid));
      uuids.add(uuid);
      const eligible = page && partner && sameRoute && seller(platform) && ms >= view && ms - view <= 1800000;
      if (eligible && !visit.clicked) { page.withPartnerClick++; visit.clicked = true; }
      if (!clicks.has(id)) clicks.set(id, []);
      clicks.get(id).push({ ms, platform: seller(platform), partner, sameRoute, visit, eligible });
    }
  }
  check(coverage.size === (end - start) / DAY && clicks.size > 0);
  for (const list of clicks.values()) list.sort((a, b) => b.ms - a.ms);
  return clicks;
}

function order(a) {
  check(clean(a.Id) && clean(a.Id) === a.Id);
  const event = parseTs(a.EventDate);
  const ref = a.ReferringDate ? parseTs(a.ReferringDate) : null;
  check(Number.isFinite(event) && (ref === null || Number.isFinite(ref)));
  const raw = String(a.Payout ?? '').trim();
  check(/^-?\d+(\.\d+)?$/.test(raw) && (!a.Currency || a.Currency === 'USD'));
  const cents = Math.round(Number(raw) * 100);
  check(Number.isSafeInteger(cents));
  return { event, ref, cents, app: isAppAction(a), id: clean(a.SubId1),
    platform: seller(a.CampaignName), state: clean(a.State).toLowerCase() };
}

// Validate IDs before gatherOrders collapses overlaps at range boundaries.
async function ordersFor({ start, end }, fetchRange) {
  const seen = new Map();
  const actions = await gatherOrders(day(start), new Date(end - DAY), {
    fetchRange: async (...args) => {
      const rows = await fetchRange(...args);
      // A quiet slice (the 3-day tail) is normal; an empty total still fails.
      check(Array.isArray(rows));
      for (const a of rows) {
        const fingerprint = JSON.stringify(order(a));
        check(!seen.has(a.Id) || seen.get(a.Id) === fingerprint);
        seen.set(a.Id, fingerprint);
      }
      return rows;
    },
  });
  const orders = actions.map(order).filter(a => a.event >= start && a.event < end);
  check(orders.length);
  return orders;
}

// Attribute an action once. When the closest same-seller click fails a
// check, falling back to an earlier Google page would flatter that page.
function attribute(a, clicks) {
  if (a.app) return 'app';
  if (!a.id || a.id === 'anonymous') return 'missingVisitor';
  if (!a.platform || a.ref === null) return 'missingReferral';
  const cutoff = a.ref + (a.ref % 1000 ? 0 : 999); // whole-second Impact referrals
  const [c, next] = (clicks.get(a.id) || []).filter(x => x.platform === a.platform && x.ms <= cutoff);
  if (!c) return 'unmatched';
  if (next && Math.floor(c.ms / 1000) === Math.floor(next.ms / 1000)) return 'ambiguous';
  if (a.ref - c.ms > 120000) return 'stale';
  if (!c.partner) return 'notPartner';
  if (!c.visit.page) return 'notGoogle';
  if (!c.sameRoute) return 'routeMismatch';
  if (!c.eligible) return 'outsideVisit';
  if (a.event + 999 < Math.max(a.ref, c.ms)) return 'outOfOrder';
  if (a.event - c.ms >= WEEK) return 'late';
  const page = c.visit.page;
  if (a.state === 'reversed') page.reversed++;
  else if (!states.includes(a.state)) page.unknownState++;
  else if (a.cents <= 0) page.nonPositive++;
  else {
    page[a.state]++;
    page[a.state + 'Cents'] += a.cents;
    if (!c.visit.ordered) { page.withPositiveOrder++; c.visit.ordered = true; }
  }
  return 'assigned';
}

async function build({ now = Date.now(), queryFull = phQueryFull,
  fetchRange = require('../affiliate-stats').fetchImpactActionsRange } = {}) {
  const w = windowFor(now);
  const report = { start: day(w.start), recentStart: day(w.start + 4 * WEEK),
    provisionalStart: day(w.start + 8 * WEEK), untilExclusive: day(w.end) };
  for (const band of bands) report[band] = Object.fromEntries(groups.map(g => [g, cell()]));
  const clicks = indexDays(await queryFull(query(w)), report, w);
  const orders = await ordersFor(w, fetchRange);
  report.totalActions = orders.length;
  report.coverage = Object.fromEntries(outcomes.map(k => [k, 0]));
  for (const a of orders) report.coverage[attribute(a, clicks)]++;
  for (const band of bands) for (const page of Object.values(report[band])) {
    for (const state of states) if (page[state] < 5) page[state + 'Cents'] = null;
  }
  validate(report);
  return report;
}

async function main() {
  check(process.argv[2] === '--collect');
  const file = jobFile();
  const report = await build();
  require('node:fs').writeFileSync(file, JSON.stringify(report), { mode: 0o600, flag: 'wx' });
}

module.exports = { build, query, windowFor };
if (require.main === module) main().catch(() => {
  console.error('Ticket entry report unavailable.');
  process.exitCode = 1;
});
