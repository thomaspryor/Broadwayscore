'use strict';
// BRO-8680: replay of the 2026-12-01 opening night of Inter Alia (Music Box Theatre; embargo 23:30 ET = 04:30Z Dec 2) through
// the production lane wiring, offline, on a virtual clock. Rebuilt from that night's real inputs:
//   - the review URLs and critics are the 20 the lane published (review-texts/inter-alia-2026/*.json, openingNightLane.seenAt);
//   - each review's release time is about one pass before the lane first saw it on the night (seenAt - ~60 s);
//   - the source that carried each one is the one the night's recording shows the lane reading (lane-recordings/
//     inter-alia-2026/2026-12-01): outlet feeds, section pages, the Talkin' Broadway named page, Google News, and the
//     Playbill Verdict (first read 04:32:21) and BWW roundup (first read 04:37:45) as archived on the night;
//   - the Chicago Tribune / NY Daily News pair: Chris Jones's review ran in both. On Broadway the Daily News is the original
//     (syndication-pairs MARKET_PRIMACY_OVERRIDES). The lane saw the Tribune copy at 04:35 and the Daily News at 04:49;
//     Playbill and BWW kept citing the Tribune all night (the archived pages do), DTLI the Daily News.
// No human inbox input: every review reaches the lane through a source it polls by itself.
// Links and structure only. The quotes and review bodies are placeholders; no article text is copied.
//
// Two departures from the night, both fixes this card made, so the replay grades current main:
//   - the Tribune section page is read at its new address (/things-to-do/theater/); on the night the lane read the old
//     /entertainment/theater/ one, which redirects, and fetchPage refused it as the wrong page on all 97 reads.
//   - deploy and broadcast run through the real deploy-port and broadcast-dispatch modules (BRO-8657, BRO-8658), behind a
//     modelled build: a dispatched vercel-deploy.yml run checks out core data ~40 s after dispatch and is live ~11.5 min
//     after it (the night's builds took 12-14 min from dispatch to live, the first one 04:28 -> 04:40).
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

const SHOW = { id: 'inter-alia-2026', title: 'Inter Alia', openingDate: '2026-12-01', category: 'broadway', market: 'broadway', venue: 'Music Box Theatre' };
const NIGHT = '2026-12-01';
const MIN = 60000;
const EMBARGO = '2026-12-02T04:30:00Z';
const T0 = Date.parse('2026-12-02T04:20:00Z'); // the lane polls from before the embargo
const at = (hms) => Date.parse(`2026-12-02T${hms}Z`);
const BUILD_MS = 11.5 * MIN; // dispatch -> live
const CHECKOUT_MS = 40 * 1000; // dispatch -> the build's checkout of core data

