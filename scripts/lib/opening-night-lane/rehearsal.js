'use strict';
/**
 * Opening-night lane rehearsal (BRO-4787, epic BRO-4210 phase 4: the epic's acceptance test).
 *
 * Replays a fixture (recorded or synthetic) through the lane's real path: discovery over the fixture pages, lane
 * review rows from the trust model, the publish path in dry-run against a local static server, and the ledger. The
 * verdict is ledger.rehearsalVerdict, plus the checks only the rehearsal can make: nothing unexpected was published,
 * no decoy leaked, and rows of other shows survived the merge.
 *
 * What is real here: the lane driver (lane-runner.js, shared with production), discovery, canonical keys, trust-model
 * rows, merge-by-key, the static-server deploy and the cache-busted live poll. What is stood in: the page fetches (the
 * fixture), the inline scorer (`scoreReview`, default the fixture's own score: the real one is BRO-4784), the public
 * JSON regeneration (a projection of reviews.json, which skips the generator's per-critic dedupe), and all LATENCY,
 * which is modelled (DEFAULT_LATENCY), so a time-to-live here is a budget check on assumptions, not a measurement.
 *
 * The arm gate: the lane arms for a real opening only if the last rehearsal on a RECORDED fixture passed, is recent and
 * ran this lane code (BRO-6619: a synthetic pass never arms). Otherwise it does not arm and the old pipeline runs
 * unchanged (design doc section 6).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ledger = require('./ledger');
const discovery = require('./discovery');
const publish = require('./publish');
const { runLaneNight } = require('./lane-runner');
const { laneAdapters } = require('./adapters');
const { resolveOutletFromUrl } = require('../review-normalization');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ARM_MAX_AGE_MS = 8 * DAY_MS; // weekly CI plus a day of slack

// Modelled per-stage costs, in virtual milliseconds. They are ASSUMPTIONS about production, so they live in one place:
// CI can replace them with observed numbers. The real deploy lags 20-30 minutes in bursts (root CLAUDE.md section 2);
// pass `latency: { deployMs: 25 * 60000 }` to see the lane fail the 20-minute bar, as it would on such a night.
// storeMs (BRO-8909 stage 3): dispatch of publish-show-refresh.yml to the store serving the page; measured median 187s,
// max 414s on 29 real runs, so 4 minutes is a slightly pessimistic typical night.
const DEFAULT_LATENCY = { passIntervalMs: 2 * 60 * 1000, fetchMs: 3000, scoreMs: 5000, regenMs: 30 * 1000, deployMs: 8 * 60 * 1000, cdnMs: 2 * 60 * 1000, pollMs: 15 * 1000, storeMs: 4 * 60 * 1000 };
// The fast path's own bar: the batch's publish dispatch -> on the store-served show page (lane batching is upstream of it).
const STORE_BAR_MS = 5 * 60 * 1000;

function summaryReviews(events) {
  return ledger.reviewStates(events).map((r) => ({ reviewKey: r.reviewKey, live: r.firstAt['verified-live'] || null }));
}

/**
 * The production adapter list (adapters.js), on the rehearsal clock. The fixture serves no search engine and no Google
 * News decoder; Show Score reads the page the fixture's showScoreUrlMap names.
 */
function buildAdapters(fixture, now) {
  const { feeds = [], outlets = [], showScoreUrlMap = {} } = fixture.adapters || {};
  return laneAdapters({ showScoreGuards: { urlMap: showScoreUrlMap, allShows: [fixture.show] }, adaptersConfig: { feeds, outlets }, search: async () => [], decodeImpl: null, now, fetchGated: async () => null });
}

// BRO-6619: lane code that lives outside this folder, repo-relative. The night entry and the live workflow are hashed as
// files, not walked: the entry requires the alert router (~44 Linear/notify files, see driver.js buildRealLaneDeps).
// The scorer is hashed with the scripts/llm-scoring .ts files it imports (prompts, config, the per-model scorers); its
// scripts/lib .js requires are left out, as the rehearsal stubs the scorer and an edit there would only churn the
// record (BRO-6276), except scripts/lib/models.js: it names the models the night scores with, and a swap must disarm. The shadow entry stays out on purpose (opening-night-lane-shadow.js header). The Browserbase
// route (browserbase-fetch.js, BRO-6073) is in this folder, so the folder walk already covers it.
const LANE_EXTRA_FILES = ['scripts/opening-night-lane.js', 'scripts/opening-night-lane-rehearse.js', '.github/workflows/opening-night-lane-live.yml', 'scripts/lib/models.js', 'scripts/llm-scoring/comparative-core.ts'];
const LANE_SCORER_ROOT = 'scripts/llm-scoring/ensemble-scorer.ts';

