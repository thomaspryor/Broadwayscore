'use strict';
// PostHog half of the Monday owner email (BRO-9736): website totals, sources, pages, audience,
// and returning-vs-new growth accounting. scripts/lib/monday-report.js turns this into the email.
//
// ONE visitor definition everywhere: a browser with a second pageview OR any event besides a
// pageview / experiment exposure / welcome email (leaving the page normally, a tap, a search).
// That drops silent one-page hits (about 93% of the stale desktop Chrome bot traffic, 15% of
// Google readers) without chasing bot fingerprints. Every day is a New York day, like the
// audience and like ticket sales.
const { addDays, errText } = require('./weekly-extras');

const TZ = 'America/New_York';
const EPOCH = '2026-01-01'; // before PostHog tracking began (Mar 13 2026)
const dayIndex = (iso) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${EPOCH}T00:00:00Z`)) / 864e5);
const nyDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });
const COHORTS = 4;

/** Every query, keyed by name. `E` is the day index of the week's Sunday; day d is in the last 28 when d > E-28. */
function siteQueries(end, realWhere) {
  const E = dayIndex(end);
  const TS = `toTimeZone(timestamp,'${TZ}')`;
  const D = `dateDiff('day',toDate('${EPOCH}'),toDate(${TS}))`;
  const LIM = `timestamp>='${EPOCH} 05:00:00' AND timestamp<'${addDays(end, 2)} 00:00:00' AND toDate(${TS})<=toDate('${end}') AND ${realWhere}`;
  const SEEN = `${LIM} AND ifNull(properties.$lib,'web') NOT IN ('posthog-react-native','posthog-node') AND ((event='$pageview' AND properties.$host='broadwayscorecard.com') OR (event NOT IN ('$pageview','$experiment_exposure','experiment_exposure','welcome_email_sent')))`;
  const RD = "ifNull(properties.$referring_domain,'')";
  const SRC = `multiIf(lower(ifNull(properties.utm_medium,''))='email' OR lower(ifNull(properties.utm_source,'')) LIKE '%newsletter%' OR ${RD} IN ('com.google.android.gm','mail.google.com'),'Email', ${RD} LIKE '%google.%' AND ${RD} NOT LIKE '%gemini%','Google', match(${RD},'(reddit|facebook\\\\.com|instagram\\\\.com|^t\\\\.co$|threads\\\\.|tiktok\\\\.com|bsky|twitter\\\\.com|pinterest|youtube|linkedin)'),'Social', match(${RD},'(bing\\\\.|duckduckgo|yahoo|ecosia|brave\\\\.com|kagi|qwant|startpage)'),'Other search', match(${RD},'(chatgpt|openai|perplexity|claude\\\\.ai|gemini|copilot)'),'AI', ${RD} IN ('$direct','','broadwayscorecard.com'),'Direct','Other sites')`;
  // Per person: days with a pageview (ds), and q = the first day they showed a sign of life.
  const people = `SELECT person_id, ds, src, least(if(npv>1,pv2,9999), if(na>0,a1,9999)) q FROM (SELECT person_id, arraySort(groupUniqArrayIf(${D},event='$pageview')) ds, arraySort(groupArrayIf(200)(${D},event='$pageview'))[2] pv2, minIf(${D},event!='$pageview') a1, countIf(event!='$pageview') na, countIf(event='$pageview') npv, argMinIf(${SRC},timestamp,event='$pageview') src FROM events WHERE ${SEEN} GROUP BY person_id HAVING length(ds)>0)`;
  const PV = `event='$pageview' AND properties.$host='broadwayscorecard.com' AND ${LIM} AND person_id IN (SELECT person_id FROM (${people}) WHERE q<9999)`;
  const oneVisit = `SELECT any(person_id) p, min(${D}) d, count() pv, argMin(${SRC},timestamp) s, any(properties.$geoip_country_code) cc, any(properties.$device_type) dev FROM events WHERE ${PV} GROUP BY properties.$session_id`;
  // A visit counts when its person had shown a sign of life by the END OF THAT PERIOD. Judging
  // older weeks with later evidence (a return next month) would make the newest week look low.
  const visitsBy = (periodEnd) => `SELECT * FROM (SELECT v.p p, v.d d, v.pv pv, v.s s, v.cc cc, v.dev dev, w.q q FROM (${oneVisit}) v INNER JOIN (${people}) w ON v.p=w.person_id) WHERE q<=${periodEnd}`;
  const visits = visitsBy(`${E}-7*intDiv(${E}-d,7)`);
  const monthVisits = visitsBy(`dateDiff('day',toDate('${EPOCH}'),toLastDayOfMonth(toDate('${EPOCH}')+d))`);
  const signedIn = `SELECT toString(properties.user_id) u, groupUniqArray(${D}) ds FROM events WHERE ${LIM} AND timestamp>='2026-10-01 04:00:00' AND properties.user_id IS NOT NULL AND properties.user_id!='' AND properties.$lib IS NOT NULL GROUP BY u`;
  return {
    // Growth accounting on the RETURNING base (first seen before the window), 7 windows of 28 days.
    roll: `SELECT e, countIf(c) act, countIf(c AND NOT o) nw, countIf(c AND o AND p AND po) stayed, countIf(c AND o AND p AND NOT po) werenew, countIf(c AND o AND NOT p) back, countIf(p AND po) prevold, countIf(c AND o AND n>=2) multi FROM (SELECT e, arrayCount(x->x>e-28 AND x<=e,ds) n, n>0 AND q<=e c, ds[1]<=e-28 o, q<=e-28 AND arrayExists(x->x>e-56 AND x<=e-28,ds) p, ds[1]<=e-56 po FROM (SELECT ds, q, arrayJoin(arrayMap(i->${E}-28*i,range(7))) e FROM (${people})) WHERE ds[1]<=e) GROUP BY e ORDER BY e LIMIT 100`,
    cohorts: `SELECT intDiv(${E}-ds[1],28) k, count() n, countIf(arrayExists(x->x-ds[1] BETWEEN 1 AND 7,ds)) b7, countIf(arrayExists(x->x-ds[1] BETWEEN 1 AND 28,ds)) b28, countIf(arrayExists(x->x-ds[1] BETWEEN 29 AND 56,ds)) b56 FROM (${people}) WHERE q=ds[1] AND ds[1]<=${E} GROUP BY k ORDER BY k LIMIT 100`,
    // New visitors who first came 28 to 83 days ago (so everyone has had 28 days to return), by first source.
    comeback: `SELECT src, count() n, countIf(arrayExists(x->x-ds[1] BETWEEN 1 AND 28,ds)) k FROM (${people}) WHERE q=ds[1] AND ds[1] BETWEEN ${E - 83} AND ${E - 28} GROUP BY src LIMIT 100`,
    weeks: `SELECT intDiv(${E}-d,7) k, uniq(p) visitors, count() visits, sum(pv) pages FROM (${visits}) WHERE d>${E - 63} GROUP BY k ORDER BY k LIMIT 100`,
    months: `SELECT toString(toStartOfMonth(toDate('${EPOCH}')+d)) m, uniq(p) visitors FROM (${monthVisits}) GROUP BY m ORDER BY m LIMIT 200`,
    sources: `SELECT intDiv(${E}-d,7) k, s, count() visits FROM (${visits}) WHERE d>${E - 182} GROUP BY k, s ORDER BY k LIMIT 1000`,
    countries: `SELECT ifNull(cc,'?') c, count() v FROM (${visits}) WHERE d>${E - 28} GROUP BY c ORDER BY v DESC LIMIT 300`,
    devices: `SELECT ifNull(dev,'?') c, count() v FROM (${visits}) WHERE d>${E - 28} GROUP BY c ORDER BY v DESC LIMIT 20`,
    pages: `SELECT properties.$pathname pg, count() v FROM events WHERE ${PV} AND ${D}>${E - 28} GROUP BY pg ORDER BY v DESC LIMIT 8`,
    showPages: `SELECT countIf(startsWith(properties.$pathname,'/show/')), count() FROM events WHERE ${PV} AND ${D}>${E - 28}`,
    accountWeeks: `SELECT e, countIf(c AND NOT o) nw, countIf(c AND o) ret FROM (SELECT e, arrayExists(x->x>e-7 AND x<=e,ds) c, arrayMin(ds)<=e-7 o FROM (SELECT ds, arrayJoin(arrayMap(i->${E}-7*i,range(11))) e FROM (${signedIn}))) GROUP BY e ORDER BY e LIMIT 100`,
    account28: `SELECT countIf(a) prev, countIf(b) cur, countIf(a AND b) kept, countIf(b AND NOT a AND f>${E - 28}) nw, countIf(b AND NOT a AND f<=${E - 28}) back, sum(days)/28 perday FROM (SELECT arrayExists(x->x>${E - 56} AND x<=${E - 28},ds) a, arrayExists(x->x>${E - 28},ds) b, arrayMin(ds) f, arrayCount(x->x>${E - 28},ds) days FROM (${signedIn}))`,
  };
}

/** Run every query (3 at a time) and shape the rows. {error} when any fails: a partial site picture would mislead. */
async function gatherSite(win, { phQuery = require('./posthog-query').phQueryFull, realWhere = require('./posthog-query').REAL_USERS_WHERE } = {}) {
  try {
    const q = siteQueries(win.end, realWhere);
    const names = Object.keys(q); const r = {};
    const worker = async () => { while (names.length) { const n = names.shift(); try { r[n] = (await phQuery(q[n])).results || []; } catch (e) { names.length = 0; throw e; } } };
    await Promise.all([worker(), worker(), worker()]);
    return shapeSite(r, win.end);
  } catch (e) { return { error: `website analytics did not load (${errText(e)})` }; }
}

const N = Number;
function shapeSite(r, end) {
  const E = dayIndex(end);
  for (const k of ['roll', 'weeks', 'sources', 'pages', 'months', 'countries', 'devices', 'cohorts']) if (!r[k] || !r[k].length) throw new Error(`no rows for ${k}`);
  const endOf = (e) => addDays(EPOCH, N(e));
  const weekRow = (k) => r.weeks.find((x) => N(x[0]) === k);
  const weeks = [...Array(9)].map((_, i) => weekRow(8 - i)).map((x) => (x ? { visitors: N(x[1]), visits: N(x[2]), pages: N(x[3]) } : { visitors: 0, visits: 0, pages: 0 }));
  const sources = {};
  for (const [k, s, v] of r.sources) (sources[s] = sources[s] || Array(26).fill(0))[25 - N(k)] = N(v);
  const roll = r.roll.map((x) => ({ end: endOf(x[0]), visitors: N(x[1]), fresh: N(x[2]), stayed: N(x[3]), wereNew: N(x[4]), back: N(x[5]), before: N(x[6]), multi: N(x[7]) }));
  const [sp, all] = r.showPages[0] || [0, 0];
  const a = r.account28[0];
  return {
    end, weeks, sources,
    sourceEnds: [...Array(26)].map((_, i) => addDays(end, -7 * (25 - i))),
    roll,
    cohorts: r.cohorts.map((x) => ({ k: N(x[0]), from: endOf(E - 28 * N(x[0]) - 27), to: endOf(E - 28 * N(x[0])), n: N(x[1]), b7: N(x[2]), b28: N(x[3]), b56: N(x[4]) })).filter((x) => x.k >= 1 && x.k <= COHORTS),
    comeback: Object.fromEntries(r.comeback.map((x) => [x[0], { n: N(x[1]), k: N(x[2]) }])),
    comebackFrom: addDays(end, -83), comebackTo: addDays(end, -28),
    months: r.months.map((x) => ({ month: String(x[0]).slice(0, 7), visitors: N(x[1]) })),
    countries: r.countries.map((x) => [x[0], N(x[1])]), devices: r.devices.map((x) => [x[0], N(x[1])]),
    pages: r.pages.map((x) => [x[0], N(x[1])]), showPageShare: N(all) ? N(sp) / N(all) : null,
    accountWeeks: r.accountWeeks.map((x) => ({ end: endOf(x[0]), fresh: N(x[1]), returning: N(x[2]) })),
    account28: a ? { before: N(a[0]), now: N(a[1]), kept: N(a[2]), fresh: N(a[3]), back: N(a[4]), perDay: N(a[5]) } : null,
  };
}

module.exports = { siteQueries, gatherSite, shapeSite, dayIndex, nyDay, TZ };