// [url, critic, release time, sources]. Sources: feed:<url> | section:<outletId> | playbill | bww | dtli | tb | gnews | gnews-site
const NIGHT_REVIEWS = {
  nytheater: ['https://newyorktheater.me/2026/12/01/inter-alia-broadway-review/', 'Jonathan Mandell', '04:27:00', ['feed:https://www.newyorktheater.me/feed/', 'playbill', 'bww']],
  talkinbroadway: ['https://www.talkinbroadway.com/page/world/InterAlia.html', 'Howard Miller', '04:29:40', ['tb']],
  nytg: ['https://www.newyorktheatreguide.com/reviews/inter-alia-broadway-review-rosamund-pike', 'Joe Dziemianowicz', '04:31:30', ['section:nytg', 'playbill', 'bww']],
  culturesauce: ['https://culturesauce.com/rosamund-pike-inter-alia-broadway-review/', 'Thom Geier', '04:31:30', ['feed:https://culturesauce.net/feed', 'playbill', 'bww']],
  deadline: ['https://deadline.com/2026/12/inter-alia-broadway-review-rosamund-pike-1237233295/', 'Greg Evans', '04:31:30', ['feed:https://deadline.com/feed/', 'playbill', 'bww']],
  nypost: ['https://nypost.com/2026/12/01/entertainment/inter-alia-review-rosamund-pike-scorches-in-legal-drama-on-broadway/', 'Johnny Oleksinski', '04:31:30', ['feed:https://nypost.com/entertainment/feed/', 'playbill', 'bww']],
  theatermania: ['https://www.theatermania.com/news/review-in-inter-alia-rosamund-pike-releases-the-shrapnel-of-a-mothers-conscience_1861028/', 'Hayley Levitt', '04:31:30', ['section:theatermania', 'playbill', 'bww']],
  oneMinute: ['https://1minutecritic.com/inter-alia-rosamund-pike-broadway-review/', 'Emily Chackerian', '04:34:30', ['feed:https://1minutecritic.com/feed', 'playbill', 'bww']],
  exeunt: ['https://exeuntnyc.com/reviews/review-inter-alia-at-the-music-box-theatre/', 'Loren Noveck', '04:34:30', ['feed:https://exeuntnyc.com/reviews/feed/', 'playbill', 'bww']],
  tribune: ['https://www.chicagotribune.com/2026/12/01/review-inter-alia-broadway/', 'Chris Jones', '04:34:30', ['section:chicagotribune', 'playbill', 'bww']],
  nytimes: ['https://www.nytimes.com/2026/12/01/theater/inter-alia-review-rosamund-pike.html', 'Helen Shaw', '04:34:30', ['feed:https://rss.nytimes.com/services/xml/rss/nyt/Theater.xml', 'playbill', 'bww']],
  vulture: ['https://www.vulture.com/article/theater-review-suzie-miller-ad-infinitum-in-inter-alia.html', 'Sara Holdren', '04:37:00', ['section:vulture', 'dtli']],
  cititour: ['https://cititour.com/NYC_Broadway/Inter-Alia/1416', 'Brian Scott Lipton', '04:39:30', ['playbill', 'bww']],
  nysrFinkle: ['https://nystagereview.com/2026/12/01/inter-alia-rosamund-pike-tour-de-forces-like-a-banshee/', 'David Finkle', '04:39:30', ['feed:https://nystagereview.com/feed/', 'playbill', 'bww']],
  nysrScheck: ['https://nystagereview.com/2026/12/01/inter-alia-a-great-performance-beyond-a-reasonable-doubt/', 'Frank Scheck', '04:39:30', ['feed:https://nystagereview.com/feed/', 'playbill', 'bww']],
  nysun: ['https://www.nysun.com/article/rosamund-pike-commandingly-holds-court-in-inter-alia', 'Elysa Gardner', '04:39:30', ['gnews-site']],
  theaterlife: ['https://theaterlife.com/inter-alia/', 'Samuel L. Leiter', '04:39:30', ['feed:https://theaterlife.com/feed']],
  dailynews: ['https://www.nydailynews.com/2026/12/01/broadway-review-inter-alia-rosamund-pike/', 'Chris Jones', '04:48:30', ['gnews', 'dtli']],
  showmo: ['https://www.showmosexualsguide.com/p/inter-alia', 'Sloan Ciccone', '05:47:00', ['feed:https://www.showmosexualsguide.com/feed']],
};
const U = Object.fromEntries(Object.entries(NIGHT_REVIEWS).map(([k, [u]]) => [k, u]));
const CRITIC = new Map(Object.values(NIGHT_REVIEWS).map(([u, c]) => [d.canonicalUrl(u), c]));
const RELEASE = new Map(Object.entries(NIGHT_REVIEWS).map(([k, [, , t]]) => [k, at(t)]));
const PLAYBILL_FROM = at('04:32:00'); // first read of the Verdict article on the night: 04:32:21
const BWW_FROM = at('04:37:30'); // first read of the BWW roundup: 04:37:45
const DTLI_FROM = at('05:50:00'); // DTLI's show page was first read at 05:52
const hasSource = (k, s) => NIGHT_REVIEWS[k][3].includes(s);
/** Reviews whose release time has passed, carried by `source`; an aggregator lists a review only once its page is up. */
const carried = (source, t, from = -Infinity) => (t < from ? [] : Object.keys(NIGHT_REVIEWS).filter((k) => hasSource(k, source) && RELEASE.get(k) <= t));

const a = (href, text) => `<a href="${href}">${text}</a>`;
const headline = (k) => `Review: Inter Alia, entry ${k}`;
const quote = (k) => `placeholder quote standing in for the critic's own sentence about Inter Alia, entry ${k}.`;

const PV_ART = 'https://playbill.com/article/reviews-what-do-the-critics-think-of-inter-alia-on-broadway';
const BWW_RR = 'https://www.broadwayworld.com/article/Review-Roundup-Rosamund-Pike-Stars-in-INTER-ALIA-on-Broadway-20261201';
const playbillPage = (t) => `<html><head><meta property="article:published_time" content="2026-12-02T04:30:00Z"></head><body>
  <article class="card">${a('https://playbill.com/article/related-story', 'Related story')}</article>
  <main><h1>Reviews: What Do the Critics Think of Inter Alia on Broadway?</h1><div class="prose">
  ${carried('playbill', t, PLAYBILL_FROM).map((k) => `<p><u>${a(U[k], `Outlet (${NIGHT_REVIEWS[k][1]})`)}</u></p>`).join('\n')}
  </div></main></body></html>`;
const bwwPage = (t) => `<html><body><main class="inner-page"><div class="disnep-area">
  ${carried('bww', t, BWW_FROM).map((k) => `<p>${NIGHT_REVIEWS[k][1]}, ${a(U[k], 'Outlet:')} ${quote(k)}</p>`).join('\n')}
  </div></main></body></html>`;
