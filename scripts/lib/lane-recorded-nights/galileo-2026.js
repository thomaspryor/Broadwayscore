'use strict';
// BRO-8912: replay of the 2026-12-06 opening night of Galileo (Shubert Theatre; embargo 23:30 ET = 04:30Z Dec 7) through the
// production lane wiring, offline, on a virtual clock. Built from the night's real inputs, links and structure only:
//   - the review URLs and critics are the 20 the lane published (review-texts/galileo-2026/*.json, openingNightLane.seenAt);
//   - each review's release time is about one pass before the lane first saw it on the night (seenAt - ~60 s, never before
//     the 04:30Z embargo except Mandell's, which the lane read at 04:30:06);
//   - the source that carried each one is the one the night's recording shows the lane reading (lane-recordings/
//     galileo-2026/2026-12-06, imported by lane-recording-import.yml): outlet feeds, section pages, Google News, and the
//     BWW roundup (first read 04:37:34) and DTLI (its page first grew at 05:33:45) as archived on the night;
//   - the Chicago Tribune / NY Daily News pair: Chris Jones's review ran in both. On Broadway the Daily News is the original
//     (syndication-pairs MARKET_PRIMACY_OVERRIDES). The lane saw the Tribune copy at 04:32 and the Daily News at 05:36.
// Departures from the night, so the replay grades current main: the Playbill Verdict roundup (read from 04:52) is not modelled,
// because the recording kept none of its bodies (capped) and so what it listed is unknown, and Cititour, which the lane got
// from a manual inbox entry at 04:49:50 (the BWW roundup listed it), is carried by the BWW roundup here, so the replay
// stays hands-free. Deploy and broadcast run through the real deploy-port and broadcast-dispatch modules behind a modelled
// build (dispatch -> live about 11.5 min). The quotes and review bodies are placeholders; no article text is copied.
const fs = require('fs');
const os = require('os');
const path = require('path');
const d = require('../opening-night-lane/discovery.js');
const driver = require('../opening-night-lane/driver.js');
const deployPort = require('../opening-night-lane/deploy-port.js');
const { createBroadcastDispatcher, MIN_GAP_MS } = require('../broadcast-dispatch.js');
const { evaluateBroadcastReadiness } = require('../broadcast-readiness.js');
const laneSources = require('../opening-night-lane/lane-sources.js');
const grade = require('../lane-replay-grade.js');
const { resolveOutletFromUrl } = require('../review-normalization.js');

const SHOW = { id: 'galileo-2026', title: 'Galileo', openingDate: '2026-12-06', category: 'broadway', market: 'broadway', venue: 'Shubert Theatre' };
const NIGHT = '2026-12-06';
const MIN = 60000;
const EMBARGO = '2026-12-07T04:30:00Z';
const T0 = Date.parse('2026-12-07T04:20:00Z'); // the lane polls from before the embargo
const at = (hms) => Date.parse(`2026-12-07T${hms}Z`);
const BUILD_MS = 11.5 * MIN; // dispatch -> live
const CHECKOUT_MS = 40 * 1000; // dispatch -> the build's checkout of core data

