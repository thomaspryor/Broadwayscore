#!/usr/bin/env node
/**
 * gap-recovery-driver.js — BRO-7171 Stage 2 (PILOT) of the zero-gap
 * review-text recovery engine. Picks open text gaps from the classifier
 * (text-gap-classify), chooses one strategy per review from the strategy table
 * (gap-strategy-table), fetches a candidate text (gap-strategies) and sends it
 * through the single acceptance gate + locked write (gap-acceptance), then
 * lands the files through the scoped checkpoint (review-texts-checkpoint).
 * Every attempt is a row in data/audit/gap-recovery-attempts.jsonl
 * (gap-recovery-ledger); a 'recovered' row is written ONLY from the
 * checkpoint's onLanded callback, i.e. once the text is on origin/main.
 *
 * Stage 2 never sets a terminal state and is not scheduled (Stage 3).
 *
 * Usage:
 *   node scripts/gap-recovery-driver.js --dry-run                     # plan for every open gap, writes nothing
 *   node scripts/gap-recovery-driver.js --dry-run --outlet=thestage --verbose
 *   node scripts/gap-recovery-driver.js --limit=20 --outlet=thestage  # live
 *   node scripts/gap-recovery-driver.js --limit=20 --outlet=daily-mail,mail-on-sunday --class=NO_URL --strategy=URL_REDISCOVER
 *   node scripts/gap-recovery-driver.js --reconcile [--dry-run]        # reopen 'recovered' rows whose recovered text is no longer on disk
 *   node scripts/gap-recovery-driver.js --retry-pending                 # push earlier checkpoints that could not be pushed, record their landings (BRO-7702)
 *
 * Options: --class=A,B  --show=ID  --review=SHOW/FILE.json,... (only these reviews; to re-measure a run's own set)  --strategy=X (only this strategy)  --recent-only  --historic-only
 *          --verbose (dry run: one line per candidate)  --json=PATH (dry run: plan to a file outside the repo)
 *          --summary=PATH (run stats as JSON, read by scripts/gap-recovery-nightly.js)
 *          --fresh-first (BRO-8277: gaps with no try of any kind, ledger or pre-ledger, before every retry)
 *          --shard=i/N (BRO-8739: only reviews whose reviewKey hashes to shard i; used by gap-url-find-sweep.js)
 * Exit codes: 0 ok, 1 failed (incl. push failure), 2 refused live env, 3 another recovery run holds the run lock.
 * Env:
 *   GAP_RECOVERY_DISABLED=1 (or ~/.broadwayscore-state/gap-recovery-disabled)  kill switch
 *   GAP_RECOVERY_DAILY_CEILING=N   accepted reviews per UTC day (default 40)
 *   GAP_RECOVERY_RUN_CEILING=N     accepted reviews in THIS run instead (the nightly job sets it)
 *   BD_REQ_BUDGET (default 25), SERP_QUERY_BUDGET (default 60): per-run spend caps
 *   TIME_BUDGET_MIN (default 60)   REVIEW_TEXTS_DIR   GAP_RECOVERY_LEDGER_PATH
 */
'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/cli-help').exitOnHelp(module);

// Spend caps BEFORE any scraper/url-discovery module loads (they read env at call time,
// but set early so every path sees them).
if (!process.env.BD_REQ_BUDGET) process.env.BD_REQ_BUDGET = '25';
if (!process.env.SERP_QUERY_BUDGET) process.env.SERP_QUERY_BUDGET = '60';

const fs = require('fs');
const os = require('os');
const path = require('path');

const L = require('./lib/gap-recovery-ledger');
const PO = require('./lib/gap-plan-order');
const SRG = require('./lib/gap-settled-retry-gap'); // BRO-9487
const CC = require('./lib/gap-corroborated-complete');
const RE = require('./lib/gap-route-exhaustion');
const { PERMANENT_SKIPS } = require('./lib/gap-open-disposition');
const { STRATEGY_FLAGS, selectStrategy, compareCandidates, storedUrlWorthRetry, collectorRefetchGate } = require('./lib/gap-strategy-table');

function arg(name, def = null) {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}
const flag = (name) => process.argv.slice(2).includes(`--${name}`);
const list = (v) => (v ? new Set(v.split(',').map((s) => s.trim()).filter(Boolean)) : null);

// Pilot hook (BRO-7943): GAP_PILOT_ENABLE=URL_REDISCOVER turns a flagged-off
// strategy on for ONE manual run, so its acceptance rate can be measured against
// the 30% bar without editing the table. Never set by the nightly.
const FLAGS = Object.fromEntries(Object.entries(STRATEGY_FLAGS).map(([k, v]) => [k, (process.env.GAP_PILOT_ENABLE || '').split(',').includes(k) ? { ...v, enabled: true } : v]));

const OPTS = {
  dryRun: flag('dry-run'),
  reconcile: flag('reconcile'),
  retryPending: flag('retry-pending'),
  verbose: flag('verbose'),
  limit: parseInt(arg('limit', '0'), 10) || 0,
  outlets: list(arg('outlet')),
  classes: list(arg('class')),
  show: arg('show'),
  reviews: require('./lib/review-key-filter').parseReviewKeys(process.argv.slice(2)),
  only: arg('strategy'),
  recentOnly: flag('recent-only'),
  historicOnly: flag('historic-only'),
  freshFirst: flag('fresh-first'), // BRO-8277: never-tried gaps before every retry, across bands
  // BRO-8739: --shard=i/N plans only the reviews whose reviewKey hashes to shard i (gap-url-find-sweep.js
  // runs N of these side by side; disjoint shards = no two processes on one review file).
  shard: require('./lib/gap-url-find-sweep').parseShard(arg('shard')),
  jsonOut: arg('json'),
  summaryOut: arg('summary'),
  timeBudgetMs: PO.runBudgetMin() * 60000, // same reader as the URL_FIND slice (BRO-7986)
};

const ROOT = path.join(__dirname, '..');
const RUN_ID = `${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${os.hostname().split('.')[0]}-${process.pid}`;

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function showsPath() {
  if (process.env.SHOWS_JSON_PATH) return process.env.SHOWS_JSON_PATH;
  const local = path.join(ROOT, 'data', 'shows.json');
  return fs.existsSync(local) ? local : path.join(os.homedir(), 'broadway-scorecard-data', 'shows.json');
}

const LABELS = {
  REFETCH_FREE: { fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 'gap-recovery-refetch-free', contentTierReasonFallback: 'Recovered by the gap-recovery driver (free refetch)' },
  ARCHIVE: { fetchMethod: 'gap-recovery-wayback-earliest', sourceMethod: 'gap-recovery-archive', contentTierReasonFallback: 'Recovered by the gap-recovery driver (earliest Wayback capture)' },
  URL_REDISCOVER: { fetchMethod: 'gap-recovery-url-rediscover', sourceMethod: 'gap-recovery-url-rediscover', contentTierReasonFallback: 'Recovered by the gap-recovery driver (url rediscovery)', urlDiscoveryMethod: 'google-serp' },
  URL_FIND: { fetchMethod: 'gap-recovery-url-find', sourceMethod: 'gap-recovery-url-find', contentTierReasonFallback: 'Recovered by the gap-recovery driver (original url found)', urlDiscoveryMethod: 'gap-url-find' },
  PAID_FETCH: { fetchMethod: 'gap-recovery-paid-fetch', sourceMethod: 'gap-recovery-paid-fetch', contentTierReasonFallback: 'Recovered by the gap-recovery driver (paid fetch)' },
};

/** Days since the show opened (previews if no opening date); null when undated. */
function showAgeDays(show) {
  const t = Date.parse((show && (show.openingDate || show.previewsStartDate)) || '');
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / 86400000) : null;
}

