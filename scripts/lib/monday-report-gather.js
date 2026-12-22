'use strict';
// PostHog half of the Monday owner email (BRO-9736): website totals, sources, pages, audience,
// and returning-vs-new growth accounting. scripts/lib/monday-report.js turns this into the email.
//
// ONE visitor definition everywhere: a browser with a second pageview OR any event besides a
// pageview or something the page does by itself (leaving the page normally, a tap, a search).
// That drops silent one-page hits (about 93% of the stale desktop Chrome bot traffic, 15% of
// Google readers) without chasing bot fingerprints. Every day is a New York day, like the
// audience and like ticket sales.
const { addDays, errText } = require('./weekly-extras');

const TZ = 'America/New_York';
const EPOCH = '2026-01-01'; // before PostHog tracking began (Mar 13 2026)
const dayIndex = (iso) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${EPOCH}T00:00:00Z`)) / 864e5);
/** Throws on an unreadable date: "Invalid Date" sorts after every real day and would silently drop the row. */
const nyDay = (d) => {
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error(`unreadable date "${d}"`);
  return t.toLocaleDateString('en-CA', { timeZone: TZ });
};
const COHORTS = 4;

/** Every query, keyed by name. `E` is the day index of the week's Sunday; day d is in the last 28 when d > E-28. */
function siteQueries(end, realWhere) {
  const E = dayIndex(end);
  const TS = `toTimeZone(timestamp,'${TZ}')`;
  const D = `dateDiff('day',toDate('${EPOCH}'),toDate(${TS}))`;
  const LIM = `timestamp>='${EPOCH} 05:00:00' AND timestamp<'${addDays(end, 2)} 00:00:00' AND toDate(${TS})<=toDate('${end}') AND ${realWhere}`;
  // Events the page fires by itself (a prompt shown, a test exposure, an ad drawn) say nothing about a person.
  const AUTO = "match(event,'(_shown|_exposed|_exposure|_displayed|_rendered|_viewed|_page_view|_overlay|_error|_crash|_reload|_migrated|_sent|_called|_bypassed|_unavailable|[$]web_vitals|[$]exception)$')";
  const SEEN = `${LIM} AND ifNull(properties.$lib,'web') NOT IN ('posthog-react-native','posthog-node') AND ((event='$pageview' AND properties.$host='broadwayscorecard.com') OR (event!='$pageview' AND NOT ${AUTO}))`;
  const P = 'properties.$pathname';
  const SECTION = `multiIf(${P}='/','Home page',startsWith(${P},'/show/'),'Show pages',match(${P},'^/(browse|best|lists?(/|$)|rankings)'),'Best-of and browse lists',startsWith(${P},'/off-broadway'),'Off-Broadway page',match(${P},'^/(off-)?west-end'),'West End pages',startsWith(${P},'/guides'),'Guides',startsWith(${P},'/critic'),'Critic pages',startsWith(${P},'/biz'),'Money pages','Everything else')`;
  const RD = "ifNull(properties.$referring_domain,'')";
  const SRC = `multiIf(lower(ifNull(properties.utm_medium,''))='email' OR lower(ifNull(properties.utm_source,'')) LIKE '%newsletter%' OR ${RD} IN ('com.google.android.gm','mail.google.com'),'Email', lower(ifNull(properties.utm_medium,''))='social','Social', ${RD} LIKE '%google.%' AND ${RD} NOT LIKE '%gemini%','Google', match(${RD},'(reddit|facebook|fb\\\\.com|instagram|^t\\\\.co$|^x\\\\.com$|twitter|threads\\\\.|tiktok|bsky|bluesky|linkedin|pinterest|youtube|youtu\\\\.be|broadwayworld)'),'Social', match(${RD},'(bing\\\\.|duckduckgo|yahoo|ecosia|brave\\\\.com|kagi|qwant|startpage)'),'Other search', match(${RD},'(chatgpt|openai|perplexity|claude\\\\.ai|gemini|copilot)'),'AI', ${RD} IN ('$direct','','broadwayscorecard.com'),'Direct','Other sites')`;
  // Per person: days with a pageview (ds), and q = the first day they showed a sign of life.
  const people = `SELECT person_id, ds, src, least(if(npv>1,pv2,9999), if(na>0,a1,9999)) q FROM (SELECT person_id, arraySort(groupUniqArrayIf(${D},event='$pageview')) ds, arraySort(groupArrayIf(${D},event='$pageview'))[2] pv2, minIf(${D},event!='$pageview') a1, countIf(event!='$pageview') na, countIf(event='$pageview') npv, argMinIf(${SRC},timestamp,event='$pageview') src FROM events WHERE ${SEEN} GROUP BY person_id HAVING length(ds)>0)`;
  const PV = `event='$pageview' AND properties.$host='broadwayscorecard.com' AND ${LIM} AND person_id IN (SELECT person_id FROM (${people}) WHERE q<9999)`;
  const oneVisit = `SELECT any(person_id) p, min(${D}) d, count() pv, argMin(${SRC},timestamp) s, any(properties.$geoip_country_code) cc, any(properties.$device_type) dev, argMin(properties.$pathname,timestamp) land FROM events WHERE ${PV} GROUP BY properties.$session_id`;
  // A visit counts when its person had shown a sign of life by the END OF THAT PERIOD. Judging
  // older weeks with later evidence (a return next month) would make the newest week look low.
  const visitsBy = (periodEnd) => `SELECT * FROM (SELECT v.p p, v.d d, v.pv pv, v.s s, v.cc cc, v.dev dev, v.land land, w.q q, w.ds[1] f FROM (${oneVisit}) v INNER JOIN (${people}) w ON v.p=w.person_id) WHERE q<=${periodEnd}`;
  const visits = visitsBy(`${E}-7*intDiv(${E}-d,7)`);
  const monthVisits = visitsBy(`dateDiff('day',toDate('${EPOCH}'),toLastDayOfMonth(toDate('${EPOCH}')+d))`);
  // Page views, one row each, with the same end-of-week rule as visits.
  const views = (since) => `SELECT * FROM (SELECT v.p p, v.d d, v.pg pg, v.c c, w.q q FROM (SELECT person_id p, ${D} d, properties.$pathname pg, ${SECTION} c FROM events WHERE ${PV} AND ${D}>${since}) v INNER JOIN (${people}) w ON v.p=w.person_id) WHERE q<=${E}-7*intDiv(${E}-d,7)`;
  const signedIn = `SELECT toString(properties.user_id) u, groupUniqArray(${D}) ds FROM events WHERE ${LIM} AND timestamp>='2026-10-01 04:00:00' AND properties.user_id IS NOT NULL AND properties.user_id!='' AND properties.$lib IS NOT NULL GROUP BY u`;
  // Why one row of a share table moved: what those visits landed on, and whether one person made them.
  const why = (dim, value) => {
    const v = `'${String(value).replace(/[\\']/g, '')}'`;
    if (dim === 'sections') return `SELECT pg x, countIf(d>${E - 28}) n, countIf(d<=${E - 28})/2 b, 0 t FROM (${views(E - 84)}) WHERE c=${v} GROUP BY x ORDER BY abs(n-b) DESC LIMIT 8`;
    const col = { sources: 's', countries: 'cc', devices: 'dev' }[dim];
    return `SELECT land x, countIf(d>${E - 28}) n, countIf(d<=${E - 28})/2 b, 0 t FROM (${visits}) WHERE d>${E - 84} AND ${col}=${v} GROUP BY x ORDER BY abs(n-b) DESC LIMIT 8`;
  };
  const whyTotals = (dim, value) => {
    const v = `'${String(value).replace(/[\\']/g, '')}'`;
    if (dim === 'sections') return `SELECT sum(n), sum(b)/2, countIf(n>0), max(n-b/2), argMax(n,n-b/2), max(b/2-n), argMax(b,b/2-n)/2 FROM (SELECT p, countIf(d>${E - 28}) n, countIf(d<=${E - 28}) b FROM (${views(E - 84)}) WHERE c=${v} GROUP BY p)`;
    const col = { sources: 's', countries: 'cc', devices: 'dev' }[dim];
    return `SELECT sum(n), sum(b)/2, countIf(n>0), max(n-b/2), argMax(n,n-b/2), max(b/2-n), argMax(b,b/2-n)/2 FROM (SELECT p, countIf(d>${E - 28}) n, countIf(d<=${E - 28}) b FROM (${visits}) WHERE d>${E - 84} AND ${col}=${v} GROUP BY p)`;
  };
  const queries = {
    // Growth accounting on the RETURNING base (counted as a visitor before the window), 7 windows of 28 days.
    // `q`, not the first page view: someone whose only earlier view was silent was never counted, so they are new.
    roll: `SELECT e, countIf(c) act, countIf(c AND NOT o) nw, countIf(c AND o AND p AND po) stayed, countIf(c AND o AND p AND NOT po) werenew, countIf(c AND o AND NOT p) back, countIf(p AND po) prevold, countIf(c AND o AND n>=2) multi FROM (SELECT e, arrayCount(x->x>e-28 AND x<=e,ds) n, n>0 AND q<=e c, q<=e-28 o, q<=e-28 AND arrayExists(x->x>e-56 AND x<=e-28,ds) p, q<=e-56 po FROM (SELECT ds, q, arrayJoin(arrayMap(i->${E}-28*i,range(7))) e FROM (${people})) WHERE ds[1]<=e) GROUP BY e ORDER BY e LIMIT 100`,
    // Counted from q, the day someone first counts as a visitor, like "new" everywhere else. Starting at the
    // first page view would add people whose only silent view we skip, but only the ones who came back.
    // x>ds[1]: a tap can be logged before the first page view, and that first view is not a return.
    cohorts: `SELECT intDiv(${E}-q,28) k, count() n, countIf(arrayExists(x->x>ds[1] AND x-q BETWEEN 1 AND 7,ds)) b7, countIf(arrayExists(x->x>ds[1] AND x-q BETWEEN 1 AND 28,ds)) b28, countIf(arrayExists(x->x>ds[1] AND x-q BETWEEN 29 AND 56,ds)) b56 FROM (${people}) WHERE q<=${E} GROUP BY k ORDER BY k LIMIT 100`,
    // New visitors who first came 28 to 83 days ago (so everyone has had 28 days to return), by first source.
    comeback: `SELECT src, count() n, countIf(arrayExists(x->x>ds[1] AND x-q BETWEEN 1 AND 28,ds)) k FROM (${people}) WHERE q BETWEEN ${E - 83} AND ${E - 28} GROUP BY src LIMIT 100`,
    weeks: `SELECT intDiv(${E}-d,7) k, uniq(p) visitors, count() visits, sum(pv) pages, uniqIf(p,q<=${E}-7*intDiv(${E}-d,7)-7) returning FROM (${visits}) WHERE d>${E - 182} GROUP BY k ORDER BY k LIMIT 100`,
    months: `SELECT toString(toStartOfMonth(toDate('${EPOCH}')+d)) m, uniq(p) visitors FROM (${monthVisits}) GROUP BY m ORDER BY m LIMIT 200`,
    sources: `SELECT intDiv(${E}-d,7) k, s, count() visits FROM (${visits}) WHERE d>${E - 182} GROUP BY k, s ORDER BY k LIMIT 1000`,
    countries: `SELECT intDiv(${E}-d,7) k, ifNull(cc,'?') c, count() v FROM (${visits}) WHERE d>${E - 182} GROUP BY k, c LIMIT 10000`,
    devices: `SELECT intDiv(${E}-d,7) k, ifNull(dev,'?') c, count() v FROM (${visits}) WHERE d>${E - 182} GROUP BY k, c LIMIT 1000`,
    sections: `SELECT intDiv(${E}-d,7) k, c, count() v FROM (${views(E - 182)}) GROUP BY k, c LIMIT 1000`,
    pages: `SELECT pg, countIf(d>${E - 28}) v, countIf(d<=${E - 28}) b, ${[...Array(12)].map((_, i) => `countIf(intDiv(${E}-d,7)=${11 - i}) w${i}`).join(', ')} FROM (${views(E - 84)}) GROUP BY pg ORDER BY v DESC LIMIT 10`,
    accountWeeks: `SELECT e, countIf(c AND NOT o) nw, countIf(c AND o) ret FROM (SELECT e, arrayExists(x->x>e-7 AND x<=e,ds) c, arrayMin(ds)<=e-7 o FROM (SELECT ds, arrayJoin(arrayMap(i->${E}-7*i,range(11))) e FROM (${signedIn}))) GROUP BY e ORDER BY e LIMIT 100`,
    account28: `SELECT countIf(a) prev, countIf(b) cur, countIf(a AND b) kept, countIf(b AND NOT a AND f>${E - 28}) nw, countIf(b AND NOT a AND f<=${E - 28}) back, sum(days)/28 perday FROM (SELECT arrayExists(x->x>${E - 56} AND x<=${E - 28},ds) a, arrayExists(x->x>${E - 28},ds) b, arrayMin(ds) f, arrayCount(x->x>${E - 28},ds) days FROM (${signedIn}))`,
  };
  Object.defineProperty(queries, 'why', { value: why, enumerable: false });
  Object.defineProperty(queries, 'whyTotals', { value: whyTotals, enumerable: false });
  // The building blocks, so the owner dashboard (lib/ceo-dashboard) counts people by the same rule.
  Object.defineProperty(queries, 'parts', { value: { people, SRC, SEEN, D, E }, enumerable: false });
  return queries;
}