// [url, critic, release time, sources]. Sources: feed:<url> | section:<outletId> | bww | dtli | gnews | gnews-site
const NIGHT_REVIEWS = {
  nytheater: ['https://newyorktheater.me/2026/12/06/galileo-broadway-review/', 'Jonathan Mandell', '04:29:40', ['feed:https://www.newyorktheater.me/feed/', 'bww']],
  tribune: ['https://www.chicagotribune.com/2026/12/06/review-galileo-broadway/', 'Chris Jones', '04:31:30', ['section:chicagotribune']],
  culturesauce: ['https://culturesauce.com/galileo-musical-raul-esparza-broadway-review/', 'Thom Geier', '04:31:30', ['feed:https://culturesauce.net/feed', 'bww', 'dtli']],
  nypost: ['https://nypost.com/2026/12/06/entertainment/galileo-review-one-of-the-worst-new-broadway-musicals-in-years/', 'Johnny Oleksinski', '04:31:30', ['feed:https://nypost.com/entertainment/feed/', 'bww', 'dtli']],
  nytimes: ['https://www.nytimes.com/2026/12/06/theater/galileo-review-raul-esparza.html', 'Helen Shaw', '04:31:30', ['feed:https://rss.nytimes.com/services/xml/rss/nyt/Theater.xml', 'bww', 'dtli']],
  oneMinute: ['https://1minutecritic.com/galileo-broadway-raul-esparza-review/', 'Matthew Wexler', '04:31:30', ['feed:https://1minutecritic.com/feed', 'bww']],
  theatermania: ['https://www.theatermania.com/news/review-raul-esparza-brings-sexy-back-to-broadway-in-galileo_1861356/', 'David Gordon', '04:31:30', ['section:theatermania', 'bww', 'dtli']],
  variety: ['https://variety.com/2026/legit/reviews/galileo-broadway-review-raul-esparza-1236964843/', 'Naveen Kumar', '04:31:30', ['section:variety', 'bww', 'dtli']],
  deadline: ['https://deadline.com/2026/12/galileo-broadway-review-raul-esparza-1237239895/', 'Greg Evans', '04:34:30', ['feed:https://deadline.com/feed/', 'bww', 'dtli']],
  nytg: ['https://www.newyorktheatreguide.com/reviews/galileo-broadway-review-raul-esparza-joy-woods', 'Austin Fimmano', '04:34:30', ['section:nytg', 'bww', 'dtli']],
  slant: ['https://www.slantmagazine.com/theater/galileo-review-broadway-musical-raul-esparza/', 'Dan Rubins', '04:34:30', ['feed:https://www.slantmagazine.com/feed/', 'bww']],
  vulture: ['https://www.vulture.com/article/theater-review-galileo-musical-esparza.html', 'Sara Holdren', '04:34:30', ['section:vulture', 'dtli']],
  nysun: ['https://www.nysun.com/article/galileo-struggles-to-gain-momentum', 'Elysa Gardner', '04:37:00', ['gnews-site']],
  nysrBernardo: ['https://nystagereview.com/2026/12/06/galileo-trying-to-make-the-earth-move/', 'Melissa Rose Bernardo', '04:37:00', ['feed:https://nystagereview.com/feed/', 'bww', 'dtli']],
  ew: ['https://ew.com/galileo-review-musical-shoots-for-the-stars-on-broadway-and-misses-12342033', 'Dalton Ross', '04:39:00', ['gnews', 'bww', 'dtli']],
  nysrFinkle: ['https://nystagereview.com/2026/12/06/galileo-raul-esparza-back-and-strong-as-ever-in-star-crossed-musical/', 'David Finkle', '04:39:00', ['feed:https://nystagereview.com/feed/', 'bww', 'dtli']],
  theatrely: ['https://www.theatrely.com/post/raul-esparza-soars-in-a-galileo-that-needs-a-few-more-orbits-around-the-sun', 'Joey Sims', '04:43:30', ['section:theatrely', 'bww', 'dtli']],
  cititour: ['https://cititour.com/NYC_Broadway/Galileo/1418', 'Brian Scott Lipton', '04:49:00', ['bww']],
  notebook: ['https://newyorknotebook.substack.com/p/galileo', 'Sandy MacDonald', '05:08:30', ['feed:https://newyorknotebook.substack.com/feed']],
  dailynews: ['https://www.nydailynews.com/2026/12/06/broadway-review-galileo-reaches-for-stars-but-dragged-down-by-clunky-book/', 'Chris Jones', '05:35:30', ['dtli']],
};
const U = Object.fromEntries(Object.entries(NIGHT_REVIEWS).map(([k, [u]]) => [k, u]));
const CRITIC = new Map(Object.values(NIGHT_REVIEWS).map(([u, c]) => [d.canonicalUrl(u), c]));
const RELEASE = new Map(Object.entries(NIGHT_REVIEWS).map(([k, [, , t]]) => [k, at(t)]));
const BWW_FROM = at('04:37:00'); // first read of the BWW roundup: 04:37:34
const DTLI_FROM = at('05:33:00'); // DTLI's page first grew at 05:33:45
const hasSource = (k, s) => NIGHT_REVIEWS[k][3].includes(s);
/** Reviews whose release time has passed, carried by `source`; an aggregator lists a review only once its page is up. */
const carried = (source, t, from = -Infinity) => (t < from ? [] : Object.keys(NIGHT_REVIEWS).filter((k) => hasSource(k, source) && RELEASE.get(k) <= t));