/**
 * The lane's code: every .js file in its folder plus everything they require, transitively, through relative paths
 * (merge-reviews-json, review-normalization, the feed parsers...), plus LANE_EXTRA_FILES and the scorer's .ts graph.
 * A change to ANY of them changes the hash, so the record only arms the code that passed it. Walking the require graph
 * keeps this honest as the lane grows new deps. Extras missing from the tree are skipped (a temp-dir lane has none);
 * the real tree is pinned to include all of them (tests/unit/lane-arm-decision.test.mjs).
 */
function laneCodeFiles(dir = __dirname) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file) || !fs.existsSync(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const base = path.resolve(path.dirname(file), m[1]);
      const hit = [base, `${base}.js`, path.join(base, 'index.js')].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
      if (hit && hit.endsWith('.js')) walk(hit);
    }
  };
  const walkTs = (file) => {
    if (seen.has(file) || !fs.existsSync(file)) return;
    seen.add(file);
    // `import x from`, `import type`, `export ... from` and a bare `import './x'` all end in from/import + the path.
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\b(?:from|import)\s+['"](\.\/[^'"]+)['"]/g)) {
      const base = path.resolve(path.dirname(file), m[1]);
      const hit = [base, `${base}.ts`].find((f) => f.endsWith('.ts') && fs.existsSync(f) && fs.statSync(f).isFile());
      if (hit) walkTs(hit);
    }
  };
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) walk(path.join(dir, f));
  const root = path.resolve(dir, '..', '..', '..');
  for (const rel of LANE_EXTRA_FILES) { const f = path.join(root, rel); if (fs.existsSync(f)) seen.add(f); }
  walkTs(path.join(root, LANE_SCORER_ROOT));
  return [...seen].sort();
}

function laneCodeHash(dir = __dirname) {
  const h = crypto.createHash('sha256');
  const root = path.resolve(dir, '..', '..', '..');
  for (const f of laneCodeFiles(dir)) { h.update(path.relative(root, f)); h.update(fs.readFileSync(f)); }
  return h.digest('hex').slice(0, 16);
}

/**
 * @param {object} args
 *   fixture {show:{id,title}, night, openingDate?, pages, waves?, flaky?, expectedErrors? (substrings of adapter errors the
 *   fixture plans; any other adapter error fails the rehearsal), reviews[], expectedKeys[], adapters, decoys[]}
 *   workDir? (a temp dir by default; removed unless keep), keep?, scoreReview?(row, entry), regenShow?(showId),
 *   startAt? ISO (virtual clock start; default 22:00 ET on the night), latency? (overrides DEFAULT_LATENCY), maxMs
 * @returns {Promise<{pass, verdict, checks, summary, workDir?}>}
 */
/**
 * BRO-8909 stage 3: a fake show-refresh store behind the real store-refresh port. The port runs as in production (mode,
 * coalescing, removal-only skip, watchdog) with a recording exec; a write dispatch makes its expectedUrls visible on the
 * fake store-served page storeMs later. Timers run on virtual time: a timer fires when a later deploy or the end of the
 * night passes its due time. Shadow and off never make anything visible.
 */
