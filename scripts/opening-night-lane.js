#!/usr/bin/env node
'use strict';
/**
 * Opening-night lane, production run (BRO-4831). Arm-check, claim the night lease, run discovery -> fetch -> score ->
 * publish for the night window, release. Not scheduled by any workflow yet.
 *
 *   npx tsx scripts/opening-night-lane.js --show=ID --night=YYYY-MM-DD --core-dir=/tmp/core-data-checkout
 *       [--holder=gha-<run id>] [--adapters=config.json] [--max-age-hours=N] [--ledger-dir=DIR]
 *
 * tsx is needed because the ensemble scorer is TypeScript. --holder defaults to gha-$GITHUB_RUN_ID, else
 * local-<pid>-<epoch>, and must be unique per starter. Exit codes: see scripts/lib/opening-night-lane/driver.js.
 * A plain arm check without a run is `node scripts/opening-night-lane-rehearse.js --arm-check`.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
require('./lib/provider-telemetry').adoptArgvShow(); // BRO-8325: single-show script, its spend belongs to --show=ID
const { hasHelpFlag } = require('./lib/cli-help');
const driver = require('./lib/opening-night-lane/driver');

const argv = process.argv.slice(2);
const arg = (n) => (argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3) || null;

async function main() {
  if (hasHelpFlag(argv)) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return 0; }
  const repoDir = path.resolve(__dirname, '..');
  const showId = arg('show'); const night = arg('night'); const coreDir = arg('core-dir');
  if (!showId || !/^\d{4}-\d{2}-\d{2}$/.test(night || '') || !coreDir) { console.error('usage: --show=ID --night=YYYY-MM-DD --core-dir=PATH (see --help)'); return 2; }
  const holder = arg('holder') || (process.env.GITHUB_RUN_ID ? `gha-${process.env.GITHUB_RUN_ID}` : `local-${process.pid}-${Date.now()}`);
  const shows = JSON.parse(fs.readFileSync(path.join(repoDir, 'data', 'shows.json'), 'utf8'));
  const show = (Array.isArray(shows) ? shows : shows.shows || []).find((s) => s.id === showId);
  if (!show) { console.error(`unknown show ${showId}`); return 2; }
  if (!fs.existsSync(path.join(coreDir, 'reviews.json'))) { console.error(`--core-dir ${coreDir} has no reviews.json (want the core-data git checkout)`); return 2; }
  const hours = Number(arg('max-age-hours'));
  const deps = driver.buildRealLaneDeps({
    show, night, holder, repoDir, coreDir: path.resolve(coreDir),
    openingDate: show.openingDate, timeZone: require('./lib/local-date').tzForShow(show) || 'America/New_York', // BRO-7890: same zone the rebuild dates rows in
    ledgerDir: path.resolve(arg('ledger-dir') || path.join(repoDir, 'data', 'opening-night', 'ledger')),
    recordFile: require('./lib/opening-night-lane/rehearsal').rehearsalRecordFile(repoDir, 'recorded'), // BRO-6619: a synthetic pass never arms
    maxAgeMs: hours > 0 ? hours * 60 * 60 * 1000 : undefined,
    adaptersConfig: arg('adapters') ? JSON.parse(fs.readFileSync(arg('adapters'), 'utf8')) : {},
    routeAlert: require('./lib/owner-alert-router').routeAlert,
    // BRO-7748: near-miss and found-not-live alerts during the night (Discord + coordinator card).
    notifyPressSignals: require('./lib/press-night-signals-notify').createPressSignalsNotifier(),
    ScorerClass: require('./llm-scoring/ensemble-scorer.ts').EnsembleReviewScorer,
    // BRO-7283: the same within-band comparative pass the regular pipeline runs (comparative-core.ts), run at score time so the
    // published score is the settled one. <2 models = nothing moves, the isolated scores publish as they always did.
    settleFor: !require('./lib/opening-night-lane/settle-flag').parseSettleFlag(process.env.LANE_COMPARATIVE_SETTLE_ENABLED) ? null : ({ show: s, reviewTextsDir }) => {
      const core = require('./llm-scoring/comparative-core.ts');
      return async ({ file }) => {
        const models = core.availableModels();
        if (models.length < 2) return { changed: [], unsettled: [{ reason: `only ${models.length} comparative model(s) available` }] };
        const st = await core.settleShow(s.id, { reviewTextsDir, models, onlyFile: file, log: (l) => console.log(l) });
        return { changed: st.changedFiles, unsettled: st.unsettled, rescoresDone: st.rescoresDone };
      };
    },
  });
  // BRO-6618: in the night workflow the lease outlives this process. The driver's `finally` calls deps.release, so swap in a
  // renewal (a fresh 30-minute TTL for the push) and let the workflow release it after push-review-texts succeeds.
  if (process.env.OPENING_NIGHT_LANE_RELEASE_BY_WORKFLOW === '1') {
    const renew = deps.heartbeat;
    deps.release = async () => {
      const r = await renew();
      console.log(r && r.ok ? 'opening-night lane: lease kept for the workflow to release after the review-texts push' : `opening-night lane: final lease renewal failed (${(r && r.reason) || 'unknown'}); the lease expires by TTL`);
    };
  }
  const out = await driver.runProductionLane({ show, night, holder, deps });
  console.log(JSON.stringify({ show: showId, night, holder, exit: out.exit, reason: out.reason, passes: out.result && out.result.passes }));
  // BRO-6620: lane-live's stood-down page step reads the reason (held-by-other is the second starter, not a page).
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `reason=${String(out.reason || '').replace(/[\r\n]/g, ' ')}\n`);
  return out.exit;
}

main().then((code) => { process.exitCode = code; }).catch((e) => { console.error(`opening-night-lane: ${e.message}`); process.exitCode = 1; });