const a = (href, text) => `<a href="${href}">${text}</a>`;
const headline = (k) => `Review: Galileo, entry ${k}`;
const quote = (k) => `placeholder quote standing in for the critic's own sentence about Galileo, entry ${k}.`;

const BWW_RR = 'https://www.broadwayworld.com/article/Review-Roundup-GALILEO-Starring-Ral-Esparza-Opens-on-Broadway-Updating-Live-20261206';
const DTLI_PAGE = 'https://didtheylikeit.com/shows/galileo-2/';
const dtliPage = (t) => `<html><head><meta property="article:published_time" content="${new Date(DTLI_FROM).toISOString()}"></head><body>${carried('dtli', t, DTLI_FROM).map((k) => `<div class="review-item"><h2>${NIGHT_REVIEWS[k][1]}</h2><h3 class="review-item-date">December 6, 2026</h3><p class="paragraph">${quote(k)}</p>${a(U[k], 'READ THE REVIEW')}</div>`).join('\n')}</body></html>`;
const bwwPage = (t) => `<html><head><meta property="article:published_time" content="${new Date(BWW_FROM).toISOString()}"></head><body><main class="inner-page"><div class="disnep-area">
  ${carried('bww', t, BWW_FROM).map((k) => `<p>${NIGHT_REVIEWS[k][1]}, ${a(U[k], 'Outlet:')} ${quote(k)}</p>`).join('\n')}
  </div></main></body></html>`;
