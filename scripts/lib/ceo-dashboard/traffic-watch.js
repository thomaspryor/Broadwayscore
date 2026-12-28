'use strict';
// Private, read-only signal. Never feed it into audience counts or access rules.
// Day totals only. The weekly fingerprint audit owns changes to analytics filters.
const { addDays, TZ } = require('./dates');
const { phQueryFull } = require('../posthog-query');
const DAYS = 35; // last seven full New York days and four of each weekday
const validDay = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s)
  && Number.isFinite(Date.parse(s)) && addDays(s, 0) === s;

// Server ticket clicks have a URL but no page host, screen size or session.
// Exclude the whole device group for the day if any browser in it tapped a
// ticket link that day. Do this inside the query, never return browser keys.
// Require 75 sessions with near one-to-one people and views, mostly direct,
// and many different paths. Two days give at least the weekly audit's 150.
function trafficQuery(end) {
  if (!validDay(end)) throw new Error('invalid traffic date');
  return `SELECT dt, sum(pv) AS page_views, sumIf(pv, eligible) AS measured,
    sumIf(pv, pattern AND active=0) AS flagged,
    maxIf(routes, pattern AND active=0) AS spread,
    sumIf(pv, pattern AND active>0) AS withheld, sum(active) AS pages_with_a_tapper
  FROM (SELECT dt, pv, routes, active, (os!='' AND browser!='' AND width>0 AND gaps=0) AS eligible,
         (eligible AND visits>=75 AND readers*100>=98*visits
         AND pv*100<=105*visits AND direct*10>=9*pv
         AND routes>=30 AND routes*4>=pv) AS pattern
    FROM (SELECT dt, os, browser, width, count() AS pv,
         countIf(tapped>0) AS active,
         countIf(empty(sid) OR NOT startsWith(route,'/') OR unknown_id) AS gaps,
         uniqExact(sid) AS visits, uniqExact(pid) AS readers,
         countIf(ref IN ('','$direct')) AS direct,
         uniqExact(route) AS routes
       FROM (SELECT toString(toDate(toTimeZone(timestamp,'${TZ}'))) AS dt,
         coalesce(properties.$os,'') AS os, coalesce(properties.$browser,'') AS browser,
         JSONExtractInt(properties,'$viewport_width') AS width,
         coalesce(properties.$pathname,'') AS route, coalesce(properties.$referring_domain,'') AS ref,
         coalesce(toString(events.$session_id),'') AS sid, person_id AS pid,
         (coalesce(distinct_id,'') IN ('','anonymous')) AS unknown_id, event AS ev,
         max(if(event='ticket_click',1,0)) OVER (PARTITION BY distinct_id, dt) AS tapped
       FROM events
       WHERE timestamp>=toDateTime('${addDays(end, 1 - DAYS)} 00:00:00','${TZ}')
         AND timestamp<toDateTime('${addDays(end, 1)} 00:00:00','${TZ}')
         AND ((event='$pageview' AND properties.$host IN ('broadwayscorecard.com','www.broadwayscorecard.com'))
           OR (event='ticket_click' AND domain(properties.$current_url) IN ('broadwayscorecard.com','www.broadwayscorecard.com')))
         AND coalesce(toString(properties.is_owner),'') NOT IN ('true','1'))
       WHERE ev='$pageview'
       GROUP BY dt,os,browser,width))
   GROUP BY dt ORDER BY dt LIMIT ${DAYS + 1}`;
}

// A low-volume day, an outage in the click feed or too many missing fields
// makes comparisons inconclusive. A quiet signal is not an all-clear.
function trafficWatch(rows, end) {
  if (!validDay(end) || !Array.isArray(rows) || rows.length !== DAYS) return { unavailable: true };
  const days = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 7 || row[0] !== addDays(end, days.length + 1 - DAYS)
      || !row.slice(1).every(n => Number.isSafeInteger(n) && n >= 0)) return { unavailable: true };
    const [date, total, measured, flagged, spread, withheld, active] = row;
    if (measured > total || flagged + withheld > measured || spread > flagged || active + flagged > total
      || (flagged && (flagged < 75 || spread < 30)) || (withheld && !active)) return { unavailable: true };
    days.push({ date, total, measured, flagged, spread, withheld, ok: measured >= 500 && measured >= 0.9 * total && active >= 20 });
  }
  const week = days.slice(-7);
  let latest = null;
  for (const [i, d] of week.entries()) {
    const prior = [0, 7, 14, 21].map(offset => days[i + offset]).filter(p => p.ok);
    // A single tracking outage should not hide an incident for another month.
    // Never join spikes across a gap or count unchecked days in the share.
    if (!d.ok || prior.length < 3) { d.ok = false; continue; }
    const shares = prior.map(p => p.flagged / p.measured).sort((a, b) => a - b);
    const usual = shares.length === 3 ? shares[1] : (shares[1] + shares[2]) / 2;
    const share = d.flagged / d.measured;
    d.high = d.flagged >= 75 && share >= 2 * usual && share >= usual + 0.02;
    if (i > 0 && d.high && week[i - 1].high) {
      const last = latest && latest.to === week[i - 1].date;
      latest = { from: last ? latest.from : week[i - 1].date, to: d.date };
    }
  }
  const checked = week.filter(d => d.ok);
  if (checked.length < 5) return { unavailable: true };
  const total = key => checked.reduce((n, d) => n + d[key], 0);
  return { from: week[0].date, to: end, latest, checked: checked.length, total: total('total'), measured: total('measured'),
    flagged: total('flagged'), withheld: total('withheld'), spread: Math.max(...checked.map(d => d.spread)) };
}

async function readTrafficWatch(end, runQueries) {
  try {
    const { watch } = await runQueries({ watch: trafficQuery(end) }, {
      phQuery: sql => phQueryFull(sql, { timeoutMs: 15000, retryDelaysMs: [] }),
    });
    return trafficWatch(watch, end);
  } catch {
    // Never reuse an old warning, echo provider text or delay a required query for retries.
    return { unavailable: true };
  }
}

module.exports = { trafficQuery, trafficWatch, readTrafficWatch };
