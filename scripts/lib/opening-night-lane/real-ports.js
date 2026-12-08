'use strict';
/**
 * Real publish ports for the opening-night lane (BRO-4823): the production side of publish.publishLaneReviews, which
 * otherwise only has the rehearsal's injected ports. One set of ports is bound to one show.
 *
 * Two checkouts are involved and they are not always the same file:
 *   - repoDir: the Broadwayscore checkout. The show-JSON generator reads repoDir/data/reviews.json. In CI that is a
 *     plain copy made by checkout-core-data; locally it is a symlink into the private data checkout.
 *   - coreDir: a git checkout of the private core-data repo, which is where reviews.json is committed and pushed.
 *
 * How a batch ships:
 *   updateReviews  merges the lane rows into repoDir/data/reviews.json (compare-and-swap file port) and remembers the
 *                  merge so it can be replayed.
 *   pushData       compare-and-swap against the remote, never a rebase: fetch, reset coreDir to the remote tip, replay
 *                  the remembered merges, commit, plain push; a rejected push starts over from the new tip. reviews.json
 *                  has 20+ writers and push-with-retry's `rebase -X theirs` can drop a concurrent writer's rows on a
 *                  line conflict in a 19 MB file, which is why that helper is not used here. It refuses to run if
 *                  coreDir has foreign uncommitted changes or unpushed commits, since the reset would discard them.
 *   regenShow      regenerates public/data/shows/{id}.json and reports any landed URL that is not in it.
 *   deploy         prebuild regenerates every show JSON from core data at build time. With
 *                  OPENING_NIGHT_LANE_DEPLOY_DISPATCH=1 (set by the night workflow) the publish dispatches vercel-deploy.yml
 *                  with source=lane-press-night, once per open dispatch (deploy-port.js); otherwise the core-data push waits
 *                  for the deploy gate's data-changed path on the 5-minute cron. Committing the show JSON to main would never
 *                  reach the site and would race rebuild-fast's commits.
 *   fetchLiveShow  the live site, cache-busted; publishLaneReviews' poll is the deploy verification.
 *   isLeased       read from the shared lease store, not the local leases.json (only `sync` writes that, so it is a
 *                  stale snapshot inside the lane), and only true when the live lease is held by this lane's holder.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const publish = require('./publish');
const leaseStore = require('./lease-store');
const { canonicalUrl } = require('./discovery');
const deployPort = require('./deploy-port');

const DEFAULT_BASE_URL = 'https://broadwayscorecard.com';
const BOT_IDENTITY = ['-c', 'user.name=opening-night-lane', '-c', 'user.email=opening-night-lane@users.noreply.github.com'];

/** Push errors can echo the authenticated clone URL (CI clones with a token in it); never pass that on to logs. */
const redact = (text) => String(text || '').replace(/\/\/[^@\s/]+@/g, '//***@').slice(0, 2000);

/**
 * BRO-7235 (owner decision BRO-5479, 2026-10-16: "A except for Broadway openings. I want to know then."): is the lane's
 * show a Broadway show? Fail-open like scripts/poller-failure-audience.js: only an id with a non-Broadway market suffix,
 * or a shows.json record whose category is set and is not 'broadway', says no. An unreadable shows.json says yes.
 */
function isBroadwayLaneShow(showId, repoDir) {
  if (/-(off-broadway|west-end|off-west-end)-\d{4}$/.test(String(showId || ''))) return false;
  try {
    // BRO-8107: the repo's own shows.json goes through the shared path (a test fixture via SHOWS_JSON_PATH); another repoDir is read as given
    const showsPath = path.resolve(repoDir) === path.resolve(__dirname, '..', '..', '..') ? require('../shows-json-path').showsJsonPath() : path.join(repoDir, 'data', 'shows.json');
    const doc = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    const list = Array.isArray(doc) ? doc : (doc && doc.shows) || [];
    const rec = list.find((x) => x && x.id === showId);
    if (rec && rec.category && rec.category !== 'broadway') return false;
  } catch { /* fail open: the owner asked to hear on Broadway nights */ }
  return true;
}