const rss = (items) => `<rss><channel>${items.map((k) => `<item><title>Galileo review: ${k}</title><link>${U[k]}</link><pubDate>${new Date(RELEASE.get(k)).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
const GN = (k) => `https://news.google.com/rss/articles/galileo-${k}`;
const gnewsRss = (items) => `<rss><channel>${items.map((k) => `<item><title>Broadway review: Galileo, with Raul Esparza - ${k}</title><link>${GN(k)}</link><pubDate>${new Date(RELEASE.get(k)).toUTCString()}</pubDate><source url="${new URL(U[k]).origin}">${k}</source></item>`).join('')}</channel></rss>`;

/** The night's network at virtual time `now()`. Unknown URLs answer as on the night: a feed with nothing new, a 404 otherwise. */
function nightNetwork(now, { tribuneSection = laneSources.LANE_SECTION_INDEXES.chicagotribune } = {}) {
  const sections = { ...laneSources.T1_SECTION_INDEXES, ...laneSources.LANE_SECTION_INDEXES, chicagotribune: tribuneSection };
  const sectionOf = new Map(Object.entries(sections).map(([id, u]) => [u, id]));
  const feeds = new Set(Object.values(NIGHT_REVIEWS).flatMap(([, , , s]) => s.filter((x) => x.startsWith('feed:')).map((x) => x.slice(5))));
  const reads = [];
  const fetchText = async (url) => {
    const t = now();
    reads.push({ url, at: t });
    // The Playbill Verdict roundup is not modelled (see the header): its index answers with nothing new.
    if (url === 'https://playbill.com/category/the-verdict') return '<html><body><main></main></body></html>';
    // The roundup was found through BWW's /reviews/ listing (the homepage validator rejects its slug), dated by its publish time.
    if (url === 'https://www.broadwayworld.com/') return '<html><body></body></html>';
    if (url === 'https://www.broadwayworld.com/reviews/') return `<html><body>${t >= BWW_FROM ? a(BWW_RR, 'Review Roundup: GALILEO Starring Raul Esparza Opens on Broadway') : ''}</body></html>`;
    if (url === 'https://didtheylikeit.com/') return `<html><body>${t >= DTLI_FROM ? a(DTLI_PAGE, 'Galileo') : ''}</body></html>`;
    if (url === DTLI_PAGE) { if (t < DTLI_FROM) throw new Error(`404 ${url}`); return dtliPage(t); }
    if (url === BWW_RR) { if (t < BWW_FROM) throw new Error(`404 ${url}`); return bwwPage(t); }
    if (feeds.has(url)) return rss(carried(`feed:${url}`, t));
    if (sectionOf.has(url)) {
      const id = sectionOf.get(url);
      return `<html><body><main>${carried(`section:${id}`, t).map((k) => a(U[k], headline(k))).join('\n')}</main></body></html>`;
    }
    if (url.startsWith('https://news.google.com/rss/search')) {
      const q = new URL(url).searchParams.get('q') || '';
      return gnewsRss(/site:nysun\.com|nysun/.test(q) ? carried('gnews-site', t) : carried('gnews', t));
    }
    const wrapped = Object.keys(NIGHT_REVIEWS).find((k) => GN(k) === url);
    if (wrapped) return { content: `<html><head><link rel="canonical" href="${U[wrapped]}"></head><body>${a(U[wrapped], 'Read')}</body></html>`, finalUrl: U[wrapped] };
    if (/\/feed\/?$|rss|\.xml|feeds\//.test(url)) return '<rss><channel></channel></rss>';
    throw new Error(`404 not found: ${url}`);
  };
  return { fetchText, reads };
}

const FULL = 'The musical follows an astronomer against the church, and the central performance carries the evening. '.repeat(30);
/** A review page as the outlet serves it: dated (article:published_time), body a placeholder. */
const reviewPage = (k) => `<html><head><meta property="article:published_time" content="${new Date(RELEASE.get(k)).toISOString()}"><title>${headline(k)}</title></head><body><article><h1>${headline(k)}</h1><p>${FULL}</p></article></body></html>`;

/** The lane's fetchPage on the night: review pages (each only once released) and the discovery pages. */
function nightPages(now, opts) {
  const net = nightNetwork(now, opts);
  const fetchPage = async (url, o = {}) => {
    const key = Object.keys(NIGHT_REVIEWS).find((k) => d.canonicalUrl(U[k]) === d.canonicalUrl(url));
    if (key) { if (now() < RELEASE.get(key)) throw new Error(`404 not found: ${url}`); return { content: reviewPage(key) }; }
    const out = await net.fetchText(url, o);
    return typeof out === 'string' ? { content: out } : out;
  };
  return { fetchPage, reads: net.reads };
}

/**
 * The live site behind the lane: core data versions (one per push), builds (dispatch -> checkout -> live) and the show
 * JSON the site serves at a given time (the newest finished build's checkout).
 */
function createModelledSite({ now }) {
  let doc = { reviews: [] };
  const versions = []; // {at, rows}
  const builds = []; // {at, dataAt, liveAt}
  const showRows = (rows) => rows.filter((r) => r.showId === SHOW.id).map((r) => ({ ...r }));
  const dataAt = (t) => { let v = null; for (const x of versions) if (x.at <= t && (!v || x.at >= v.at)) v = x; return v ? v.rows : []; };
  const liveRowsAt = (t) => {
    let b = null;
    for (const x of builds) if (x.liveAt <= t && (!b || x.liveAt >= b.liveAt)) b = x;
    return b ? dataAt(b.dataAt).filter((r) => r.assignedScore != null) : [];
  };
  return {
    versions, builds, liveRowsAt, dataAt,
    async updateReviews(fn) { const out = fn(doc); doc = out.doc; return out; },
    async pushData() { versions.push({ at: now(), rows: showRows(doc.reviews) }); return { pushed: true }; },
    async regenShow() { return { missing: [] }; },
    dispatch() { const t = now(); builds.push({ at: t, dataAt: t + CHECKOUT_MS, liveAt: t + BUILD_MS }); return { ok: true }; },
    liveDoc(t = now()) { return { rv: liveRowsAt(t).map((r) => ({ u: r.url, o: r.outlet, cn: r.criticName, s: r.assignedScore })) }; },
  };
}

/** First time each URL went live, and the moments both halves of a syndicated pair were on the site together. */
function liveTimeline(site, { until, stepMs = 15 * 1000 } = {}) {
  const firstLive = new Map();
  const coexist = [];
  const end = until || Math.max(...site.builds.map((b) => b.liveAt), T0);
  for (let t = T0; t <= end; t += stepMs) {
    const rows = site.liveRowsAt(t);
    for (const r of rows) if (!firstLive.has(d.canonicalUrl(r.url))) firstLive.set(d.canonicalUrl(r.url), { at: t, row: r });
    const urls = new Set(rows.map((r) => d.canonicalUrl(r.url)));
    if (urls.has(d.canonicalUrl(U.tribune)) && urls.has(d.canonicalUrl(U.dailynews))) coexist.push({ at: t, where: 'live site' });
  }
  for (const v of site.versions) {
    const urls = new Set(v.rows.map((r) => d.canonicalUrl(r.url)));
    if (urls.has(d.canonicalUrl(U.tribune)) && urls.has(d.canonicalUrl(U.dailynews))) coexist.push({ at: v.at, where: 'pushed core data' });
  }
  return { firstLive, coexist };
}

/**
 * Replay the night. Returns the lane's run plus the modelled site's timeline:
 *   firstLive (url -> {at}), pushedAt (url -> first push carrying it), coexist (Tribune + Daily News together),
 *   deploys (the deploy port's dispatches), broadcasts ([{at, liveCount, pushedCount, ready, reason}]), draftAt.
 */
// opts.latency: per-candidate fetch/score time (default 3 s / 6 s). BRO-8669: the real night's passes ran 8-10 minutes.
async function replay(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8912-galileo-'));
  let clock = T0;
  let cur = { now: () => clock }; // the clock of whatever is running: the pass loop or one publish's forked timeline
  const nowAny = () => cur.now();
  const site = createModelledSite({ now: nowAny });
  const pages = nightPages(() => clock, opts);
  const laneFetch = { fetchPage: pages.fetchPage, close: async () => {} };
  const reviewTextsDir = path.join(dir, 'review-texts');
  fs.mkdirSync(reviewTextsDir);
  const ledgerDir = path.join(dir, 'ledger');
  const pushedAt = new Map();
  const timers = [];
  const runTimers = (t) => {
    // A trailing broadcast fires at its own due time, whichever timeline's clock carried past it.
    for (const x of timers.filter((y) => !y.done && y.at <= t).sort((p, q) => p.at - q.at)) {
      x.done = true; const prev = cur; cur = { now: () => x.at }; try { x.fn(); } finally { cur = prev; }
    }
  };
  const broadcasts = [];
  const deployer = deployPort.createDeployPort({ show: SHOW.id, night: NIGHT, dispatch: async () => site.dispatch(), now: nowAny, log: () => {} });
  const broadcaster = createBroadcastDispatcher({
    now: nowAny, log: () => {}, registerExit: null, setTimer: (fn, ms) => { const x = { at: nowAny() + ms, fn }; timers.push(x); return x; }, clearTimer: (x) => { if (x) x.done = true; },
    exec: () => {
      const t = nowAny();
      const pushed = site.dataAt(t);
      const r = evaluateBroadcastReadiness(pushed, SHOW.category);
      broadcasts.push({ at: t, liveCount: site.liveRowsAt(t).length, pushedCount: pushed.filter((x) => x.assignedScore != null).length, ready: r.ready, reason: r.reason });
    },
  });
  const forkClock = (startMs) => { let c = startMs; const fork = { now: () => c, wait: async (ms) => { c += ms; runTimers(c); } }; return fork; };
  const makePublishPorts = (fork) => {
    const on = (fn) => async (...args) => { cur = fork; try { return await fn(...args); } finally { cur = { now: () => clock }; } };
    return {
      updateReviews: on((fn) => site.updateReviews(fn)),
      pushData: on(async () => {
        const out = await site.pushData();
        for (const r of site.versions[site.versions.length - 1].rows) if (!pushedAt.has(d.canonicalUrl(r.url))) pushedAt.set(d.canonicalUrl(r.url), fork.now());
        return out;
      }),
      isLeased: async () => true,
      regenShow: on(() => site.regenShow()),
      deploy: on(async (args) => { const r = deployer.deploy(args); await deployer.idle(); return r; }),
      fetchLiveShow: on(async () => { const doc = site.liveDoc(); deployer.observe(doc); await deployer.idle(); return doc; }),
      onVerifiedLive: (info) => { cur = fork; try { broadcaster.trigger(info); } finally { cur = { now: () => clock }; } },
    };
  };
  try {
    const runNight = driver.wireLaneNight({
      show: SHOW, night: NIGHT, openingDate: NIGHT, timeZone: 'America/New_York', ledgerDir, adaptersConfig: {},
      laneFetch, fetchPorts: {
        extractArticle: (html) => html,
        extractMeta: (_html, url) => ({ criticName: CRITIC.get(d.canonicalUrl(url)) || null, publishDate: NIGHT }),
      },
      scoreText: async (text) => ({ score: text ? 70 : 55, extra: {} }),
      makePublishPorts, forkClock, now: () => clock, wait: async (ms) => { clock += ms; runTimers(clock); },
      reviewTextsDir, onDiskUrls: [], onDiskRows: [], showScoreGuards: { urlMap: {}, allShows: [SHOW] }, search: async () => [], decodeImpl: null,
      tuning: { maxPasses: opts.passes || 50, startedAt: T0, latency: opts.latency || { fetchMs: 3000, scoreMs: 6000 }, ...(opts.maxInflight ? { maxInflight: opts.maxInflight } : {}) },
    });
    const res = await runNight();
    const end = Math.max(clock, ...site.builds.map((b) => b.liveAt)) + MIN;
    runTimers(end);
    const { firstLive, coexist } = liveTimeline(site, { until: end });
    const tenthLiveAt = [...firstLive.values()].map((x) => x.at).sort((p, q) => p - q)[9] || null;
    const draft = broadcasts.find((b) => b.ready) || null;
    // Graded like a press night (lane-replay-grade), as the recorded rehearsal does for every night.
    const live = [...firstLive.entries()].map(([, v]) => ({ url: v.row.url, row: v.row, liveAt: v.at }));
    const censusOutletIds = [...new Set(Object.keys(NIGHT_REVIEWS).filter((k) => hasSource(k, 'bww') || hasSource(k, 'dtli')).map((k) => resolveOutletFromUrl(U[k])?.outletId).filter(Boolean))];
    const closedAt = Math.max(Date.parse(EMBARGO) + 4 * 60 * MIN, end);
    const rec = grade.replayToPressNightRecord({ show: SHOW, night: NIGHT, embargoAt: EMBARGO, live, ledgerDir, reviewTextsDir, censusOutletIds, startedAt: T0, closedAt });
    const graded = grade.gradeReplay(rec, res);
    return {
      ...res, graded, live, firstLive, pushedAt, coexist, deploys: deployer.dispatches(), builds: site.builds.slice(), versions: site.versions.slice(), broadcasts, draftAt: draft ? draft.at : null, draft, tenthLiveAt,
      reads: pages.reads, end,
    };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { SHOW, NIGHT, EMBARGO, T0, MIN, at, BUILD_MS, CHECKOUT_MS, MIN_GAP_MS, NIGHT_REVIEWS, U, RELEASE, BWW_RR, nightNetwork, nightPages, createModelledSite, liveTimeline, replay };