const rss = (items) => `<rss><channel>${items.map((k) => `<item><title>Inter Alia review: ${k}</title><link>${U[k]}</link><pubDate>${new Date(RELEASE.get(k)).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
const GN = (k) => `https://news.google.com/rss/articles/inter-alia-${k}`;
const gnewsRss = (items) => `<rss><channel>${items.map((k) => `<item><title>Broadway review: Inter Alia, with Rosamund Pike - ${k}</title><link>${GN(k)}</link><pubDate>${new Date(RELEASE.get(k)).toUTCString()}</pubDate><source url="${new URL(U[k]).origin}">${k}</source></item>`).join('')}</channel></rss>`;

/** The night's network at virtual time `now()`. Unknown URLs answer as on the night: a feed with nothing new, a 404 otherwise. */
function nightNetwork(now, { tribuneSection = laneSources.LANE_SECTION_INDEXES.chicagotribune } = {}) {
  const sections = { ...laneSources.T1_SECTION_INDEXES, ...laneSources.LANE_SECTION_INDEXES, chicagotribune: tribuneSection };
  const sectionOf = new Map(Object.entries(sections).map(([id, u]) => [u, id]));
  const feeds = new Set(Object.values(NIGHT_REVIEWS).flatMap(([, , , s]) => s.filter((x) => x.startsWith('feed:')).map((x) => x.slice(5))));
  const reads = [];
  const fetchText = async (url) => {
    const t = now();
    reads.push({ url, at: t });
    if (url === 'https://playbill.com/category/the-verdict') return `<html><body><main>${t >= PLAYBILL_FROM ? a(PV_ART, 'Reviews: What Do the Critics Think of Inter Alia on Broadway?') : ''}</main></body></html>`;
    if (url === PV_ART) { if (t < PLAYBILL_FROM) throw new Error(`404 ${url}`); return playbillPage(t); }
    if (url === 'https://www.broadwayworld.com/') return `<html><body>${t >= BWW_FROM ? a(BWW_RR, 'Review Roundup: Rosamund Pike Stars in INTER ALIA on Broadway') : ''}</body></html>`;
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

const FULL = 'The courtroom drama turns on a mother\'s conscience, and the central performance carries the evening. '.repeat(30);
/** A review page as the outlet serves it: dated (article:published_time), body a placeholder. */
const reviewPage = (k) => `<html><head><meta property="article:published_time" content="${new Date(RELEASE.get(k)).toISOString()}"><title>${headline(k)}</title></head><body><article><h1>${headline(k)}</h1><p>${FULL}</p></article></body></html>`;
const TB_PAGE = `<html><head><title>Talkin' Broadway Review: Inter Alia</title></head><body><h1>Inter Alia</h1>
  <p>Theatre Review by Howard Miller - December 1, 2026</p><p>${FULL}</p></body></html>`;

/** The lane's fetchPage on the night: review pages (each only once released) and the discovery pages. */
function nightPages(now, opts) {
  const net = nightNetwork(now, opts);
  const fetchPage = async (url, o = {}) => {
    if (/talkinbroadway\.com\/page\/world\//.test(url)) {
      if (d.canonicalUrl(url) !== d.canonicalUrl(U.talkinbroadway) || now() < RELEASE.get('talkinbroadway')) throw new Error(`404 not found: ${url}`);
      return { content: TB_PAGE };
    }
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8680-ia-'));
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
    const censusOutletIds = [...new Set(Object.keys(NIGHT_REVIEWS).filter((k) => hasSource(k, 'playbill') || hasSource(k, 'bww') || hasSource(k, 'dtli')).map((k) => resolveOutletFromUrl(U[k])?.outletId).filter(Boolean))];
    const closedAt = Math.max(Date.parse(EMBARGO) + 4 * 60 * MIN, end);
    const rec = grade.replayToPressNightRecord({ show: SHOW, night: NIGHT, embargoAt: EMBARGO, live, ledgerDir, reviewTextsDir, censusOutletIds, startedAt: T0, closedAt });
    const graded = grade.gradeReplay(rec, res);
    return {
      ...res, graded, live, firstLive, pushedAt, coexist, deploys: deployer.dispatches(), builds: site.builds.slice(), versions: site.versions.slice(), broadcasts, draftAt: draft ? draft.at : null, draft, tenthLiveAt,
      reads: pages.reads, end,
    };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { SHOW, NIGHT, EMBARGO, T0, MIN, at, BUILD_MS, CHECKOUT_MS, MIN_GAP_MS, NIGHT_REVIEWS, U, RELEASE, PV_ART, BWW_RR, nightNetwork, nightPages, createModelledSite, liveTimeline, replay };