function createFakeStore({ show, mode, storeMs }) {
  const storeRefreshPort = require('./store-refresh-port');
  const visibleAt = new Map(); // canonical url -> virtual ms
  const dispatches = [];
  const timers = [];
  let t = 0;
  const pushed = new Set(); // every URL a batch has pushed to core data so far
  const exec = (cmd, args) => {
    const field = (k) => { const i = args.findIndex((a, j) => args[j - 1] === '-f' && a.startsWith(`${k}=`)); return i >= 0 ? args[i].slice(k.length + 1) : null; };
    const write = field('write') === 'true';
    dispatches.push({ at: t, write, shows: field('shows'), source: field('source') });
    // The publisher reads core data when it starts, so a write run carries everything pushed so far (a coalesced batch too).
    if (write) for (const c of pushed) if (!visibleAt.has(c)) visibleAt.set(c, t + storeMs);
    return '';
  };
  const urlsAt = (at) => new Set([...visibleAt].filter(([, v]) => v <= at).map(([u]) => u));
  const port = storeRefreshPort.createStoreRefreshPort({
    show, mode, exec, sleep: async () => {}, now: () => t,
    setTimer: (fn, ms) => { timers.push({ fn, due: t + ms }); },
    checkLive: mode === storeRefreshPort.MODES.ON ? async (urls) => urls.every((u) => urlsAt(t).has(discovery.canonicalUrl(u))) : null,
  });
  async function runDue(until) {
    for (;;) {
      timers.sort((a, b) => a.due - b.due);
      if (!timers.length || timers[0].due > until) return;
      const next = timers.shift();
      t = next.due;
      await next.fn();
    }
  }
  return {
    async refresh(at, args) {
      await runDue(at); t = at;
      for (const u of (args && args.expectedUrls) || []) { const c = discovery.canonicalUrl(u); if (c) pushed.add(c); }
      return port.refresh(args);
    },
    async finish(at) { await runDue(at); },
    // Only mode on watches the store (as real-ports does).
    fetchStoreLive: mode === storeRefreshPort.MODES.ON ? async (at) => ({ via: 'store', urls: urlsAt(at) }) : null,
    dispatches, stats: () => port.stats(),
  };
}