/** Build the candidate list with a strategy per review (no writes). */
function planCandidates({ dir, shows, outlets, ledgerIndex, runGates }) {
  const { scanCorpus } = require('./lib/text-gap-metric');
  const { adapterUsable } = require('./lib/browser-outlet-adapters');
  const rg = require('./lib/review-guards');
  const { loadFailedFetches } = require('./lib/text-gap-metric');
  const ff = loadFailedFetches(dir);
  const scan = scanCorpus({ dir, shows, outlets, nowMs: Date.now(), outletFilter: OPTS.outlets, showFilter: OPTS.show });
  const out = [];
  PLAN_TERMINAL = scan.rows.filter((r) => r.gapClass === 'TERMINAL').length; // BRO-8736: the nightly row's `terminal`
  for (const row of scan.rows) {
    if (!row.open) continue;
    if (OPTS.classes && !OPTS.classes.has(row.gapClass)) continue;
    if (OPTS.recentOnly && row.recency !== 'recent') continue;
    if (OPTS.historicOnly && row.recency === 'recent') continue;
    const reviewKey = `${row.showId}/${row.file}`;
    if (!require('./lib/gap-url-find-sweep').inShard(reviewKey, OPTS.shard)) continue;
    if (OPTS.reviews && !OPTS.reviews.has(reviewKey)) continue;
    const filePath = path.join(dir, row.showId, row.file);
    let review;
    try { review = readJson(filePath); } catch { continue; }
    const show = shows.get(row.showId) || null;
    const ffEntry = ff.get(reviewKey) || null;
    const live = L.liveRows(ledgerIndex.get(reviewKey) || []);
    const facts = PO.attemptFacts(live, { review, reopenedAtMs: (ledgerIndex.get(reviewKey) || []).reduce((m, r) => (r.outcome === 'reopened' ? Math.max(m, Date.parse(r.ts) || 0) : m), 0) });
    const baseEligible = (strategy) => {
      // URL_FIND: per-method progress across nights (gap-url-find.urlFindEligibility).
      if (strategy === 'URL_FIND') return require('./lib/gap-url-find').urlFindEligibility(live, { unreadableCooldownH: SRG.retryGapOpts({ closureEligible: row.closureEligible, strategy }).unreadableCooldownH, gapClass: row.gapClass, waybackLaneWaiting: waybackWaiting().has(`${row.showId}|${review.outletId}`), cooldownH: Number(process.env.GAP_URL_FIND_COOLDOWN_H || 20), loginReader: adapterUsable(review.outletId, { explicitOutlets: OPTS.outlets }) });
      const fenv = SRG.fetchCooldownEnv({ closureEligible: row.closureEligible, strategy }); // BRO-9487: fixed gap replaces the fetch cooldown
      const e = L.strategyEligibility({ strategy, show, review, gapClass: row.gapClass, state: L.strategyState(ledgerIndex, reviewKey, strategy), env: fenv });
      if (!e.ok) return e;
      // BRO-7944: a non-evidence outcome (soft 404, timeout) is retried, but not minutes later by the next batch round.
      const ne = L.recentNonEvidence(ledgerIndex.get(reviewKey) || [], strategy);
      if (ne) return { ok: false, reason: 'non_evidence_cooldown' };
      if (strategy === 'REFETCH_FREE' && ffEntry) {
        const g = collectorRefetchGate(rg.shouldRetryFetch(show, L.fetchCooldownOverride(show, fenv) ? { ...review, fetchRetryAfter: null } : review, ffEntry)); // BRO-9259, BRO-9487
        if (!g.ok) return g;
      }
      return e;
    };
    const eligible = (strategy) => {
      // The permanent / policy reasons come first so backoff never hides them (BRO-7942).
      const e = baseEligible(strategy);
      if (!e.ok && PERMANENT_SKIPS.test(String(e.reason || ''))) return e;
      // BRO-7942: two identical refetches prove the text is complete (no third one).
      // The complete-text proofs come before route exhaustion (BRO-8736 ship-check): a text that
      // is already whole is closed by gap-close-corroborated, never sent to the owner as unfindable.
      if (strategy === 'REFETCH_FREE') {
        const proof = PO.identicalRefetchProof(live, { reviewUrl: review.url || null });
        if (proof.ok) return { ok: false, reason: 'identical_refetch_complete' };
      }
      // BRO-8691: independent copies matched the stored text and were no longer: it is complete.
      // gap-close-corroborated.js closes it; until then no route retries it (paid scraper included).
      if (CC.corroboratedComplete(live, { review, gapClass: row.gapClass }).ok) return { ok: false, reason: 'corroborated_complete' };
      if (strategy === 'PAID_FETCH' && CC.paidFetchRedundant(live, { review, gapClass: row.gapClass })) return { ok: false, reason: 'free_copy_not_longer' };
      // BRO-7997: a logged-in subscriber read settles what the other routes would only guess at.
      const sp = PO.subscriberReadProof(live, { reviewUrl: review.url || null, storedText: review.fullText });
      if (sp.kind === 'complete') return { ok: false, reason: 'subscriber_read_complete' };
      if (sp.kind === 'wrong_page' && strategy !== 'BROWSER_SESSION' && ['REFETCH_FREE', 'ARCHIVE', 'PAID_FETCH'].includes(strategy)) return { ok: false, reason: 'subscriber_read_wrong_page' };
      // BRO-8736: a route tried K times cleanly with nothing found is not planned again
      // (historic), or re-checked monthly (recent). Ahead of cooldowns and backoff, so an
      // exhausted route reads as exhausted, not as waiting.
      // BRO-9446: a show whose run is not settled (running, closed <90d) is never written off, so its spent
      // routes are rechecked monthly like a recent show's (not left exhausted forever).
      const exRecency = row.closureEligible === false && row.dateKnown !== false ? 'recent' : (row.dateKnown === false ? null : row.recency);
      const ex = RE.exhaustionGate(live, strategy, { recency: exRecency, reviewUrl: review.url || null });
      if (!ex.ok) return ex;
      if (!e.ok) return e;
      // BRO-7942: per-review, per-strategy exponential backoff after no gain.
      // BRO-9487: settled closed shows wait a short fixed gap instead (gap-settled-retry-gap.js).
      const bo = PO.backoffGate(live, strategy, { reviewUrl: review.url || null, baseH: SRG.backoffBaseOverride(), fixedGapH: SRG.retryGapOpts({ closureEligible: row.closureEligible, strategy }).fixedGapH });
      if (!bo.ok) return { ok: false, reason: bo.reason };
      return e;
    };
    const owned = L.ownedRecordReason(review);
    if (owned === 'manual_tier' && L.isStaleManualTierPin({ ...review, showId: row.showId }, require('./lib/content-quality').classifyContentTier)) STALE_PINS.push(reviewKey);
    // Re-selection with extra run gates: a browser session that fails at run
    // time falls through to the next strategy instead of starving it.
    const reselect = (extraGates = {}) => selectStrategy({
      gapClass: row.gapClass,
      hasUrl: !!review.url,
      hasAdapter: adapterUsable(review.outletId, { explicitOutlets: OPTS.outlets }),
      outletId: review.outletId || row.outletId, // BRO-8630 login-url-first
      urlFindTried: require('./lib/gap-login-url-first').urlFindTried(live),
      hasAnyAdapter: !!require('./lib/browser-outlet-adapters').adapterFor(review.outletId),
      freeTierOk: !review.url || require('./lib/scraper').freeTiersForUrl(review.url).length > 0,
      paidTierOk: !review.url || require('./lib/scraper').paidTierAvailable(review.url),
      paidTierHostSkipped: !!review.url && require('./lib/scraper').paidTierSkipReason(review.url) === 'host_skipped', // BRO-8949
      // An unknown show date counts as 'recent' for ordering, but such shows
      // are often old: do not take ARCHIVE away from them.
      recency: row.dateKnown === false ? null : row.recency,
      // ARCHIVE needs a show old enough to have a Wayback capture (BRO-7943: min age, not 'historic only').
      showAgeDays: showAgeDays(show),
      storedUrlOk: row.gapClass === 'URL_WRONG_PAGE' ? storedUrlWorthRetry({ url: review.url, show }) : undefined,
      eligible,
      runGates: { ...runGates, ...extraGates },
      only: OPTS.only,
      flags: FLAGS,
    });
    const sel = owned ? { strategy: null, skipped: [{ strategy: 'ANY', reason: owned }] } : reselect();
    out.push({
      loginUrlFirst: !!sel.loginUrlFirst, // BRO-8630: URL_FIND moved before the login read; no slot -> the browser reads instead
      reviewKey, filePath, showId: row.showId, file: row.file, outletId: review.outletId || row.outletId,
      outlet: review.outlet, criticName: review.criticName, source: review.source, url: review.url || null,
      gapClass: row.gapClass, subclass: row.subclass, recency: row.recency, runPhase: row.runPhase, closureEligible: row.closureEligible, contentTier: review.contentTier || null,
      exclusionRule: row.exclusionRule ?? null, onSite: row.onSite ?? null, ownerSkip: row.ownerSkip ?? null, // BRO-9329: gap-terminal owner batch
      showDate: (show && (show.openingDate || show.previewsStartDate)) || null,
      firstSeenMs: Date.parse(review.firstSeenAt || '') || null, // BRO-8529 intake lane (gap-plan-order.intakeFirst)
      tier: (outlets[review.outletId || row.outletId] && outlets[review.outletId || row.outletId].tier) || null,
      attempts: facts.attempts, lastTryMs: facts.lastTryMs, ledgerAttempts: facts.ledgerAttempts, legacyTries: facts.legacyTries, legacyEvidence: facts.legacyEvidence, firstFetchOnly: facts.firstFetchOnly,
      urlFindLastTryMs: L.liveRows(ledgerIndex.get(reviewKey) || []).filter((r) => r.strategy === 'URL_FIND').reduce((m, r) => Math.max(m, Date.parse(r.ts) || 0), 0),
      show, strategy: sel.strategy, skipped: sel.skipped, lowImpact: false, bytesBefore: (review.fullText || '').length, reselect: owned ? null : reselect,
    });
  }
  stampLowImpact(out, { shows, outlets });
  const runOrder = PO.intakeFirst(OPTS.freshFirst ? PO.freshFirst(compareCandidates) : compareCandidates);
  out.sort(runOrder);
  // BRO-9198: the archive's block on our snapshot reads still stands: plan those reviews' next route instead.
  const replan = require('./lib/gap-archive-run-breaker').replanBlockedArchive(out, { notedAt: require('./lib/archive-rate-limiter').snapshotBlockNotedAt(), only: OPTS.only });
  if (replan) {
    SUMMARY.archiveReplan = replan;
    console.log(`  the Internet Archive blocks our snapshot reads: ${replan.moved} review(s) moved to their next route, ${replan.held} have none now, ${replan.probes} kept as probes`);
    out.sort(runOrder);
  }
  return out;
}

/**
 * BRO-9446 R5 (owner A, 2026-12-16; on by default, GAP_LOW_IMPACT=0 turns it off): gaps whose recovery cannot change the show's displayed
 * score (gap-low-impact.js, the canonical scorer) are parked tonight: lowImpact stamped, no strategy. Derived
 * every run, never written anywhere. Any failure leaves every row as it was (open), never parked.
 */
function stampLowImpact(out, { shows, outlets }) {
  const LI = require('./lib/gap-low-impact');
  if (!LI.enabled()) return;
  // The bound needs EVERY open gap of a show: a filtered or sharded plan holds only some of them, and the
  // ones left out could move the score (ship-check). Such runs park nothing.
  const filtered = LI.planFilterReason(OPTS);
  if (filtered) { console.log(`  low-impact parking skipped: plan is filtered (${filtered})`); return; }
  try {
    // The review set the slim file's `cs` is computed from (generate-mobile-show-details.js): reviews.json + blog.
    const all = require('./lib/load-reviews-with-blog').loadReviewsWithBlog();
    if (!all.length) throw new Error('reviews.json unreadable');
    const reviewsByShow = new Map();
    for (const r of all) {
      if (!reviewsByShow.has(r.showId)) reviewsByShow.set(r.showId, []);
      reviewsByShow.get(r.showId).push(r);
    }
    const n = LI.stampRows(out, { shows, reviewsByShow, outletRegistry: outlets });
    SUMMARY.lowImpactParked = n;
    console.log(`  low-impact parking: ${n} gap(s) whose full text cannot change their show's score`);
  } catch (e) { SUMMARY.lowImpactError = String(e.message).slice(0, 200); console.log(`  low-impact parking skipped: ${e.message}`); }
}

/** sha256 of the file's current fullText: lets a later round prove an uncommitted file is still OUR accepted text. */
function acceptedHash(filePath) {
  try { return require('crypto').createHash('sha256').update(String(readJson(filePath).fullText || '')).digest('hex'); } catch { return null; }
}

const { bumpStrategyOutcome } = require('./lib/gap-recovery-nightly');

function bump(o, k, n = 1) { o[k] = (o[k] || 0) + n; }

function printPlan(cands) {
  const byClass = {};
  const byStrategy = {};
  const byClassStrategy = {};
  const skipReasons = {};
  for (const c of cands) {
    bump(byClass, c.gapClass);
    const s = c.strategy || 'NONE';
    bump(byStrategy, s);
    byClassStrategy[c.gapClass] = byClassStrategy[c.gapClass] || {};
    bump(byClassStrategy[c.gapClass], s);
    if (!c.strategy) for (const k of c.skipped) bump(skipReasons, `${k.strategy}:${k.reason}`);
    if (OPTS.verbose) {
      console.log(`  ${c.recency === 'recent' ? 'R' : 'h'} ${c.reviewKey}  ${c.gapClass}${c.subclass ? `:${c.subclass}` : ''} -> ${s}${c.skipped.length ? `  (skipped ${c.skipped.map((k) => `${k.strategy}:${k.reason}`).join(', ')})` : ''}`);
    }
  }
  const recent = cands.filter((c) => c.recency === 'recent');
  console.log(`\nOpen gaps planned: ${cands.length} (recent ${recent.length}); with a strategy: ${cands.filter((c) => c.strategy).length}`);
  console.log('\nby strategy:', JSON.stringify(byStrategy));
  // BRO-8277: honest try history (ledger since 2026-11-09 plus pre-ledger marks on the file).
  // Absence is not proof: a later success clears the older tools' failure marks
  // (clear-failure-flags.js), so the last two buckets mean "no retained evidence".
  const tryHistory = { ledgerTried: 0, olderToolsOnly: 0, fetchedOnceNoRetryEvidence: 0, noTryEvidence: 0 };
  for (const c of cands) {
    if (c.ledgerAttempts > 0) tryHistory.ledgerTried++;
    else if (c.legacyTries > 0) tryHistory.olderToolsOnly++;
    else if (c.firstFetchOnly) tryHistory.fetchedOnceNoRetryEvidence++;
    else tryHistory.noTryEvidence++;
  }
  console.log('\ntry history:', JSON.stringify(tryHistory));
  // BRO-7997: the paid scraper cannot log in; list who still gets it and whether a browser adapter exists.
  const paid = {};
  const { adapterFor: adFor } = require('./lib/browser-outlet-adapters');
  for (const c of cands) if (c.strategy === 'PAID_FETCH') bump(paid, `${c.outletId}${adFor(c.outletId) ? '(adapter,nightly-off)' : ''}`);
  console.log('\nPAID_FETCH planned by outlet:', JSON.stringify(paid));
  console.log('\nclass x strategy:');
  for (const [k, v] of Object.entries(byClassStrategy).sort((a, b) => byClass[b[0]] - byClass[a[0]])) {
    console.log(`  ${k.padEnd(26)} ${String(byClass[k]).padStart(5)}  ${Object.entries(v).map(([s, n]) => `${s}=${n}`).join(' ')}`);
  }
  console.log('\nno strategy, by first skip reason chain:', JSON.stringify(skipReasons));
  if (STALE_PINS.length) console.log(`\nSTALE MANUAL TIER PINS (${STALE_PINS.length}): pinned below complete, but the text now classifies complete; clear manualContentTier so the gap can close (BRO-7943):\n  ${STALE_PINS.join('\n  ')}`);
  console.log('\nstrategy flags:', JSON.stringify(Object.fromEntries(Object.entries(FLAGS).map(([k, v]) => [k, v.enabled]))));
  return { byClass, byStrategy, byClassStrategy, skipReasons, tryHistory };
}