/**
 * BRO-8909 stage 3: the show's page slug (/show/<slug>), from shows.json like isBroadwayLaneShow. null when it cannot be
 * read: the store probe then stays off (store-live is an observation, never a requirement).
 */
function laneShowSlug(showId, repoDir) {
  try {
    const showsPath = path.resolve(repoDir) === path.resolve(__dirname, '..', '..', '..') ? require('../shows-json-path').showsJsonPath() : path.join(repoDir, 'data', 'shows.json');
    const doc = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    const list = Array.isArray(doc) ? doc : (doc && doc.shows) || [];
    const rec = list.find((x) => x && x.id === showId);
    return rec && typeof rec.slug === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(rec.slug) ? rec.slug : null;
  } catch { return null; }
}

function createRealPublishPorts({
  show, repoDir, coreDir, holder, baseUrl = DEFAULT_BASE_URL, remote = 'origin', branch = 'main', attempts = 5,
  now, exec = execFileSync, regen, readLeases = leaseStore.readRemote, fetchImpl, night, dispatchDeploy, page, autoFixFirstGate, env = process.env,
  durationsFile = path.join(__dirname, '..', '..', '..', 'data', 'audit', 'lane-deploy-durations.json'),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  for (const [k, v] of Object.entries({ show, repoDir, coreDir, holder })) if (!v) throw new Error(`real-ports: ${k} is required`);
  const siteFile = path.join(repoDir, 'data', 'reviews.json');
  const coreFile = path.join(coreDir, 'reviews.json');
  const sitePort = publish.createReviewsFilePort(siteFile);
  const regenerate = regen || publish.regenShowViaScript({ cwd: repoDir });
  const merges = []; // merges applied to the site file and not yet pushed

  const git = (args) => String(exec('git', [...BOT_IDENTITY, ...args], {
    cwd: coreDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }) || '').trimEnd(); // not trim(): porcelain status lines start with a space
  const gitOk = (args) => { try { git(args); return true; } catch { return false; } };
  const syncSiteFile = () => { if (fs.realpathSync(siteFile) !== fs.realpathSync(coreFile)) fs.copyFileSync(coreFile, siteFile); };

  // runLaneNight can have two batches in flight; both would fetch/reset the same checkout, so pushes run one at a time.
  let pushChain = Promise.resolve();
  function pushData() {
    const run = pushChain.then(pushOnce, pushOnce);
    pushChain = run.catch(() => {});
    return run;
  }

  async function pushOnce() {
    if (!merges.length) return { ok: true, stderr: '' };
    const foreign = git(['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean).filter((l) => l.slice(3) !== 'reviews.json');
    if (foreign.length) return { ok: false, stderr: `refusing to reset ${coreDir}: uncommitted changes (${foreign.slice(0, 3).join('; ')})` };
    const startSha = git(['rev-parse', 'HEAD']);
    let lastErr = '';
    for (let i = 0; i < attempts; i++) {
      try {
        git(['fetch', '--no-tags', '--quiet', remote, branch]);
        if (i === 0) {
          const ahead = Number(git(['rev-list', '--count', 'FETCH_HEAD..HEAD']));
          if (ahead > 0) return { ok: false, stderr: `refusing to reset ${coreDir}: ${ahead} unpushed commit(s)` };
        }
        git(['reset', '--hard', '--quiet', 'FETCH_HEAD']);
        const corePort = publish.createReviewsFilePort(coreFile);
        for (const fn of merges) await corePort.updateReviews(fn);
        git(['add', 'reviews.json']);
        if (gitOk(['diff', '--cached', '--quiet'])) { merges.length = 0; syncSiteFile(); return { ok: true, stderr: '', unchanged: true }; }
        git(['commit', '--quiet', '-m', `lane: ${show} reviews [skip ci]`]);
        git(['push', '--quiet', remote, `HEAD:${branch}`]);
        merges.length = 0;
        syncSiteFile();
        return { ok: true, stderr: '' };
      } catch (e) {
        lastErr = String((e && (e.stderr || e.message)) || e);
        if (i < attempts - 1) await sleep(2000 * (i + 1));
      }
    }
    // Leave no unpushed lane commit behind: the next batch's unpushed-commit guard would refuse every push after it.
    // The site file keeps the rows and `merges` keeps the replay, so the next batch retries the same data.
    try { git(['reset', '--hard', '--quiet', startSha]); } catch { /* the next batch's guards report the checkout state */ }
    return { ok: false, stderr: redact(lastErr) };
  }

  // Dispatch is opt-in so unit tests and local runs never start a deploy; the night workflow turns it on.
  const dispatcher = dispatchDeploy || (env.OPENING_NIGHT_LANE_DEPLOY_DISPATCH === '1' ? deployPort.ghDispatcher({ sleep, exec }) : null);
  // The path is built at run time on purpose: laneCodeFiles() follows literal require()s into the arm hash, and an alert
  // router edit must not disarm the lane (driver.test.mjs).
  // build-deps: ../owner-alert-router.js
  const pageAlert = page || ((o) => require(['..', 'owner-alert-router'].join('/')).routeAlert({ severity: 'critical', disposition: 'human', cooldownHours: 12, ...o }));
  // build-deps: ../auto-fix-first.js
  const autoFixGate = autoFixFirstGate || ((o) => require(['..', 'auto-fix-first'].join('/')).gate(o));
  // BRO-8909 W2c: the dispatch-to-live limit comes from measured durations (never below the old 13 minutes); any doubt = the constant.
  // build-deps: ./deploy-limit.js
  const deployLimit = require('./deploy-limit.js');
  const limit = deployLimit.computeDeployLimit(deployLimit.readDurationsFile(durationsFile), { now: typeof now === 'function' ? now() : Date.now() });
  // BRO-8908: night-wide cap on open lane builds, counted from the Actions API (fail-open). Only with the real gh dispatcher (an injected dispatchDeploy, as in unit tests, never calls the API).
  const inFlight = dispatcher && !dispatchDeploy && deployPort.nightCapEnabled(env) ? deployPort.ghInFlightCounter({ exec, repo: env.GITHUB_REPOSITORY }) : null;
  const deployer = dispatcher ? deployPort.createDeployPort({ show, night, dispatch: dispatcher, page: pageAlert, now, ceilingMs: limit.ms, inFlight }) : null;
  // BRO-8658: opt-in nudge of opening-night-broadcast.yml after each verified-live batch (draft only, coalesced).
  // build-deps: ../broadcast-dispatch.js
  const broadcaster = env.OPENING_NIGHT_LANE_BROADCAST_DISPATCH === '1' ? require(['..', 'broadcast-dispatch'].join('/')).createBroadcastDispatcher({ exec, now }) : null;
  // BRO-8909 W2a: opt-in (OPENING_NIGHT_LANE_STORE_REFRESH=shadow|on, default off) best-effort ask to the show-refresh
  // publisher, after the deploy dispatch and never blocking it. Only when a deploy dispatcher exists.
  // build-deps: ./store-refresh-port.js
  const storeRefreshPort = require('./store-refresh-port.js');
  const storeMode = storeRefreshPort.modeFromEnv(env);
  // Stage 3: in mode on, the lane watches the store-served page (store-live stage) and the port's watchdog re-asks once.
  const storeSlug = deployer && storeMode === storeRefreshPort.MODES.ON ? laneShowSlug(show, repoDir) : null;
  const storeFetch = storeSlug ? publish.fetchStoreLiveFrom(baseUrl, fetchImpl ? { fetchImpl } : {}) : null;
  // BRO-9013: a review row with the published score, not a bare URL anywhere on the page.
  const checkLive = storeFetch ? async (urls, scores) => publish.reviewsPresent(await storeFetch(storeSlug), urls, scores) : null;
  const storeRefresh = deployer ? storeRefreshPort.createStoreRefreshPort({ show, mode: storeMode, exec, sleep, now: now ? () => new Date(now()).getTime() : undefined, log: (m) => console.log(m), checkLive }) : null;
  let storeRefreshPending = Promise.resolve();
  const liveFetch = publish.fetchLiveShowFrom(baseUrl, fetchImpl ? { fetchImpl } : {});

  return {
    async updateReviews(fn) {
      const out = await sitePort.updateReviews(fn);
      merges.push(fn);
      return out;
    },
    pushData,
    async isLeased(s) {
      if (s !== show) return false;
      try {
        const { state } = readLeases({ repoDir });
        const t = now ? new Date(now()).getTime() : Date.now();
        // Any night: activeLeaseFor returns the first live lease for the show, which could be another holder's other night.
        return Object.entries((state && state.leases) || {}).some(([key, l]) => key.split('|')[0] === s && l && l.holder === holder && Date.parse(l.expiresAt) > t);
      } catch { return false; } // an unreadable lease store is not permission to publish
    },
    async regenShow(s, landedUrls = []) {
      await regenerate(s);
      const doc = JSON.parse(fs.readFileSync(path.join(repoDir, 'public', 'data', 'shows', `${s}.json`), 'utf8'));
      const present = new Set((doc.rv || []).map((x) => canonicalUrl(x && x.u)).filter(Boolean));
      return { missing: landedUrls.filter((u) => !present.has(canonicalUrl(u))) };
    },
    onVerifiedLive(info) { if (broadcaster) broadcaster.trigger(info); },
    deploy(args) {
      if (!deployer) return { shippedBy: 'core-data push (deploy gate data-changed path)' };
      const out = deployer.deploy(args); // never blocks: the dispatch itself is queued behind it
      // BRO-8909: the publisher ask runs on its own macrotask, after the deploy call has queued its dispatch, and its
      // failure is only logged. The night cap holds deploy dispatches, never this one (it is a cheap, independent run).
      if (storeRefresh) setImmediate(() => { storeRefreshPending = storeRefresh.refresh({ expectedUrls: args && args.expectedUrls, absentUrls: args && args.absentUrls, expectedScores: args && args.expectedScores }).catch(() => {}); });
      return out;
    },
    /** Resolves when the store refresh asked for so far has finished (tests, shutdown). */
    async settleStoreRefresh() { await new Promise((r) => setImmediate(r)); await storeRefreshPending; if (deployer) await deployer.idle(); },
    ...(storeFetch ? { async fetchStoreLive(s) { if (s !== show) throw new Error(`store probe: not this lane's show (${s})`); return storeFetch(storeSlug); } } : {}),
    async fetchLiveShow(s) {
      const doc = await liveFetch(s);
      if (deployer) await deployer.observe(doc);
      return doc;
    },
    async pageLiveTimeout({ show: s, night: n, missing, ms }) {
      // BRO-7232: auto-fix-first (BRO-5477). A slow build is normal, so a worker card is filed first and the owner is
      // emailed only when that fix does not hold. Any gate error means email now (same as notify-failure).
      // BRO-7235: a Broadway show emails right away anyway (owner decision BRO-5479; press-night-watchdog only observes
      // on lane nights, so this is the owner's only prompt signal). The card is still filed.
      const conditionKey = `lane-live-timeout:${s}:${n || night || 'night'}`;
      const title = `Lane publish for ${s} not live after ${Math.round(ms / 60000)} min`;
      const description = `${missing.length} review(s) pushed to core data are still missing from the live show JSON. The lane keeps its lease and re-queues them with the next batch.`;
      let gated = null;
      try { gated = await autoFixGate({ key: conditionKey, alertTitle: title, alertDescription: description }); } catch { gated = null; }
      if (gated && gated.email === false && !isBroadwayLaneShow(s || show, repoDir)) return;
      const sent = await pageAlert({
        disposition: 'human',
        conditionKey,
        title,
        description: gated && gated.preamble ? `${gated.preamble}\n\n${description}` : description,
      });
      // Mark the card escalated only when the email was delivered (an undelivered one must stay retryable).
      if (gated && typeof gated.markEscalated === 'function' && sent && sent.delivered) { try { await gated.markEscalated(); } catch { /* the email already went */ } }
    },
  };
}

module.exports = { DEFAULT_BASE_URL, createRealPublishPorts, isBroadwayLaneShow, laneShowSlug };