async function runRehearsal({ fixture, workDir, keep = false, scoreReview, regenShow, startAt, latency = {}, maxInflight, maxMs = ledger.DEFAULT_MAX_MS, storeRefresh = 'off', storeBarMs = STORE_BAR_MS } = {}) {
  if (!fixture || !fixture.show || !fixture.pages || !Array.isArray(fixture.reviews) || !Array.isArray(fixture.expectedKeys)) throw new Error('rehearsal: fixture needs show, pages, reviews and expectedKeys');
  const lat = { ...DEFAULT_LATENCY, ...latency };
  const { show, night } = fixture;
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'lane-rehearsal-'));
  const ledgerDir = path.join(dir, 'ledger');
  const reviewsFile = path.join(dir, 'reviews.json');
  const publicDir = path.join(dir, 'public');
  const liveDir = path.join(dir, 'live');
  fs.mkdirSync(path.join(publicDir, 'data', 'shows'), { recursive: true });
  fs.mkdirSync(liveDir, { recursive: true });
  const OTHER = 'rehearsal-bystander-2026';
  const bystanders = [
    { showId: OTHER, outlet: 'Time Out', criticName: 'Bystander One', url: 'https://example.com/bystander-1', assignedScore: 70, contentTier: 'complete' },
    { showId: OTHER, outlet: 'Guardian', criticName: 'Bystander Two', url: 'https://example.com/bystander-2', assignedScore: 80, contentTier: 'complete' },
  ];
  fs.writeFileSync(reviewsFile, JSON.stringify({ _meta: { lastUpdated: 'rehearsal' }, reviews: bystanders }, null, 2));

  // Virtual clock: reading it never advances it. Only modelled work (wait) does.
  const startMs = Date.parse(startAt || `${night}T22:00:00-04:00`);
  let t = startMs;
  const now = () => t;
  const wait = async (ms) => { t += ms; };
  const server = await publish.startStaticServer(liveDir);
  try {
    // Pages as a function of virtual time (late additions) with transient failures.
    const failuresLeft = { ...(fixture.flaky || {}) };
    const fetchText = async (url) => {
      if (failuresLeft[url] > 0) { failuresLeft[url] -= 1; throw new Error(`503 ${url}`); }
      let page = fixture.pages[url];
      for (const w of fixture.waves || []) if (t - startMs >= w.afterMs && url in w.pages) page = w.pages[url];
      if (page === undefined) throw new Error(`404 ${url}`);
      return page;
    };
    const byKey = new Map(fixture.reviews.map((r) => [discovery.canonicalUrl(r.url), r]));
    const unexpected = new Set();
    const fetchReview = async (cand) => {
      const entry = byKey.get(cand.key);
      if (!entry) { unexpected.add(cand.key); throw new Error('not in fixture'); }
      const reg = resolveOutletFromUrl(cand.url);
      return { outletId: entry.outletId, outlet: (reg && reg.displayName) || entry.outletId, criticName: entry.criticName, fullText: entry.text, aggregator: entry.aggregator || {}, publishDate: entry.publishDate, score: entry.score };
    };

    const projectShow = async (id) => {
      const doc = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
      fs.writeFileSync(path.join(publicDir, 'data', 'shows', `${id}.json`), JSON.stringify({ id, rv: doc.reviews.filter((r) => r.showId === id).map((r) => ({ o: r.outlet, cn: r.criticName, s: r.assignedScore, u: r.url })) }));
    };
    const liveFetch = publish.fetchLiveShowFrom(server.baseUrl);
    // Each publish batch runs on its own forked virtual timeline, so discovery keeps its cadence while a deploy lags.
    const forkClock = (startMs) => { let c = startMs; return { now: () => c, wait: async (ms) => { c += ms; } }; };
    const store = storeRefresh === 'off' ? null : createFakeStore({ show: show.id, mode: storeRefresh, storeMs: lat.storeMs });
    // Deploys that finished by a given virtual time, newest dispatch wins (an older build never overwrites a newer one).
    let deploySeq = 0;
    let shippedSeq = 0;
    const shipments = [];
    const shipUntil = (at) => {
      for (const d of shipments.filter((x) => x.at <= at && x.seq > shippedSeq).sort((a, b) => a.seq - b.seq)) {
        fs.mkdirSync(path.join(liveDir, 'data', 'shows'), { recursive: true });
        fs.writeFileSync(path.join(liveDir, 'data', 'shows', `${show.id}.json`), d.snap);
        shippedSeq = d.seq;
      }
    };
    const makePublishPorts = (clock) => {
      let visibleAt = Infinity;
      return {
        ...publish.createReviewsFilePort(reviewsFile),
        regenShow: async (id) => { await clock.wait(lat.regenMs); return (regenShow || projectShow)(id); },
        // Like the real port, deploy() only dispatches and returns (BRO-8909 stage 3: the lane must be polling while the
        // deploy builds, or the store-live stage could never be seen before it). The build reads the data as of the
        // dispatch, ships deployMs later, and the CDN catches up cdnMs after that.
        deploy: async (args) => {
          const seq = ++deploySeq;
          const snap = fs.readFileSync(path.join(publicDir, 'data', 'shows', `${show.id}.json`));
          visibleAt = clock.now() + lat.deployMs + lat.cdnMs;
          shipments.push({ seq, at: clock.now() + lat.deployMs, snap });
          if (store) await store.refresh(clock.now(), args); // the publisher ask goes out beside the deploy dispatch
        },
        fetchLiveShow: async (id) => { shipUntil(clock.now()); return clock.now() >= visibleAt ? liveFetch(id) : { rv: [] }; },
        ...(store && store.fetchStoreLive ? { fetchStoreLive: async () => store.fetchStoreLive(clock.now()) } : {}),
      };
    };

    const run = await runLaneNight({
      show, night, openingDate: fixture.openingDate, timeZone: fixture.timeZone, adapters: buildAdapters(fixture, now), fetchText, ledgerDir,
      fetchReview, scoreReview: scoreReview || ((row, fetched) => fetched.score), makePublishPorts, forkClock, maxInflight, dryRun: true,
      settleComparative: async () => ({ changed: [], unsettled: [] }), // BRO-7283: the rehearsal runs the settle call path with a no-op pass
      reviewTextsDir: path.join(dir, 'review-texts'),
      now, wait, latency: lat, passIntervalMs: lat.passIntervalMs, windowMs: Math.max(45 * 60 * 1000, ...(fixture.waves || []).map((w) => w.afterMs + 15 * 60 * 1000)), startedAt: startMs, pollMs: lat.pollMs, publishTimeoutMs: maxMs,
    });

    if (store) await store.finish(t + 60 * 60 * 1000);
    const read = ledger.readLedger(ledgerDir, show.id, night);
    const verdict = ledger.rehearsalVerdict(read.events, { expectedKeys: fixture.expectedKeys, maxMs, corrupt: read.corrupt });
    const finalDoc = JSON.parse(fs.readFileSync(reviewsFile, 'utf8'));
    const ledgerKeys = new Set(read.events.map((e) => e.reviewKey));
    const decoyLeaks = (fixture.decoys || []).filter((u) => ledgerKeys.has(discovery.canonicalUrl(u) || u) || finalDoc.reviews.some((r) => r.url === u));
    // A syndicated copy next to its live primary is a duplicate the site never shows (BRO-5993): it must not go live.
    const liveKeys = new Set(read.events.filter((e) => e.stage === 'verified-live').map((e) => e.reviewKey));
    const syndicationLeaks = (fixture.syndicatedCopies || []).filter((k) => liveKeys.has(k) || finalDoc.reviews.some((r) => discovery.canonicalUrl(r.url) === k));
    const bystandersSurvived = bystanders.every((b) => finalDoc.reviews.some((r) => r.showId === b.showId && r.url === b.url));
    const timedOut = run.published.some((p) => p.timedOut);
    // The bar the owner cares about is page-to-live, not discovery-to-live: a review that sat on its page while the lane
    // was busy still counts. Each fixture review knows when its page showed it.
    const appears = new Map(fixture.reviews.map((r) => [discovery.canonicalUrl(r.url), (r.appearsAfterMs || 0)]));
    const pageToLiveSlow = summaryReviews(read.events).filter((r) => r.live && appears.has(r.reviewKey) && Date.parse(r.live) - (startMs + appears.get(r.reviewKey)) > maxMs).map((r) => ({ reviewKey: r.reviewKey, ms: Date.parse(r.live) - (startMs + appears.get(r.reviewKey)) }));
    // Every adapter the production lane runs is served (BRO-5201), so an error the fixture did not plan (its flaky pages,
    // or fixture.expectedErrors patterns) is a broken adapter, not background noise.
    // A flaky page excuses only its own transient 503 (the exact URL, not a longer one it prefixes, and not any other error
    // that merely mentions it); expectedErrors stay explicit substrings.
    const esc = (u) => u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const planned = [
      ...Object.keys(fixture.flaky || {}).map((u) => new RegExp(`(^|: )503 ${esc(u)}$`)),
      ...(fixture.expectedErrors || []).map((p) => ({ test: (s) => s.includes(p) })),
    ];
    const adapterErrors = run.errors.filter((e) => !planned.some((p) => p.test(String(e.error || ''))));
    // BRO-8909 stage 3 store checks. off: no dispatch. shadow: dispatches, every one write=false, nothing store-live.
    // on: every dispatch is a lane write for this show only, and every live review was store-live first, within storeBarMs
    // of the batch's publish dispatch.
    let storeCheck = null;
    if (store || storeRefresh === 'off') {
      const states = ledger.reviewStates(read.events);
      const live = states.filter((r) => r.firstAt['verified-live']);
      const storeLiveKeys = states.filter((r) => r.firstAt['store-live']).map((r) => r.reviewKey);
      const dispatches = store ? store.dispatches : [];
      const problems = [];
      if (storeRefresh === 'off' && dispatches.length) problems.push('off-dispatched');
      if (storeRefresh !== 'off' && !dispatches.length && live.length) problems.push('no-dispatch');
      if (dispatches.some((d) => d.source !== 'lane-press-night' || d.shows !== show.id)) problems.push('dispatch-scope');
      if (storeRefresh === 'shadow' && dispatches.some((d) => d.write)) problems.push('shadow-wrote');
      if (storeRefresh !== 'on' && storeLiveKeys.length) problems.push('store-live-without-writes');
      const storeSlow = [];
      if (storeRefresh === 'on') {
        if (dispatches.some((d) => !d.write)) problems.push('on-without-write');
        for (const r of live) {
          const s = r.firstAt['store-live'];
          if (!s) { problems.push(`never-store-live:${r.reviewKey}`); continue; }
          if (Date.parse(s) > Date.parse(r.firstAt['verified-live'])) problems.push(`store-after-deploy:${r.reviewKey}`);
          // Gate on the part the store path owns: the batch's publish (deployed stage = the dispatch) -> store-live. Found ->
          // store (discovered -> store-live, the card's headline number) also carries the lane's batching, so it is reported.
          const ms = r.firstAt.deployed ? Date.parse(s) - Date.parse(r.firstAt.deployed) : null;
          if (ms === null || ms > storeBarMs) storeSlow.push({ reviewKey: r.reviewKey, ms });
        }
      }
      const ttls = live.map((r) => (appears.has(r.reviewKey) && r.firstAt['store-live'] ? Date.parse(r.firstAt['store-live']) - (startMs + appears.get(r.reviewKey)) : null)).filter((v) => v !== null).sort((a, b) => a - b);
      const found = live.map((r) => r.storeTtlMs).filter((v) => v !== null).sort((a, b) => a - b);
      const deployFound = live.map((r) => r.ttlMs).filter((v) => v !== null).sort((a, b) => a - b);
      const mid = (a) => (a.length ? a[Math.floor((a.length - 1) / 2)] : null);
      storeCheck = { mode: storeRefresh, foundToStoreMedianMs: mid(found), foundToStoreMaxMs: found.length ? found[found.length - 1] : null, foundToDeployMedianMs: mid(deployFound), dispatches: dispatches.length, writes: dispatches.filter((d) => d.write).length, stats: store ? store.stats() : null, storeLive: storeLiveKeys.length, live: live.length, pageToStoreMedianMs: ttls.length ? ttls[Math.floor((ttls.length - 1) / 2)] : null, pageToStoreMaxMs: ttls.length ? ttls[ttls.length - 1] : null, storeSlow, problems, pass: problems.length === 0 && storeSlow.length === 0 };
    }
    const checks = { unexpected: [...unexpected], decoyLeaks, syndicationLeaks, bystandersSurvived, errors: run.errors, adapterErrors, timedOut, passes: run.passes, pageToLiveSlow, modelled: lat, store: storeCheck };
    const pass = verdict.pass && adapterErrors.length === 0 && unexpected.size === 0 && decoyLeaks.length === 0 && syndicationLeaks.length === 0 && bystandersSurvived && !timedOut && pageToLiveSlow.length === 0 && (!storeCheck || storeCheck.pass);
    return { pass, verdict, checks, summary: ledger.summarize(read.events), run, workDir: keep ? dir : null };
  } finally {
    await server.close();
    if (!keep && !workDir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Persist the outcome the arm gate reads. Failures are trimmed: the record is small and safe to commit. */
function recordRehearsal(file, result, { at = Date.now(), kind = 'synthetic', laneHash = null, error = null } = {}) {
  const rec = { at: new Date(at).toISOString(), pass: result.pass === true, kind, laneHash, ...(error ? { error: String(error).slice(0, 300) } : {}), checked: result.verdict && result.verdict.checked, failures: ((result.verdict && result.verdict.failures) || []).slice(0, 10), checks: result.checks ? { unexpected: result.checks.unexpected.length, adapterErrors: (result.checks.adapterErrors || []).length, decoyLeaks: result.checks.decoyLeaks.length, bystandersSurvived: result.checks.bystandersSurvived, timedOut: result.checks.timedOut, ...storeSummary(result.checks.store) } : null };
  // BRO-6276: the record is committed to main on every scripts/lib push (~54 commits a day, nearly all a new
  // `at` only), and every one of them races the land queue's push. Keep the file as it is when only `at` would
  // change and it is still fresh; the arm gate allows 8 days, so a pass up to 1 day old arms exactly the same.
  if (!shouldRewriteRehearsalRecord(readRehearsalRecord(file), rec, { now: at })) return readRehearsalRecord(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return rec;
}

const REHEARSAL_REFRESH_MS = DAY_MS;

/**
 * Whether a new rehearsal record must replace the one on disk. Anything but the timestamp differing (a failure, a
 * crash, new lane code, other counts) always rewrites, as does a previous record that is missing, unreadable or older
 * than REHEARSAL_REFRESH_MS. Pure.
 */
function shouldRewriteRehearsalRecord(prev, next, { now = Date.now() } = {}) {
  if (!prev || typeof prev !== 'object') return true;
  const prevAt = Date.parse(prev.at);
  if (!Number.isFinite(prevAt) || now - prevAt >= REHEARSAL_REFRESH_MS || prevAt > now) return true;
  const strip = ({ at: _at, ...rest }) => JSON.stringify(rest);
  return strip(prev) !== strip(JSON.parse(JSON.stringify(next)));
}

function readRehearsalRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// BRO-6619: only a rehearsal on a fixture recorded from a real opening can arm a real publish. The synthetic fixture
// keeps running weekly as the lane's health check, but its shapes are invented, so it never arms. Allowlist, not
// "anything but synthetic": a missing or misspelt kind fails closed. The kind is whatever the record's author wrote,
// so it carries the same trust as `pass` (only the rehearse CLI writes it; the file lives on main).
const ARMING_REHEARSAL_KINDS = new Set(['recorded']);

/**
 * Where the record of a rehearsal kind lives. One file per kind, so the weekly synthetic run never overwrites the
 * recorded record the arm gate reads. The synthetic one keeps its historical name.
 */
// BRO-8909: a store-refresh rehearsal (shadow/on) keeps its store verdict in the record; off adds nothing, so the weekly
// health record keeps its shape.
function storeSummary(store) {
  if (!store || store.mode === 'off') return {};
  const { mode, pass, dispatches, writes, storeLive, live, foundToStoreMedianMs, foundToStoreMaxMs, foundToDeployMedianMs } = store;
  return { store: { mode, pass, dispatches, writes, storeLive, live, foundToStoreMedianMs, foundToStoreMaxMs, foundToDeployMedianMs, problems: store.problems.slice(0, 10), storeSlow: store.storeSlow.length } };
}

function rehearsalRecordFile(repoDir, kind = 'synthetic') {
  if (!/^[a-z][a-z0-9-]*$/.test(String(kind))) throw new Error(`rehearsal: bad record kind ${kind}`);
  return path.join(repoDir, 'data', 'audit', kind === 'synthetic' ? 'lane-rehearsal.json' : `lane-rehearsal-${kind}.json`);
}

/**
 * Whether the lane may arm for a real opening. No record, a failed record, a rehearsal not on a recorded fixture, an
 * unreadable date, a record older than maxAgeMs or one from other lane code all mean "do not arm": the old pipeline
 * runs unchanged. Pure.
 * @returns {{arm: boolean, reason: string}}
 */
function armDecision(record, { now = Date.now(), maxAgeMs = DEFAULT_ARM_MAX_AGE_MS, laneHash } = {}) {
  if (!record || typeof record !== 'object') return { arm: false, reason: 'no-rehearsal-record' };
  if (record.pass !== true) return { arm: false, reason: 'last-rehearsal-failed' };
  if (!(Number.isFinite(record.checked) && record.checked > 0)) return { arm: false, reason: 'rehearsal-checked-nothing' };
  if (!ARMING_REHEARSAL_KINDS.has(record.kind)) return { arm: false, reason: 'no-recorded-rehearsal' };
  if (!(Number.isFinite(maxAgeMs) && maxAgeMs > 0)) return { arm: false, reason: 'bad-max-age' }; // fail closed: NaN would make every record fresh
  const at = Date.parse(record.at);
  if (!Number.isFinite(at)) return { arm: false, reason: 'rehearsal-date-unreadable' };
  if (at > now + 5 * 60 * 1000) return { arm: false, reason: 'rehearsal-dated-in-the-future' };
  if (now - at > maxAgeMs) return { arm: false, reason: 'rehearsal-stale' };
  // The record only vouches for the code that passed it: a lane change since then means rehearse again.
  if (laneHash !== undefined && record.laneHash !== laneHash) return { arm: false, reason: 'lane-changed-since-rehearsal' };
  return { arm: true, reason: 'last-rehearsal-passed' };
}

module.exports = { STORE_BAR_MS, createFakeStore, ARMING_REHEARSAL_KINDS, LANE_EXTRA_FILES, LANE_SCORER_ROOT, rehearsalRecordFile, DEFAULT_ARM_MAX_AGE_MS, DEFAULT_LATENCY, laneCodeFiles, laneCodeHash, runRehearsal, recordRehearsal, readRehearsalRecord, shouldRewriteRehearsalRecord, REHEARSAL_REFRESH_MS, armDecision, buildAdapters };