// Rows shown per breakdown: explain() must look up exactly the rows the email prints.
const SHOWN = { sources: 6, countries: 8, devices: 3, sections: 9 };
/** Rejects after ms, so a slow PostHog costs this layout and never the whole email (the job has 15 minutes). */
const within = (ms, p, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} took over ${Math.round(ms / 60000)} minutes`)), ms); })]).finally(() => clearTimeout(t)); };

/** Run every query (3 at a time) and shape the rows. {error} when any fails: a partial site picture would mislead. */
async function gatherSite(win, { phQuery = require('./posthog-query').phQueryFull, realWhere = require('./posthog-query').REAL_USERS_WHERE, limitMs = 5 * 60000, whyMs = 2 * 60000 } = {}) {
  try {
    const q = siteQueries(win.end, realWhere);
    const names = Object.keys(q); const r = {};
    const worker = async () => { while (names.length) { const n = names.shift(); try { r[n] = (await phQuery(q[n])).results || []; } catch (e) { names.length = 0; throw e; } } };
    await within(limitMs, Promise.all([worker(), worker(), worker()]), 'PostHog');
    const site = shapeSite(r, win.end);
    site.why = await explain(site, q, phQuery, whyMs);
    return site;
  } catch (e) { return { error: `website analytics did not load (${errText(e)})` }; }
}

/** The measured driver of every share that moved for real; one failed look-up just leaves that note out. */
async function explain(site, q, phQuery, ms) {
  const { shareVerdict } = require('./trend-judge');
  const jobs = [];
  for (const dim of Object.keys(SHOWN)) {
    const totals = totalsOf(site[dim]);
    for (const [name, series] of ranked(site[dim], SHOWN[dim])) {
      const v = shareVerdict(series, totals);
      if (v && v.recent && name !== '?') jobs.push([dim, name]);
    }
  }
  const out = {};
  const worker = async () => {
    while (jobs.length) {
      const [dim, name] = jobs.shift();
      try {
        const [a, b] = [await phQuery(q.why(dim, name)), await phQuery(q.whyTotals(dim, name))];
        const [now, before, people, topGain, topNow, topDrop, topBefore] = b.results[0].map(Number);
        out[`${dim}:${name}`] = { now, before, people, topGain, topNow, topDrop, topBefore, pages: a.results.map((x) => [x[0], N(x[1]), N(x[2])]) };
      } catch (e) { console.error(`[monday] no driver for ${dim} ${name}: ${errText(e)}`); }
    }
  };
  try { await within(ms, Promise.all([worker(), worker(), worker()]), 'the look-ups'); } catch (e) { jobs.length = 0; console.error(`[monday] ${errText(e)}: some notes left out`); }
  return { ...out };
}

const totalsOf = (g) => [...Array(26)].map((_, i) => Object.values(g).reduce((t, s) => t + (s[i] || 0), 0));
/** The biggest rows of a {name: 26 weekly counts} table, now OR in the 8 weeks before (so one that collapsed still shows), listed by size now. */
const ranked = (g, n) => {
  const size = (s) => Math.max(last4(s), s.slice(-12, -4).reduce((t, x) => t + x, 0) / 2);
  return Object.entries(g).filter(([k]) => k !== '?').sort((a, b) => size(b[1]) - size(a[1])).slice(0, n).sort((a, b) => last4(b[1]) - last4(a[1]));
};
const last4 = (s) => s.slice(-4).reduce((t, x) => t + x, 0);

const N = Number;
function shapeSite(r, end) {
  const E = dayIndex(end);
  for (const k of ['roll', 'weeks', 'sources', 'pages', 'months', 'countries', 'devices', 'sections', 'cohorts']) if (!r[k] || !r[k].length) throw new Error(`no rows for ${k}`);
  const endOf = (e) => addDays(EPOCH, N(e));
  const weekRow = (k) => r.weeks.find((x) => N(x[0]) === k);
  const weeks = [...Array(26)].map((_, i) => weekRow(25 - i)).map((x) => (x ? { visitors: N(x[1]), visits: N(x[2]), pages: N(x[3]), returning: N(x[4]) } : { visitors: 0, visits: 0, pages: 0, returning: 0 }));
  const byWeek = (rows) => { const o = {}; for (const [k, s, v] of rows) (o[s] = o[s] || Array(26).fill(0))[25 - N(k)] = N(v); return o; };
  const sources = byWeek(r.sources);
  const roll = r.roll.map((x) => ({ end: endOf(x[0]), visitors: N(x[1]), fresh: N(x[2]), stayed: N(x[3]), wereNew: N(x[4]), back: N(x[5]), before: N(x[6]), multi: N(x[7]) }));
  const a = r.account28[0];
  return {
    end, weeks, sources,
    sourceEnds: [...Array(26)].map((_, i) => addDays(end, -7 * (25 - i))),
    roll,
    cohorts: r.cohorts.map((x) => ({ k: N(x[0]), from: endOf(E - 28 * N(x[0]) - 27), to: endOf(E - 28 * N(x[0])), n: N(x[1]), b7: N(x[2]), b28: N(x[3]), b56: N(x[4]) })).filter((x) => x.k >= 1 && x.k <= COHORTS),
    comeback: Object.fromEntries(r.comeback.map((x) => [x[0], { n: N(x[1]), k: N(x[2]) }])),
    comebackFrom: addDays(end, -83), comebackTo: addDays(end, -28),
    months: r.months.map((x) => ({ month: String(x[0]).slice(0, 7), visitors: N(x[1]) })),
    countries: byWeek(r.countries), devices: byWeek(r.devices), sections: byWeek(r.sections),
    pages: r.pages.map((x) => ({ path: x[0], now: N(x[1]), before: N(x[2]) / 2, weeks: x.slice(3).map(N) })),
    accountWeeks: r.accountWeeks.map((x) => ({ end: endOf(x[0]), fresh: N(x[1]), returning: N(x[2]) })),
    account28: a ? { before: N(a[0]), now: N(a[1]), kept: N(a[2]), fresh: N(a[3]), back: N(a[4]), perDay: N(a[5]) } : null,
  };
}

module.exports = { within, SHOWN, totalsOf, ranked, siteQueries, gatherSite, shapeSite, dayIndex, nyDay, TZ };