/** Stats for --summary (nightly reads it; never a review file). */
let DRY_WORK_ORDER = null;
let PLAN_TERMINAL = null;
const STALE_PINS = [];
let RUN_LEDGER = null; // set in main(); a live manual run publishes it at exit
// BRO-8880: reviews (showId|outletId) still waiting on a queued Wayback prefix query; read once per run.
let waybackWaitingSet = null;
function waybackWaiting() {
  if (waybackWaitingSet) return waybackWaitingSet;
  waybackWaitingSet = new Set();
  try {
    const WQ = require('./lib/wayback-query-plan');
    for (const x of WQ.listQueue()) for (const r of WQ.waitingOf(x)) waybackWaitingSet.add(`${r.showId}|${r.outletId}`);
  } catch (e) { console.error(`  [wayback-waiting] ${e.message}`); }
  return waybackWaitingSet;
}
const SUMMARY = { mode: null, attempted: 0, accepted: 0, landed: 0, byStrategy: {}, ceilingHit: false, timeBudgetHit: false, pushFailed: false, authFailedOutlets: [], authOkOutlets: [], reopened: 0, superseded: 0, removed: 0, error: null };
function writeSummary() {
  const summaryFile = arg('summary');
  if (!summaryFile) return;
  try { fs.mkdirSync(path.dirname(summaryFile), { recursive: true }); fs.writeFileSync(summaryFile, JSON.stringify(SUMMARY, null, 2)); } catch (e) { console.error(`summary write failed: ${e.message}`); }
}

/**
 * Whole-run lock (recovery-run-lock): live runs and a writing reconcile never
 * overlap another recovery run. The nightly entrypoint holds the lock itself
 * and runs this driver as its child: GAP_RECOVERY_RUN_LOCK_PARENT=<its pid>.
 * @returns {boolean} false when busy
 */
function takeRunLock(label) {
  if (process.env.GAP_RECOVERY_RUN_LOCK_PARENT && process.env.GAP_RECOVERY_RUN_LOCK_PARENT === String(process.ppid)) return true;
  const { acquireRunLock, RunLockBusyError } = require('./lib/recovery-run-lock');
  try { acquireRunLock(label); return true; } catch (e) {
    if (e instanceof RunLockBusyError) { console.log(`gap-recovery: ${e.message}; not running.`); return false; }
    throw e;
  }
}

async function runReconcile({ dir, ledgerPath }) {
  const rows = L.readRows(ledgerPath);
  let reopen = L.reconcileRecovered(rows, (key, row) => L.readReviewFollowingRename(dir, key, row));
  // BRO-8632: another machine (CI's Wayback job) may have landed the text since
  // this clone last pulled. 8 of 22 'lost' reopens on 2026-11-30 were this:
  // re-read each candidate from origin/main and keep only real losses.
  if (reopen.length) {
    try {
      const CP = require('./lib/review-texts-checkpoint');
      const repo = fs.realpathSync(dir);
      // A failed fetch leaves an old origin/main: never let it vouch for a text.
      if (!CP.refreshOrigin(repo)) throw new Error('git fetch origin main failed');
      const readOrigin = (key) => { const s = CP.showOrNull(repo, 'origin/main', key); if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
      const { kept, dropped } = require('./lib/gap-reopen-cause').dropStaleCloneReopens(reopen, rows, readOrigin);
      for (const d of dropped) console.log(`  not reopened ${d.reviewKey}: recovered text is on origin/main (local clone behind)`);
      reopen = kept;
      SUMMARY.staleCloneSkipped = dropped.length;
      // BRO-8841: a file a commit on origin/main deleted (dedupe, ownership gate) is not lost text.
      // Missing only locally, or no delete commit found (shallow clone), stays an alert.
      const { execFileSync } = require('child_process');
      const deletedOnOrigin = (key) => {
        if (fs.existsSync(path.join(repo, key)) || CP.showOrNull(repo, 'origin/main', key) != null) return false;
        return execFileSync('git', ['-C', repo, 'log', '-1', '--diff-filter=D', '--format=%H', 'origin/main', '--', key], { encoding: 'utf8' }).trim() !== '';
      };
      L.markRemovedReopens(reopen, deletedOnOrigin);
    } catch (e) { console.log(`  origin re-check skipped: ${String(e.message).slice(0, 200)}`); }
  }
  // 2026-12-03: pending_push rows whose text another writer already landed on origin/main
  // (recover-wayback-reviews accepts committed by a later checkpoint) never get their
  // recovered row and read as stuck uploads forever. Close them from origin/main.
  try {
    const CP = require('./lib/review-texts-checkpoint');
    const { execFileSync } = require('child_process');
    const repo = fs.realpathSync(dir);
    if (!CP.refreshOrigin(repo)) throw new Error('git fetch origin main failed');
    const readOrigin = (key) => { const s = CP.showOrNull(repo, 'origin/main', key); if (s == null) return null; try { return JSON.parse(s); } catch { return null; } };
    const findSuccessor = (k, info) => { const s = CP.findSuccessor(repo, k, { ours: { url: info.url }, parent: null }); return s ? s.rel : null; };
    const journal = new Set(CP.readPending(CP.pendingPathDefault()).flatMap((e) => (e.paths || []).map((p) => p.rel)));
    const inCheckpointJournal = (k) => journal.has(k);
    const revAt = new Map();
    const readOriginBefore = (key, ts) => {
      if (!revAt.has(ts)) { let rev = ''; try { rev = execFileSync('git', ['-C', repo, 'rev-list', '-1', `--before=${ts}`, 'origin/main'], { encoding: 'utf8' }).trim(); } catch { rev = ''; } revAt.set(ts, rev); }
      // No revision (git failed): unknown, never "absent before" (that would pass the changed-since check).
      const rev = revAt.get(ts); if (!rev) return undefined;
      // Absent at rev -> null; present but unreadable/unparseable -> undefined (unknown, stays pending).
      let exists = true; try { execFileSync('git', ['-C', repo, 'cat-file', '-e', `${rev}:${key}`], { stdio: 'ignore' }); } catch { exists = false; }
      if (!exists) return null;
      const s = CP.showOrNull(repo, rev, key); if (s == null) return undefined; try { return JSON.parse(s); } catch { return undefined; }
    };
    // Uncommitted OR committed-but-unpushed: compare the working copy with origin/main's bytes.
    const localDiffers = (k) => { try { const loc = fs.existsSync(path.join(repo, k)) ? fs.readFileSync(path.join(repo, k), 'utf8') : null; const o = CP.showOrNull(repo, 'origin/main', k); return loc !== o; } catch { return true; } };
    const PL = require('./lib/gap-pending-landed');
    const memo = new Map();
    const readOriginMemo = (key) => { if (!memo.has(key)) memo.set(key, readOrigin(key)); return memo.get(key); };
    const res = PL.closeLandedPendings({ pending: PL.latestPending(rows), readOrigin: readOriginMemo, readOriginBefore, findSuccessor, inCheckpointJournal, localDiffers, hashText: PL.sha256Text });
    for (const l of res.left) if (l.why !== 'too_recent') console.log(`  pending kept ${l.key}: ${l.why}`);
    for (const c of res.closed) console.log(`  pending closed ${c.key}: ${c.how === 'renamed' ? `landed as ${c.to}` : c.how === 'undone' ? `accepted write undone (${c.why}), not recovered` : 'text is on origin/main'}`);
    if (!OPTS.dryRun && res.rows.length) L.appendRows(res.rows, ledgerPath);
    SUMMARY.pendingClosedLanded = res.closed.length;
  } catch (e) { console.log(`  pending-landed check skipped: ${String(e.message).slice(0, 200)}`); }
  console.log(`reconcile: ${rows.length} ledger rows, ${reopen.length} recovered review(s) whose recovered text is no longer on disk`);
  for (const r of reopen) console.log(`  reopen ${r.reviewKey} (${r.reason}, tier ${r.detail.tier})`);
  if (!OPTS.dryRun && reopen.length) L.appendRows(reopen, ledgerPath);
  SUMMARY.mode = 'reconcile';
  SUMMARY.reopened = reopen.length;
  SUMMARY.superseded = reopen.filter((r) => r.reason === L.SUPERSEDED_REASON).length;
  SUMMARY.removed = reopen.filter((r) => r.reason === L.REMOVED_REASON).length; // BRO-8841
  return reopen;
}

/**
 * BRO-7702: the nightly's second push attempt. A checkpoint push that fails
 * (the shared clone can sit hundreds of commits behind origin, or another
 * writer holds the push mutex) is journaled in the pending file and was only
 * retried by the NEXT night, so the night ended 'failed' and its accepts
 * landed a day late. This lands them now and records the recovered rows.
 */
/**
 * BRO-8276: a pending text whose file was removed upstream with no successor
 * is closed with a non_evidence 'gone_upstream' row (never a night-stopper).
 * @returns {string[]} the review keys closed
 */
function recordGoneUpstream(superseded, lookup, ledgerPath) {
  const keys = [];
  for (const s of superseded || []) {
    const key = L.reviewKeyOf(s.rel);
    const info = lookup(key, s.meta);
    console.log(`  [gone upstream] ${key}: ${s.why}`);
    if (!info) continue;
    L.appendRows([L.goneUpstreamRow(s.rel, info, s.why)], ledgerPath);
    keys.push(key);
  }
  return keys;
}

/**
 * BRO-8276: when the shared clone could not fast-forward (other writers'
 * uncommitted files block it), still never plan a file origin/main no longer
 * has (renamed or removed upstream): its successor is planned once the clone
 * catches up. Fail-open: no origin listing -> the plan stands.
 */
function dropGoneUpstream(cands, dir) {
  let onOrigin;
  try {
    const repo = fs.realpathSync(dir);
    const out = require('child_process').execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', 'origin/main'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    onOrigin = new Set(out.split('\n'));
    if (onOrigin.size < 1000) return cands; // not a real listing (sparse/empty ref): keep the plan
  } catch { return cands; }
  const kept = cands.filter((c) => onOrigin.has(c.reviewKey));
  const dropped = cands.length - kept.length;
  SUMMARY.plannedGoneUpstream = dropped;
  if (dropped) console.log(`  ${dropped} planned review file(s) no longer on origin/main (renamed or removed upstream): not planned tonight`);
  return kept;
}

async function runRetryPending({ dir, ledgerPath }) {
  const { retryPendingPushes } = require('./lib/review-texts-checkpoint');
  SUMMARY.mode = 'retry_pending';
  const earlier = L.pendingPushInfo(L.readRows(ledgerPath));
  let landedN = 0;
  const onLanded = (landed) => {
    const info = L.landingInfo(landed, (key) => (landed.meta && landed.meta.source === 'gap-recovery-driver' && landed.meta.attempts && landed.meta.attempts[key]) || earlier.get(key));
    if (!info) return;
    L.appendRows(L.landingRows(landed, info), ledgerPath);
    landedN++;
  };
  try {
    const pend = retryPendingPushes({ repoDir: dir, onLanded });
    recordGoneUpstream(pend.superseded, (key, meta) => (meta && meta.source === 'gap-recovery-driver' && meta.attempts && meta.attempts[key]) || earlier.get(key), ledgerPath);
    for (const d of pend.deferred || []) console.log(`  [rename deferred] ${d.rel}: ${d.why}`);
    SUMMARY.renameDeferred = (pend.deferred || []).length;
    console.log(`retry-pending: ${pend.entries} pending checkpoint(s): ${pend.landed.length} landed, ${pend.restored.length} restored, ${(pend.renamed || []).length} moved to a renamed file, ${(pend.superseded || []).length} gone upstream, ${(pend.deferred || []).length} deferred, ${pend.notLanded.length} not landed`);
    SUMMARY.landed = landedN;
    SUMMARY.pushFailed = pend.notLanded.length > 0;
    return pend.notLanded.length ? 1 : 0;
  } catch (e) {
    SUMMARY.pushFailed = true;
    SUMMARY.error = String(e.message).slice(0, 300);
    if (e.output) console.error(`retry-pending push output (tail):\n${String(e.output).slice(-1500)}`);
    throw e;
  }
}

async function main() {
  // Manual runs get the same keys the nightly sources from .env (fills only unset vars; no .env in CI).
  require('./lib/load-env').loadEnv(ROOT);
  const ks = L.killSwitchActive();
  if (ks.active) { console.log(`gap-recovery: kill switch active (${ks.why}); nothing done.`); return 0; }

  const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
  const dir = process.env.REVIEW_TEXTS_DIR || resolveReviewTextsDir();
  const ledgerPath = L.ledgerPathDefault();
  if (!OPTS.dryRun && !takeRunLock(OPTS.reconcile ? 'gap-recovery-driver --reconcile' : 'gap-recovery-driver')) return 3;
  // Only a run that holds the lock publishes at exit (a refused run wrote nothing).
  RUN_LEDGER = ledgerPath;
  if (OPTS.reconcile) { await runReconcile({ dir, ledgerPath }); return 0; }
  if (OPTS.retryPending) {
    if (OPTS.dryRun) { console.error('--retry-pending pushes and writes the ledger; it has no --dry-run form'); return 2; }
    return runRetryPending({ dir, ledgerPath });
  }

  const showsRaw = readJson(showsPath());
  const shows = new Map((Array.isArray(showsRaw) ? showsRaw : showsRaw.shows || []).filter((s) => s && s.id).map((s) => [s.id, s]));
  const outletsRaw = readJson(path.join(ROOT, 'data', 'outlet-registry.json'));
  const outlets = outletsRaw.outlets || outletsRaw;
  // --outlet takes registry ids (nytimes, times-uk), not adapter names (nyt, thetimes).
  if (OPTS.outlets) {
    const unknown = [...OPTS.outlets].filter((id) => !outlets[id]);
    if (unknown.length) { console.error(`--outlet: not a registry outlet id: ${unknown.join(', ')} (use e.g. nytimes, times-uk, washpost)`); process.exit(1); }
  }

  const gui = require('./lib/gui-session').guiSessionAvailable();
  // BRO-8737: the nightly row's browser_login_needed alert reads this (no GUI login = no browser route).
  SUMMARY.browserGate = gui.available ? null : String(gui.reason || 'unavailable');
  const serpKeys = { scrapingBeeKey: process.env.SCRAPINGBEE_API_KEY || '', brightDataKey: process.env.BRIGHTDATA_TOKEN || '' };
  const runGates = {};
  if (!gui.available) runGates.BROWSER_SESSION = { ok: false, reason: `browser_unavailable:${gui.reason}` };
  if (process.env.GAP_RECOVERY_DISABLE_BROWSER === '1' && !runGates.BROWSER_SESSION) runGates.BROWSER_SESSION = { ok: false, reason: 'browser_unavailable:another_lane_owns_browser' };
  if (!serpKeys.scrapingBeeKey && !serpKeys.brightDataKey) runGates.URL_REDISCOVER = { ok: false, reason: 'no_serp_key' };
  // BRO-8731: the opening-window lane runs every 20 min over every subscriber outlet of a market. Bright Data
  // cannot log in (0/19 on subscriber outlets, BRO-7997), so with the browser unusable (screen locked) a paid
  // fetch there buys a paywall page each tick. That lane sets this; the nightly does not.
  if (process.env.GAP_RECOVERY_DISABLE_PAID === '1') runGates.PAID_FETCH = { ok: false, reason: 'paid_off:opening_window_lane' };
  const env = require('./lib/gap-strategy-table').liveEnvironmentGates({
    showsJsonReadable: (() => { try { fs.accessSync(path.join(ROOT, 'data', 'shows.json'), fs.constants.R_OK); return true; } catch { return false; } })(),
    cookieJarExists: fs.existsSync(require('./lib/cookie-loader').COOKIE_DIR),
  });
  if (!runGates.BROWSER_SESSION && env.runGates.BROWSER_SESSION) runGates.BROWSER_SESSION = env.runGates.BROWSER_SESSION;
  if (env.fatal && !OPTS.dryRun) { console.error(`gap-recovery: refusing a live run: ${env.fatal}`); return 2; }

  const rows = L.readRows(ledgerPath);
  const ledgerIndex = L.indexRows(rows);
  console.log(`gap-recovery-driver ${OPTS.dryRun ? 'DRY RUN' : 'LIVE'} run ${RUN_ID}`);
  console.log(`  review-texts: ${dir}\n  ledger: ${ledgerPath} (${rows.length} rows)\n  GUI: ${gui.available ? 'available' : `unavailable (${gui.reason})`}\n  SERP keys: ${serpKeys.scrapingBeeKey || serpKeys.brightDataKey ? 'yes' : 'no'}  BD_REQ_BUDGET=${process.env.BD_REQ_BUDGET} SERP_QUERY_BUDGET=${process.env.SERP_QUERY_BUDGET}`);

  // BRO-8276: plan against the review-texts origin holds now, so a file
  // renamed upstream since the last pull is never planned under its old name.
  // Fast-forward only (no reset, no merge); refused when unpushed commits
  // remain, which runLive's retryPendingPushes lands first.
  if (!OPTS.dryRun) {
    try {
      const { syncCheckoutToOrigin } = require('./lib/review-texts-checkpoint');
      const sync = require('./lib/review-texts-lock').withReviewTextsLock('gap-recovery:pre-plan-sync', () => syncCheckoutToOrigin(fs.realpathSync(dir)));
      SUMMARY.reviewTextsSync = sync;
      console.log(`  review-texts sync before planning: ${sync.ok ? 'up to date with origin/main' : `skipped (${sync.reason})`}`);
    } catch (e) { SUMMARY.reviewTextsSync = { ok: false, reason: String(e.message).slice(0, 200) }; console.log(`  review-texts sync before planning failed: ${e.message}`); }
  }
  const cands = dropGoneUpstream(planCandidates({ dir, shows, outlets, ledgerIndex, runGates }), dir);
  if (OPTS.dryRun) {
    SUMMARY.mode = 'dry_run';
    const summary = printPlan(cands);
    {
      const envN = (k, d) => { const n = parseInt(process.env[k] || String(d), 10); return Number.isFinite(n) && n >= 0 ? n : d; };
      const plan = planUrlFind(cands, envN('GAP_URL_FIND_MAX_PER_RUN', 12), envN('GAP_URL_FIND_FREE_MAX_PER_RUN', URL_FIND_FREE_DEFAULT));
      const uf = plan.filter((c) => c.strategy === 'URL_FIND');
      const withStrategy = plan.filter((c) => c.strategy);
      const split = PO.slotSplit(withStrategy);
      const bandCounts = {};
      for (const c of withStrategy) bump(bandCounts, `band${PO.bandOf(c)}`);
      console.log(`\nRun order: ${withStrategy.length} planned; slots: ${split.retry} retries + ${split.new} new items; bands ${JSON.stringify(bandCounts)}`);
      console.log('first 50 planned (band, attempts, strategy, key):');
      withStrategy.slice(0, 50).forEach((c, i) => console.log(`  ${String(i + 1).padStart(2)} b${PO.bandOf(c)} a${c.attempts || 0} ${c.strategy}${c.urlFindFreeOnly ? '(free)' : ''} ${c.reviewKey}`));
      DRY_WORK_ORDER = withStrategy.map((c) => ({ i: 0, band: PO.bandOf(c), attempts: c.attempts || 0, strategy: c.strategy, reviewKey: c.reviewKey, recency: c.recency, outletId: c.outletId }));
      DRY_WORK_ORDER.forEach((x, i) => { x.i = i + 1; });
      if (uf.length || plan.skippedUrlFind) {
        console.log(`\nURL_FIND tonight: ${uf.filter((c) => !c.urlFindFreeOnly).length} full + ${uf.filter((c) => c.urlFindFreeOnly).length} free-only; ${plan.skippedUrlFind} wait`);
        for (const c of uf.slice(0, 40)) console.log(`  ${c.urlFindFreeOnly ? 'free' : 'full'}  ${c.recency || '?'}  ${String(c.showDate || '').slice(0, 10)}  ${c.reviewKey}`);
      }
    }
    if (OPTS.jsonOut) {
      // A plan report from --json=, never a review file (read from argv
      // directly so review-write-safety's taint scan does not follow OPTS).
      const planReportPath = arg('json');
      fs.writeFileSync(planReportPath, JSON.stringify({ runId: RUN_ID, summary, terminal: PLAN_TERMINAL, workOrder: DRY_WORK_ORDER, candidates: cands.map(({ show, ...c }) => c) }, null, 2));
      console.log(`plan written to ${OPTS.jsonOut}`);
    }
    return 0;
  }
  return runLive({ dir, cands, rows, ledgerPath, serpKeys, gui, runGates });
}

// BRO-8690: free-only URL_FIND slots a run (was 24). Free slots spend no paid
// search or Bright Data fetch; the time slice (measured, gap-plan-order) and
// the run-ahead pool bound what they cost. Paid slots stay GAP_URL_FIND_MAX_PER_RUN (12).
const URL_FIND_FREE_DEFAULT = 120;

/** Tonight's URL_FIND slots over the planned candidates (gap-url-find.planUrlFindWork). */
function planUrlFind(cands, paidSlots, freeSlots) {
  const reg = readJson(path.join(ROOT, 'data', 'outlet-registry.json'));
  const outlets = reg.outlets || reg;
  return require('./lib/gap-url-find').planUrlFindWork(cands.filter((c) => c.strategy), {
    paidSlots, freeSlots, freeInPlace: true, freshFirst: OPTS.freshFirst, tierOf: (id) => (outlets[id] && outlets[id].tier) || null,
    noSlot: require('./lib/gap-login-url-first').noSlotFallback, // BRO-8630
  });
}

async function runLive({ dir, cands, rows, ledgerPath, serpKeys, gui, runGates = {} }) {
  const { recoverReviewTextVerified } = require('./lib/gap-acceptance');
  const { checkpointReviewTexts, retryPendingPushes, createWriteTracker, ReviewTextsPushError } = require('./lib/review-texts-checkpoint');
  const { withReviewTextsLock } = require('./lib/review-texts-lock');
  const S = require('./lib/gap-strategies');
  const { adapterFor, adapterUsable, openSession, closeOtherSessions } = require('./lib/browser-outlet-adapters');
  // A per-run cap (the nightly job) replaces the per-UTC-day count, so manual
  // runs earlier in the same UTC day do not eat the night's budget.
  const runCeiling = L.runCeiling();
  const ceiling = runCeiling != null ? runCeiling : L.dailyCeiling();
  const tracker = createWriteTracker();
  const pendingInfo = new Map(); // reviewKey -> attempt info for the recovered row
  const earlierPending = L.pendingPushInfo(rows); // accepted by an earlier run, not yet landed
  const landedKeys = new Set();
  const improvedKeys = new Set(); // BRO-7942: recovered counts only when the tier went up
  const infoFor = (key, meta) => pendingInfo.get(key)
    || (meta && meta.source === 'gap-recovery-driver' && meta.attempts && meta.attempts[key])
    || earlierPending.get(key);
  const onLanded = (landed) => {
    const key = L.reviewKeyOf(landed.path);
    const info = L.landingInfo(landed, (k) => infoFor(k, landed.meta));
    if (!info) return; // another script's pending entry
    const rows = L.landingRows(landed, info); // BRO-8276: a renamed file also closes the old key
    L.appendRows(rows, ledgerPath);
    landedKeys.add(key);
    if (landed.renamedFrom) closedKeys.add(L.reviewKeyOf(landed.renamedFrom));
    if (rows[0].detail && rows[0].detail.tierImproved) improvedKeys.add(key);
  };
  // BRO-8276: keys resolved without a landing of their own (renamed or gone
  // upstream): out of the adopt-orphans pass, never counted as landed.
  const closedKeys = new Set();
  const renameDeferred = new Set();
  const closeGone = (res) => {
    for (const k of recordGoneUpstream(res.superseded, (key, meta) => infoFor(key, meta), ledgerPath)) closedKeys.add(k);
    for (const d of res.deferred || []) { renameDeferred.add(d.rel); console.log(`  [rename deferred] ${d.rel}: ${d.why}`); }
    SUMMARY.renameDeferred = renameDeferred.size;
  };

  // Land what an earlier run committed but could not push, before new work.
  let pend;
  // BRO-8288: in a parallel lane the pending journal and uncommitted files belong to ALL lanes;
  // retry/restore/adopt would land or reset another live lane's in-flight accepts. Lanes skip both
  // (strands are drained by the next unscoped run: the nightly or a whole-run batch).
  const LANE = process.env.GAP_RECOVERY_LANE === '1';
  if (LANE) console.log('  [lane] parallel lane: skipping pending-push retry and orphan adoption (owned by whole-run batches)');
  try { pend = LANE ? { entries: 0, landed: [], restored: [], notLanded: [], superseded: [], renamed: [], deferred: [] } : retryPendingPushes({ repoDir: dir, onLanded }); } catch (e) { SUMMARY.pushFailed = true; SUMMARY.error = String(e.message).slice(0, 300); throw e; } // BRO-7944: counts as a failed push for the batch runner
  closeGone(pend);
  if (pend.entries) console.log(`  [pending] ${pend.entries} earlier checkpoint(s): ${pend.landed.length} landed, ${pend.restored.length} restored, ${(pend.renamed || []).length} moved to a renamed file, ${(pend.superseded || []).length} gone upstream, ${(pend.deferred || []).length} deferred, ${pend.notLanded.length} not landed`);

  let urlFindRuns = 0;
  const envInt = (k, d) => { const n = parseInt(process.env[k] || String(d), 10); return Number.isFinite(n) && n >= 0 ? n : d; };
  // URL_FIND takes ~3-6 minutes a review, so it gets slices of the night
  // (BRO-7171 item c): the top GAP_URL_FIND_MAX_PER_RUN by priority (recent
  // show, then outlet tier, then newest) may use paid SERP / Bright Data
  // within their own caps, keeping their interleaved places; the next
  // GAP_URL_FIND_FREE_MAX_PER_RUN run the free methods only, after the rest.
  const URL_FIND_MAX_PER_RUN = envInt('GAP_URL_FIND_MAX_PER_RUN', 12);
  const URL_FIND_FREE_MAX_PER_RUN = envInt('GAP_URL_FIND_FREE_MAX_PER_RUN', URL_FIND_FREE_DEFAULT);
  let probeSlots = require('./lib/gap-archive-run-breaker').probeFindSlots(cands, URL_FIND_FREE_MAX_PER_RUN); // BRO-9198
  const planned = planUrlFind(cands, URL_FIND_MAX_PER_RUN, URL_FIND_FREE_MAX_PER_RUN - probeSlots);
  const todo = Object.assign(require('./lib/gap-archive-run-breaker').archiveProbesFirst(planned), { skippedUrlFind: planned.skippedUrlFind }); // BRO-9198
  if (todo.skippedUrlFind) console.log(`  URL_FIND: ${URL_FIND_MAX_PER_RUN} full + ${URL_FIND_FREE_MAX_PER_RUN} free-only slots tonight; ${todo.skippedUrlFind} wait for a later night`);
  // Browser items grouped by adapter: one Chrome launch + auth probe per outlet, not per switch (BRO-7943).
  const work = PO.groupBrowserSessions(OPTS.limit ? todo.slice(0, OPTS.limit) : todo, (c) => { const a = adapterFor(c.outletId); return a && a.name; });
  const sliceOpts = PO.urlFindSliceOpts(work, OPTS.only); // BRO-7986: an all-URL_FIND run has nothing to share time with
  const split = PO.slotSplit(work);
  SUMMARY.slots = { retry: split.retry, new: split.new };
  console.log(`  slots tonight: ${split.retry} retries + ${split.new} new items (of ${work.length}); URL_FIND time slice ${Math.round(PO.urlFindSliceMs(process.env, sliceOpts) / 60000)} min`);
  let urlFindSpentMs = 0;
  let urlFindSliceSkipped = 0;
  // BRO-9500: 5 consecutive rate_limited ARCHIVE tries -> skip ARCHIVE for the rest of the run (slots go to other strategies).
  const archiveBreaker = require('./lib/gap-archive-run-breaker').createArchiveRunBreaker();
  // BRO-8690: the slice is sized from this run's measured loop time per URL_FIND item (gap-plan-order.urlFindSliceMs).
  const ufMeasured = { items: 0, spentMs: 0 };
  sliceOpts.measured = ufMeasured;
  // Links a past URL_FIND run found and the live gate refused are not fetched again.
  const ufRows = (c) => L.indexRows(L.readRows(ledgerPath)).get(c.reviewKey) || [];
  // GAP_URL_FIND_METHODS narrows a bulk run to the methods with measured yield.
  const ufMethods = process.env.GAP_URL_FIND_METHODS ? process.env.GAP_URL_FIND_METHODS.split(',').map((m) => m.trim()).filter(Boolean) : null;
  const ufSearch = (c, freeOnly, budgets = null, methods = ufMethods, extraRefused = null, seeds = null) => {
    const rowsForReview = ufRows(c);
    const refusedUrls = require('./lib/gap-url-find').refusedUrlsFromRows(L.liveRows(rowsForReview));
    for (const u of extraRefused || []) refusedUrls.add(u);
    // BRO-8632: the review's superseded urls (URL_FIND skips strategyEligibility's superseded_at_url).
    let blockedUrls = [];
    try { blockedUrls = L.supersededBlockUrls(rowsForReview, readJson(c.filePath)); } catch { blockedUrls = []; }
    return S.urlFind(c, { dir, rootDir: ROOT, serpKeys, refusedUrls, methods, freeOnly, budgets, seeds, blockedUrls });
  };
  // BRO-8690: planned free-only URL_FIND searches (decide-only, no writes, no
  // paid search or Bright Data) run ahead of the loop, GAP_URL_FIND_CONCURRENCY
  // at a time (default 8; 0 = one at a time, as before). The loop still handles
  // each result in its own place. Paid-slot items (at most 12) search in place
  // as before, so a run that stops early never throws away paid spend and the
  // run's spend summary is final when the loop ends.
  const UFP = require('./lib/gap-url-find-pool');
  const UF_DEADLINE_GRACE_MS = 3 * 60000; // BRO-8880
  // BRO-8690 (12-05): every planned URL_FIND item's free search is pooled, paid slots included (UFP.poolEligible).
  const ufEligible = (c) => UFP.poolEligible(c, earlierPending);
  const ufLookahead = UFP.urlFindLookahead(process.env, { eligible: work.filter(ufEligible).length });
  const ufPool = UFP.createUrlFindPool(work, {
    concurrency: UFP.urlFindConcurrency(),
    lookahead: ufLookahead,
    eligible: ufEligible,
    start: (c) => ufSearch(c, true),
  });
  // BRO-8690: optional shorter index budgets for a search the loop blocks on (off unless GAP_URL_FIND_INPLACE_*_BUDGET_MS is set).
  const ufInPlaceBudgets = UFP.inPlaceMethodBudgets();
  console.log(`  URL_FIND: ${ufPool.eligibleCount} planned searches, ${UFP.urlFindConcurrency()} at a time, up to ${ufLookahead} ahead of the loop; target ${PO.urlFindTargetPerRun()} a run`);
  if (OPTS.reviews) { const un = require('./lib/review-key-filter').unplannedKeys(OPTS.reviews, todo); if (un.length) console.log(`  --review: ${un.length} of ${OPTS.reviews.size} not planned this run (not an open gap, on a cooldown, or no run slot): ${un.join(', ')}`); }
  console.log(`\n${todo.length} candidates with a strategy; running ${work.length}. ${runCeiling != null ? `Run ceiling ${ceiling}` : `Daily ceiling ${ceiling} (accepted today so far: ${L.acceptedToday(rows)})`}.`);

  const stats = { attempted: 0, accepted: 0, byStrategy: {} };
  const sessions = new Map(); // adapter name -> session | {failed}
  // Logged in at the probe, lost mid-run: still a lost session tonight.
  const markSessionLost = async (ad, s, got) => {
    if (got.ok || got.outcome !== 'auth_failed' || s.failed) return;
    await s.close().catch(() => {});
    sessions.set(ad.name, { failed: got });
    SUMMARY.authOkOutlets = SUMMARY.authOkOutlets.filter((n) => n !== ad.name);
    if (!SUMMARY.authFailedOutlets.includes(ad.name)) SUMMARY.authFailedOutlets.push(ad.name);
  };
  // One logged-in browser per adapter per run (opened on first use).
  const sessionFor = async (ad) => {
    if (!sessions.has(ad.name)) {
      // Every adapter session holds the one cookie-renew lock, so a second
      // outlet could never open while the first stays open (BRO-7943: FT
      // joined The Stage in the nightly). Close the others first; a closed
      // outlet reopens later in the run if it has more work.
      await closeOtherSessions(sessions, ad.name);
      const o = gui.available ? await openSession(ad) : { ok: false, outcome: 'browser_unavailable', reason: 'gui' };
      sessions.set(ad.name, o.ok ? o.session : { failed: o });
      if (o.ok) { if (!SUMMARY.authOkOutlets.includes(ad.name)) SUMMARY.authOkOutlets.push(ad.name); }
      else if (o.outcome === 'auth_failed') {
        // A reopen (closeOtherSessions closed it earlier) that lost the login: not OK any more.
        SUMMARY.authOkOutlets = SUMMARY.authOkOutlets.filter((n) => n !== ad.name);
        if (!SUMMARY.authFailedOutlets.includes(ad.name)) SUMMARY.authFailedOutlets.push(ad.name);
      }
    }
    return sessions.get(ad.name);
  };
  const start = Date.now();
  let accepted = 0;
  let runError = null;

  const record = (c, strategy, extra) => {
    const st = L.strategyState(L.indexRows(L.readRows(ledgerPath)), c.reviewKey, strategy);
    const stamp = L.evidenceStamp({ show: c.show, strategy, outcome: extra.outcome, reason: extra.reason, priorState: st });
    // BRO-7944: url last so an `extra.url: undefined` (strategy gave none) cannot blank the candidate's url.
    L.appendRows([{ reviewKey: c.reviewKey, gapClass: c.gapClass, strategy, runId: RUN_ID, bytesBefore: c.bytesBefore, tier: c.contentTier, ...extra, ...stamp, url: extra.url || c.url }], ledgerPath);
    bumpStrategyOutcome(stats.byStrategy, strategy, extra); // BRO-9244: + ARCHIVE unavailableReasons
  };

  const CADENCE = require('./lib/gap-recovery-batch').checkpointCadence(); // BRO-7944: env-tunable, capped at 10 accepts / 10 min
  let lastFlushAt = Date.now();
  const flush = (label) => {
    lastFlushAt = Date.now();
    if (!tracker.size) return;
    const attempts = {};
    for (const p of tracker) { const k = L.reviewKeyOf(p); if (pendingInfo.has(k)) attempts[k] = pendingInfo.get(k); }
    const paths = [...tracker];
    try {
      const res = checkpointReviewTexts({
        repoDir: dir, paths, expected: tracker.expected,
        message: `feat: gap-recovery driver ${label} - ${accepted} accepted (BRO-7171 Stage 2)`,
        onLanded, meta: { source: 'gap-recovery-driver', runId: RUN_ID, attempts },
      });
      closeGone(res);
      console.log(`  [checkpoint] ${res.pushed ? 'pushed' : 'nothing to push'}; ${res.landed.length} file(s) confirmed on origin/main${(res.renamed || []).length ? `; ${res.renamed.length} moved onto a file renamed upstream` : ''}${(res.superseded || []).length ? `; ${res.superseded.length} gone upstream` : ''}${(res.deferred || []).length ? `; ${res.deferred.length} deferred to the next run (${res.deferred.map((d) => d.why).join('; ').slice(0, 200)})` : ''}`);
    } finally {
      for (const p of paths) { tracker.delete(p); if (tracker.expected) tracker.expected.delete(p); }
    }
  };

  // BRO-7944: a round killed between an accept and its checkpoint leaves the accepted text
  // uncommitted in the clone with a pending_push row. Adopt and land it (no lost text, no refetch).
  if (!LANE) try {
    const { orphanAccepts } = require('./lib/gap-recovery-batch');
    const { execFileSync } = require('child_process');
    const repo = fs.realpathSync(dir);
    const { landingKey } = require('./lib/review-texts-checkpoint');
    // Only this driver's accepts: recover-wayback-reviews (runId wayback-*) owns its own uncommitted files.
    const stillPending = new Map([...L.pendingPushInfo(L.readRows(ledgerPath))].filter(([k, v]) => !landedKeys.has(k) && !closedKeys.has(k) && !String(v.runId || '').startsWith('wayback-')));
    const o = orphanAccepts(stillPending, {
      readText: (k) => { try { return readJson(path.join(dir, k)).fullText || ''; } catch { return null; } },
      hashText: (t) => require('crypto').createHash('sha256').update(String(t)).digest('hex'),
      isDirty: (k) => { try { return execFileSync('git', ['-C', repo, 'status', '--porcelain', '--', k], { encoding: 'utf8' }).trim().length > 0; } catch { return false; } },
    });
    for (const k of o.adopt) {
      const abs = path.resolve(dir, k);
      tracker.add(abs); tracker.expected.set(abs, landingKey(readJson(abs))); pendingInfo.set(k, stillPending.get(k));
    }
    SUMMARY.adopted = o.adopt.length; SUMMARY.orphansGone = o.gone.length;
    if (o.adopt.length || o.gone.length) console.log(`  [adopt] ${o.adopt.length} uncommitted accepted review(s) from an earlier round; ${o.gone.length} pending with no text on disk`);
    if (o.adopt.length) flush('adopt-orphans');
  } catch (e) { console.error(`  [adopt] ${e.message}`); if (e && e.name === 'ReviewTextsPushError') SUMMARY.pushRetryFailed = true; }

  // BRO-8690 (12-05): a URL_FIND item whose pooled search is still running is
  // set aside until the rest of the pass is done, so the loop never blocks on a
  // slow search (one took ~25 min on 12-05) while other work waits.
  const order = work.map((_, i) => i);
  const ufDeferred = new Set();
  try {
    for (let k = 0; k < order.length; k++) {
      const i = order[k];
      let c = work[i];
      ufPool.advance(i);
      // Pooled searches never hold up the loop (deferred), so the slice no longer stops them: the run's time budget does.
      if (UFP.poolShouldStop({ elapsedMs: Date.now() - start, budgetMs: OPTS.timeBudgetMs })) ufPool.stop();
      // BRO-8690: defer / use the pooled search / search in place / skip (UFP.loopStep). A pooled search is
      // used, never thrown away, and the slice does not gate it (it costs the other strategies nothing).
      // BRO-8880: the budget check runs BEFORE the URL_FIND step: a 'wait' step below used to block on
      // slow pooled searches with the check after it (two shards ran 30 min over on 12-07).
      if (Date.now() - start > OPTS.timeBudgetMs) { console.log('\nTime budget reached.'); SUMMARY.timeBudgetHit = true; break; }
      let ufStep = null;
      if (c.strategy === 'URL_FIND') {
        const st = ufPool.state(i);
        const later = st === 'running' && ufDeferred.has(i) ? order.slice(k + 1) : [];
        const laterDone = later.some((j) => ufPool.state(j) === 'done');
        const laterRunning = later.filter((j) => ufPool.state(j) === 'running');
        ufStep = UFP.loopStep({ poolState: st, queued: ufPool.queued(i), deferred: ufDeferred.has(i), workLeftAfter: order.length - k - 1, laterDone, laterRunning: laterRunning.length > 0, sliceSpent: PO.urlFindSliceExhausted(urlFindSpentMs, process.env, sliceOpts) });
        if (ufStep === 'defer') { ufDeferred.add(i); ufPool.keep(i); order.push(i); continue; }
        // Drain only (no other work left to hold up): not charged to the slice; never waits past the run budget (BRO-8880).
        if (ufStep === 'wait') {
          if ((await UFP.raceDeadline(ufPool.waitAny([i, ...laterRunning]), OPTS.timeBudgetMs - (Date.now() - start))) === UFP.DEADLINE) { console.log('\nTime budget reached while waiting on pooled URL_FIND searches; leaving them.'); SUMMARY.timeBudgetHit = true; break; }
          order.push(i); continue;
        }
      }
      const ufReady = ufStep === 'ready';
      // BRO-8630: a login-url-first row whose URL_FIND cannot run tonight (cap or slice spent) gets its browser read instead.
      if (c.strategy === 'URL_FIND' && c.loginUrlFirst && !ufReady && ((!c.urlFindFreeOnly && urlFindRuns >= URL_FIND_MAX_PER_RUN) || PO.urlFindSliceExhausted(urlFindSpentMs, process.env, sliceOpts))) {
        const f = require('./lib/gap-login-url-first').noSlotFallback(c);
        if (f) { console.log(`  ${c.reviewKey}: no URL_FIND slot left, ${f.strategy} instead`); c = f; }
      }
      c = require('./lib/gap-archive-run-breaker').probeAfterBreaker(c, { breakerOpen: archiveBreaker.isOpen(), findSlots: probeSlots }); // BRO-9198
      if (c.archiveProbe && c.strategy === 'URL_FIND') probeSlots--;
      let strategy = c.strategy;
      try {
      if (Date.now() - start > OPTS.timeBudgetMs) { console.log('\nTime budget reached.'); SUMMARY.timeBudgetHit = true; break; }
      if (L.ceilingReachedNow({ file: ledgerPath, ceiling, runMode: runCeiling != null, acceptedThisRun: accepted })) { console.log(`\n${runCeiling != null ? 'Run' : 'Daily'} ceiling ${ceiling} reached.`); SUMMARY.ceilingHit = true; break; }
      if (L.killSwitchActive().active) { console.log('\nKill switch turned on mid-run; stopping.'); SUMMARY.killSwitchStop = true; break; }
      // BRO-7944: the run lock belongs to the parent (nightly/batch). If it died we no longer own exclusivity: stop.
      if (process.env.GAP_RECOVERY_RUN_LOCK_PARENT && String(process.ppid) !== process.env.GAP_RECOVERY_RUN_LOCK_PARENT) { console.log('\nParent (lock holder) is gone; stopping.'); SUMMARY.error = SUMMARY.error || 'parent_gone'; break; }
      // An accept must not wait uncommitted behind slow reviews that accept nothing (ship-check P1).
      if (tracker.size && Date.now() - lastFlushAt > CADENCE.maxMs) flush(`checkpoint ${accepted}`);
      // Full (paid-capable) URL_FIND slots are planned above; this backstop
      // holds the cap for any URL_FIND the plan did not mark.
      // BRO-7944: accepted by an earlier round and awaiting landing (or adopted above): nothing left to attempt.
      if (earlierPending.has(c.reviewKey) || pendingInfo.has(c.reviewKey)) continue;
      // A finished pooled search is still used with the paid slots gone; it just gets no paid step.
      if (c.strategy === 'URL_FIND' && !c.urlFindFreeOnly && urlFindRuns >= URL_FIND_MAX_PER_RUN && !ufReady) continue;
      // BRO-7942: URL_FIND ran ~55 of the 85 nightly minutes for 0/96 accepted: it gets a time slice.
      if (c.strategy === 'URL_FIND' && !ufReady && PO.urlFindSliceExhausted(urlFindSpentMs, process.env, sliceOpts)) { urlFindSliceSkipped++; continue; }
      if (c.strategy === 'ARCHIVE' && archiveBreaker.isOpen()) { archiveBreaker.noteSkipped(); continue; }
      let ufPlannedPaid = false;
      if (c.strategy === 'URL_FIND' && !c.urlFindFreeOnly && urlFindRuns < URL_FIND_MAX_PER_RUN) { urlFindRuns++; ufPlannedPaid = true; }
      // Browser preferred but no GUI: record the non-evidence row, then use the next strategy.
      for (const k of c.skipped) {
        if (k.strategy === 'BROWSER_SESSION' && String(k.reason).startsWith('browser_unavailable')) {
          record(c, 'BROWSER_SESSION', { outcome: 'browser_unavailable', reason: k.reason });
        }
      }
      strategy = c.strategy;
      stats.attempted++;
      console.log(`\n[${i + 1}/${work.length}] ${c.reviewKey} ${c.gapClass} -> ${strategy}`);

      let got;
      if (strategy === 'BROWSER_SESSION') {
        const ad = adapterFor(c.outletId);
        const s = await sessionFor(ad);
        got = s.failed ? { ok: false, outcome: s.failed.outcome, reason: s.failed.reason } : await S.browserSession(c, s);
        await markSessionLost(ad, s, got);
        // A session-level failure (no session for the outlet this run) is
        // non-evidence: record it and fall through to the next eligible
        // strategy, so a broken login never starves ARCHIVE run after run.
        const failed = sessions.get(ad.name).failed;
        if (!got.ok && failed && c.reselect) {
          record(c, 'BROWSER_SESSION', { outcome: got.outcome, reason: got.reason });
          const next = c.reselect({ BROWSER_SESSION: { ok: false, reason: `${failed.outcome}:${failed.reason}` } }).strategy;
          if (!next) { console.log(`  ✗ ${got.outcome} (${got.reason}); no fallback strategy`); continue; }
          console.log(`  browser ${got.outcome} (${got.reason}); falling back to ${next}`);
          strategy = next;
          got = null;
        }
      }
      if (got) { /* browser result above */ }
      else if (strategy === 'REFETCH_FREE') got = await S.refetchFree(c);
      else if (strategy === 'ARCHIVE') {
        if (archiveBreaker.isOpen()) { archiveBreaker.noteSkipped(); stats.attempted--; continue; } // fallback-reached ARCHIVE obeys the breaker too
        got = await S.archive(c);
        archiveBreaker.record(got);
        if (archiveBreaker.isOpen() && archiveBreaker.stats().skipped === 0) console.log(`  ARCHIVE breaker open: ${archiveBreaker.stats().blocked ? 'the archive blocks our snapshot reads' : `${archiveBreaker.stats().limit} consecutive rate_limited tries`}; skipping ARCHIVE for the rest of this run`);
      }
      else if (strategy === 'URL_REDISCOVER') got = await S.urlRediscover(c, serpKeys);
      else if (strategy === 'PAID_FETCH') got = await S.paidFetch(c);
      else if (strategy === 'URL_FIND') {
        if (!ufReady && PO.urlFindSliceExhausted(urlFindSpentMs, process.env, sliceOpts)) { urlFindSliceSkipped++; stats.attempted--; continue; } // fallback-reached URL_FIND obeys the slice too
        // A fallback-reached URL_FIND takes a paid slot only while one is left.
        const slot = require('./lib/gap-url-find').fallbackUrlFindSlot({
          plannedStrategy: c.strategy, freeOnly: c.urlFindFreeOnly, paidUsed: urlFindRuns, paidMax: URL_FIND_MAX_PER_RUN, freeMax: URL_FIND_FREE_MAX_PER_RUN,
        });
        if (!slot) { console.log('  link search is switched off for this run; left for another night'); stats.attempted--; continue; } // BRO-9198
        urlFindRuns = slot.paidUsed;
        const ufStart = Date.now();
        // Waiting on a pooled search after the rest of the pass (only deferred URL_FIND left) holds up no other work: not charged to the slice.
        let ufUncharged = 0;
        // The run-ahead search when there is one (same item, same planned slot), else searched here.
        const pooled = c === work[i] && ufReady;
        try {
          // BRO-8880: one search may finish a little past the budget (grace), never 30 min past it.
          got = await UFP.raceDeadline(pooled ? ufPool.take(i) : ufSearch(c, slot.freeOnly, ufInPlaceBudgets), OPTS.timeBudgetMs + UF_DEADLINE_GRACE_MS - (Date.now() - start));
          if (got === UFP.DEADLINE) { console.log(`\nTime budget reached during ${c.reviewKey}'s URL_FIND search; leaving it (no row).`); SUMMARY.timeBudgetHit = true; SUMMARY.urlFindAbandoned = (SUMMARY.urlFindAbandoned || 0) + 1; stats.attempted--; break; }
          if (pooled && k >= work.length) ufUncharged = Date.now() - ufStart;
          // A pooled search ran the free methods only; a paid-slot item runs its paid step here, one at a time
          // (race-free reservations): SERP plus a Bright Data re-read of links the free pass could not read (UFP.paidStepPlan).
          // The paid step is the loop's own URL_FIND time: it obeys the slice and the run budget (spent: it stays open for another night).
          const plan = pooled ? UFP.paidStepPlan(got, { paidSlot: c.strategy === 'URL_FIND' ? ufPlannedPaid : !slot.freeOnly, only: ufMethods }) : null;
          if (plan && Date.now() - start < OPTS.timeBudgetMs && !PO.urlFindSliceExhausted(urlFindSpentMs + (Date.now() - ufStart - ufUncharged), process.env, sliceOpts)) {
            // BRO-8880: a paid step still running at budget + grace is left; the free result is recorded and the loop stops next turn.
            const paid = await UFP.raceDeadline(ufSearch(c, false, null, plan.methods, plan.refused, plan.seeds), OPTS.timeBudgetMs + UF_DEADLINE_GRACE_MS - (Date.now() - start));
            if (paid === UFP.DEADLINE) { console.log(`  ${c.reviewKey}: paid step still running at the budget; keeping the free result`); SUMMARY.timeBudgetHit = true; }
            else got = UFP.mergePaidCompletion(got, paid, require('./lib/gap-url-find').urlFindOutcome, { seeded: Object.keys(plan.seeds) });
          }
        } finally { urlFindSpentMs += Date.now() - ufStart - ufUncharged; ufMeasured.items++; ufMeasured.spentMs = urlFindSpentMs; }
        if (got) got.waitMs = Date.now() - ufStart;
        // BRO-7962: the link was found but sits behind a paywall or bot check. When this
        // outlet has a logged-in browser tonight, read it there; the text then goes
        // through the same acceptance gate (identity, byline, date) as any URL_FIND find.
        const walled = require('./lib/gap-url-find').walledHandoffLink(got, {
          browserGateOpen: !runGates.BROWSER_SESSION,
          browserEnabled: require('./lib/gap-strategy-table').STRATEGY_FLAGS.BROWSER_SESSION.enabled,
          hasAdapter: adapterUsable(c.outletId, { explicitOutlets: OPTS.outlets }),
          outletId: c.outletId, // BRO-8630: a teaser read of the found link also goes to the login (washpost/newyorker)
        });
        // A search finished ahead of the loop skips the slice check above; its browser read does not (ship-check).
        if (walled && PO.urlFindSliceExhausted(urlFindSpentMs, process.env, sliceOpts)) console.log(`  walled link ${walled.url} (${walled.code}): URL_FIND slice spent, browser read waits for another night`);
        else if (walled) {
          const ad = adapterFor(c.outletId);
          const s = await sessionFor(ad);
          const bStart = Date.now();
          let b;
          try { b = s.failed ? { ok: false, outcome: s.failed.outcome, reason: s.failed.reason } : await S.browserSession({ ...c, url: walled.url }, s); } finally { urlFindSpentMs += Date.now() - bStart; } // part of the URL_FIND slice
          await markSessionLost(ad, s, b);
          console.log(`  walled link ${walled.url} (${walled.code}) -> browser: ${b.ok ? `read ${b.rawText.length} chars` : `${b.outcome} (${b.reason})`}`);
          if (b.ok) got = { ...b, url: walled.url, via: `url-find:${walled.method || '?'}:browser`, methods: { ...got.methods, [walled.method]: 'found' }, foundBy: walled.method || null, refusedCandidates: got.refusedCandidates, foundUnreadable: got.foundUnreadable, methodsOpen: got.methodsOpen, methodErrors: got.methodErrors, timings: got.timings, waitMs: got.waitMs };
          else got = require('./lib/gap-url-find').applyWalledBrowserResult(got, walled, b);
        }
      }
      else got = { ok: false, outcome: 'non_evidence', reason: `strategy_unbuilt:${strategy}` };

      // URL rediscovery spends the file's own SERP budget (shared serpRetryCount).
      if (strategy === 'URL_REDISCOVER' && got.serpRan) {
        const rg = require('./lib/review-guards');
        const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
        withReviewTextsLock(`gap-serp-count:${c.reviewKey}`, () => {
          const data = readReviewForUpdate(c.filePath);
          const patch = rg.recordSerpAttempt(c.show, { ...data, incompleteReason: L.serpGateReason(c.gapClass) });
          // The driver sets no terminal state: keep the shared count/cooldown,
          // never the permanent abandon flag (the count cap already stops us).
          delete patch.serpDiscoveryAbandoned;
          delete patch.staleWrongProductionRecoveryAbandoned;
          if (Object.keys(patch).length) {
            Object.assign(data, patch);
            persistReviewSnapshot({ filePath: c.filePath, data, trailingNewline: true });
            tracker.add(path.resolve(c.filePath));
          }
        });
      }

      const urlFindDetail = got.methods ? { policy: require('./lib/gap-url-find').URL_FIND_POLICY, refusalPolicy: require('./lib/gap-url-find').REFUSAL_POLICY, serpPolicy: require('./lib/gap-url-find').SERP_POLICY, methods: got.methods, foundBy: got.foundBy || null,
        refusedCandidates: got.refusedCandidates || [], foundUnreadable: got.foundUnreadable || [], ...(got.timings ? { ms: got.timings } : {}), ...(Number.isFinite(got.waitMs) ? { waitMs: got.waitMs } : {}), ...(got.methodErrors && Object.keys(got.methodErrors).length ? { methodErrors: got.methodErrors } : {}), ...(got.waybackQueue ? { waybackQueue: got.waybackQueue } : {}), ...(got.walledBrowser ? { walledBrowser: got.walledBrowser } : {}), ...(got.methodsOpen && Object.keys(got.methodsOpen).length ? { methodsOpen: got.methodsOpen } : {}) } : undefined;
      if (!got.ok) {
        console.log(`  ✗ ${got.outcome} (${got.reason})${got.methods ? ` ${JSON.stringify(got.methods)}` : ''}`);
        record(c, strategy, { outcome: got.outcome, reason: got.reason, ...L.refusalDiagnostics({ c, got }), ...(urlFindDetail ? { detail: urlFindDetail } : {}) });
        // A hard 404/410 on the stored url goes onto the record (httpStatus),
        // so the classifier routes it to URL_DEAD and url rediscovery ranks it.
        if (!got.url || got.url === c.url) {
          const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
          withReviewTextsLock(`gap-dead-url:${c.reviewKey}`, () => {
            const data = readReviewForUpdate(c.filePath);
            const patch = S.deadUrlStampPatch(data, { url: c.url, outcome: got.outcome, reason: got.reason });
            if (!patch) return;
            Object.assign(data, patch);
            persistReviewSnapshot({ filePath: c.filePath, data, trailingNewline: true });
            tracker.add(path.resolve(c.filePath));
            console.log(`    stamped httpStatus ${patch.httpStatus} (url dead -> URL_DEAD next run)`);
          });
        }
        continue;
      }
      const labels = LABELS[strategy] || {
        ...(adapterFor(c.outletId) || {}).labels,
      };
      const r = await recoverReviewTextVerified({
        filePath: c.filePath, rawText: got.rawText, url: got.url, expectUrl: c.url || null,
        headline: require('./lib/gap-acceptance').pageHeadline(got.html), pageDate: require('./lib/gap-acceptance').pagePublishDate(got.html, got.url || c.url), pageByline: require('./lib/gap-acceptance').pageByline(got.html, c.outletId),
        via: got.via || null, pageHtml: got.html || null,
        labels, tracker, ctxOpts: { reviewTextsDir: dir }, show: c.show,
      });
      if (!r.ok) {
        // A browser body the gate calls too short may be a logged-out page:
        // re-probe the session before recording it as evidence (BRO-7171).
        if (strategy === 'BROWSER_SESSION' && r.code === 'too_short') {
          const ad = adapterFor(c.outletId);
          const s = ad && sessions.get(ad.name);
          if (s && !s.failed && s.probe) {
            const { resolveBrowserMiss } = require('./lib/browser-outlet-adapters');
            const v = await resolveBrowserMiss({ text: got.rawText }, { probe: s.probe, minAuthChars: s.minAuthChars || 1, refusalCode: 'too_short' });
            if (v.action === 'stop') {
              console.log(`  ✗ auth_failed (${v.reason}): too-short body from a lost session, not evidence`);
              record(c, strategy, { outcome: 'auth_failed', reason: v.reason, url: got.url });
              await s.close().catch(() => {});
              sessions.set(ad.name, { failed: { outcome: 'auth_failed', reason: v.reason } });
              SUMMARY.authOkOutlets = SUMMARY.authOkOutlets.filter((n) => n !== ad.name);
              if (!SUMMARY.authFailedOutlets.includes(ad.name)) SUMMARY.authFailedOutlets.push(ad.name);
              continue;
            }
          }
        }
        const outcome = L.outcomeForGateRefusal(r.code);
        console.log(`  ✗ ${outcome} (${r.code}): ${String(r.reason).slice(0, 160)}`);
        // URL_FIND: the found link was refused by the live gate (LLM identity
        // check included); its method stays un-done so the next night tries
        // the other links (this url is skipped from now on).
        // BRO-8691: what the copy says about the stored text (gap-corroborated-complete reads it).
        const copyMatch = r.decision && typeof r.decision.storedCoverage === 'number'
          ? { storedHash: r.decision.storedHash, storedCoverage: r.decision.storedCoverage, fetchedTeaser: r.decision.fetchedTeaser === true }
          : {};
        const detail = { via: got.via, llmAsked: !!r.llmAsked, ...(strategy === 'BROWSER_SESSION' ? (() => { const st = readJson(c.filePath).fullText; const { cleanText, stripTrailingJunk } = require('./lib/text-cleaning'); return PO.subscriberReadDetail({ code: r.code, reason: r.reason, storedText: st, storedCleaned: stripTrailingJunk(cleanText(String(st || ''))), fetchedCleaned: r.decision && r.decision.cleanedText }); })() : {}), ...copyMatch, ...(got.rawText ? { fetchedHash: require('crypto').createHash('sha1').update(String(got.rawText).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16) } : {}), ...(urlFindDetail ? { ...urlFindDetail, methods: { ...urlFindDetail.methods, [got.foundBy]: 'found_refused_live' } } : {}) };
        record(c, strategy, { outcome, reason: r.code, ...L.refusalDiagnostics({ c, got, r }), detail });
        continue;
      }
      accepted++;
      stats.accepted++;
      let priorFullTextHash = null;
      try { priorFullTextHash = readJson(c.filePath).textRecoveryProvenance.priorFullTextHash; } catch { /* none */ }
      const info = { reviewKey: c.reviewKey, gapClass: c.gapClass, strategy, url: r.landedUrl || got.url, bytesBefore: c.bytesBefore, bytesAfter: r.newLen, priorFullTextHash, runId: RUN_ID, priorTier: r.decision.priorTier || null, newTier: r.decision.newTier || null };
      pendingInfo.set(c.reviewKey, info);
      console.log(`  ✓ accepted ${r.newLen} chars via ${got.via} (tier ${r.decision.priorTier} -> ${r.decision.newTier})`);
      record(c, strategy, { outcome: 'pending_push', reason: 'accepted', url: r.landedUrl || got.url, bytesAfter: r.newLen, priorFullTextHash, detail: { via: got.via, acceptedHash: acceptedHash(c.filePath), priorTier: r.decision.priorTier || null, newTier: r.decision.newTier, ...(urlFindDetail || {}) } });
      stats.byStrategy[strategy].accepted++;
      // Every 5 accepts, or once an accept has waited 2 minutes: an uncommitted
      // write in the shared review-texts clone is lost to any other job's
      // reset (BRO-7171 2026-11-10: a URL_FIND accept, ~6 min per review, was
      // wiped by a concurrent cleanup job's `git reset` before checkpoint 5).
      if (accepted % CADENCE.everyAccepts === 0 || strategy === 'URL_FIND' || Date.now() - lastFlushAt > CADENCE.maxMs) flush(`checkpoint ${accepted}`);
      await new Promise((res) => setTimeout(res, 1500));
      } catch (e) {
        // Renamed/deleted under us: skip this review (non-evidence), keep the night going.
        if (!L.isVanishedReviewFile(e, c.filePath)) throw e;
        console.log(`  ✗ non_evidence (file_vanished): ${c.reviewKey} was renamed or removed by another writer`);
        record(c, strategy, { outcome: 'non_evidence', reason: 'file_vanished', detail: { url: c.url || null } });
      }
    }
    flush('final');
  } catch (e) {
    runError = e;
    // BRO-7702: only a bare push failure may be cleared by the nightly's push
    // retry; a crash (or lost text, ReviewTextsLandingError) followed by a
    // failed flush stays a failed night.
    SUMMARY.pushOnlyFailure = e && e.name === 'ReviewTextsPushError';
    // Commit and push what was already accepted before stopping, so no text
    // sits uncommitted with a pending_push row nothing will resolve. (Not after
    // a push failure: that work is already committed and journaled.)
    if (!(e instanceof ReviewTextsPushError)) {
      try { flush('after-error'); } catch (e2) { console.error(`  [checkpoint after error] ${e2.message}`); if (e2 instanceof ReviewTextsPushError) runError = e2; }
    }
  } finally {
    ufPool.stop();
    for (const s of sessions.values()) if (s && s.close) await s.close().catch(() => {});
  }

  recordSpend();
  Object.assign(SUMMARY, { mode: 'live', attempted: stats.attempted, accepted: stats.accepted, landed: landedKeys.size, landedImproved: improvedKeys.size, urlFindSpentMin: Math.round(urlFindSpentMs / 6000) / 10, urlFindSliceSkipped, archiveBreaker: archiveBreaker.stats(), archiveBlockStands: require('./lib/archive-rate-limiter').snapshotBlockNotedAt() !== null, urlFindPlanned: ufPool.eligibleCount, urlFindSliceMin: Math.round(PO.urlFindSliceMs(process.env, sliceOpts) / 6000) / 10, urlFindPool: { ...ufPool.stats, concurrency: UFP.urlFindConcurrency(), lookahead: ufLookahead }, urlFindPaidUsed: S.urlFindPaidUsed(), byStrategy: stats.byStrategy, runId: RUN_ID });
  if (runError) {
    SUMMARY.error = String(runError.message).slice(0, 300); SUMMARY.pushFailed = runError instanceof ReviewTextsPushError;
    // BRO-7702: the git/push-with-retry output was captured and dropped, so a failed night said only "exit 1".
    if (runError.output) { SUMMARY.pushOutputTail = String(runError.output).slice(-800); }
  }
  console.log('\n' + '='.repeat(60));
  console.log(`Run ${RUN_ID}: attempted ${stats.attempted}, accepted ${stats.accepted}, landed (recovered rows) ${landedKeys.size}, tier improved ${improvedKeys.size}; URL_FIND ${Math.round(urlFindSpentMs / 60000)} min used, ${urlFindSliceSkipped} past the slice`);
  for (const [s, b] of Object.entries(stats.byStrategy)) {
    console.log(`  ${s.padEnd(16)} attempted ${b.attempted}  accepted ${b.accepted}  yield ${b.attempted ? Math.round((100 * b.accepted) / b.attempted) : 0}%  ${JSON.stringify(b.outcomes)}`);
  }
  try { console.log(`  live SERP queries this run: ${require('./lib/url-discovery').getSerpQueryCount()}`); } catch { /* not loaded */ }
  if (runError) {
    if (runError instanceof ReviewTextsPushError) {
      console.error(`PUSH FAILED: ${runError.message} (pending_push rows stay; next run retries before new work)`);
      if (runError.output) console.error(`push output (tail):\n${String(runError.output).slice(-1500)}`);
    }
    throw runError;
  }
  return 0;
}

/**
 * BRO-8277: the paid calls this process made, read from the in-process counters.
 * Called on EVERY exit path (normal end, error, early refusal, SIGTERM) so the
 * batch's spend cap never has to guess: a summary with no spend field used to be
 * booked as the round's whole BD/SERP allowance. A counter module that was never
 * loaded made no calls (0). Only a summary-less (SIGKILLed) round stays unknown.
 */
function measuredSpend() {
  const loaded = (m) => !!require.cache[require.resolve(m)];
  const bd = loaded('./lib/scraper') ? (require('./lib/scraper').getScraperStats().bdRequests || 0) : 0;
  const serp = loaded('./lib/url-discovery') ? (require('./lib/url-discovery').getSerpQueryCount() || 0) : 0;
  return { bd, serp };
}
function recordSpend() {
  try { SUMMARY.spend = measuredSpend(); } catch { SUMMARY.spend = null; }
}

// BRO-7944: a timed-out/killed round (batch runner SIGTERM) still leaves its summary behind.
process.on('SIGTERM', () => { SUMMARY.error = SUMMARY.error || 'terminated (SIGTERM)'; recordSpend(); writeSummary(); process.exit(143); });

main()
  .then((code) => { process.exitCode = code || 0; })
  .catch((e) => { console.error('FATAL:', e.stack || e.message); if (!SUMMARY.error) SUMMARY.error = String(e.message).slice(0, 300); process.exitCode = 1; })
  .finally(() => {
    recordSpend();
    writeSummary();
    // Every attempt reaches the published data/audit mirror, not only nightly
    // ones (BRO-7171 2026-11-10). Plumbing push of the ledger file only; a
    // failure leaves the rows in the state file for the next nightly.
    if (RUN_LEDGER && L.manualRunShouldPublish({ dryRun: OPTS.dryRun, ledgerPath: RUN_LEDGER })) {
      try {
        const p = require('./lib/gap-recovery-publish').publishLedgers({
          repoDir: ROOT,
          files: [{ rel: path.join('data', 'audit', 'gap-recovery-attempts.jsonl'), localPath: RUN_LEDGER }],
          message: `data: gap-recovery manual run ledger (${RUN_ID}) [skip ci]\n\nBRO-7171: manual driver run rows, published by plumbing.`,
          attempts: 3,
          log: (m) => console.log(`  [ledger publish] ${m}`),
        });
        if (!p.pushed) console.log('  [ledger publish] attempts ledger already on origin/main');
      } catch (e) { console.error(`  [ledger publish] FAILED: ${e.message} (rows stay in ${RUN_LEDGER}; the nightly publishes them)`); }
    }
    // fetchPage's Playwright tiers keep a browser alive for reuse.
    let cleanup = null;
    try { if (require.cache[require.resolve('./lib/scraper')]) cleanup = require('./lib/scraper').cleanup; } catch { /* not loaded */ }
    Promise.resolve(cleanup ? cleanup().catch(() => {}) : null).finally(() => process.exit(process.exitCode || 0));
  });
