#!/usr/bin/env node
/**
 * monitor-outlet-recency.js — flags T1/T2 outlets that have gone silent
 * beyond their own cadence.
 *
 * Root cause this closes (card #582): outlet-cadence.js's market-pulse-aware
 * classification already runs weekly inside audit-critic-coverage.js, but its
 * persistent state file (data/audit/outlet-heartbeat-state.json) was never
 * added to that workflow's commit step — so the "2 consecutive red weeks"
 * streak reset to zero every run and could never cross the alert threshold.
 * NY Post (silent since 2026-04-27) and Hollywood Reporter (silent since
 * 2026-04-15) went 3 months undetected as a result. This script is the
 * standalone, independently-runnable + testable surface for that same
 * cadence logic, and audit-critic-coverage.yml now also commits the
 * heartbeat state so the existing 2-week alert can actually fire.
 *
 * Usage:
 *   node scripts/monitor-outlet-recency.js               # print flagged outlets, exit 1 if any
 *   node scripts/monitor-outlet-recency.js --dry-run      # print only, always exit 0
 *   node scripts/monitor-outlet-recency.js --json         # machine-readable output
 *   node scripts/monitor-outlet-recency.js --write-baseline  # ack current backlog (card #643)
 *   node scripts/monitor-outlet-recency.js --renew-baseline[=<outlet>::<market>,...]  # same, re-acking the named pairs (bare: all) from today (BRO-3364: an ack holds for one silence, max 1 year)
 *
 * --write-baseline snapshots the currently-flagged outlet×market pairs into
 * data/audit/outlet-heartbeat-baseline.json. The "Quality: outlet-heartbeat
 * red flags" digest check (scripts/health-check.js) alerts only on rows NOT
 * in that baseline once they cross the redStreak>=2 threshold — mirrors
 * audit-star-score-mismatch.js's --write-baseline pattern.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { buildCadenceReport } = require('./lib/outlet-cadence');
const { baselineKeysToWrite, isQuietRow, ackDocForRows, stampAckSilence } = require('./lib/outlet-heartbeat-state');
const { buildBaseline, parseRenewArg, unknownRenewKeys } = require('./lib/baseline-ttl');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');

function resolveDataFile(relPath) {
  const worktreePath = path.join(REPO_ROOT, relPath);
  if (fs.existsSync(worktreePath)) return worktreePath;
  const mainPath = path.join(MAIN_REPO_ROOT, relPath);
  if (fs.existsSync(mainPath)) return mainPath;
  return worktreePath;
}

function marketOfCategory(cat) {
  if (cat === 'west-end' || cat === 'off-west-end') return 'west-end';
  if (cat === 'off-broadway') return 'off-broadway';
  if (cat === 'broadway') return 'broadway';
  return null;
}

/**
 * Pure: given reviews.json rows + outlet registry + a showId->category map,
 * return the red (silent-beyond-cadence) T1/T2 outlet×market rows.
 * Exported so tests can exercise it against a small fixture without
 * touching the live corpus.
 */
function getFlaggedOutlets(reviews, outlets, showCategoryById, opts = {}) {
  const marketOf = (showId) => marketOfCategory(showCategoryById[showId]);
  const rows = buildCadenceReport(reviews, outlets, { marketOf, maxTier: 2, ...opts });
  return rows.filter((r) => r.status === 'red').sort((a, b) => b.silentDays - a.silentDays);
}

function baselinePath() {
  if (process.env.OUTLET_HEARTBEAT_BASELINE) return process.env.OUTLET_HEARTBEAT_BASELINE;
  return path.join(REPO_ROOT, 'data', 'audit', 'outlet-heartbeat-baseline.json');
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const jsonOut = args.includes('--json');
  const renewBaseline = parseRenewArg(args); // null | true | Set of outlet::market keys
  const writeBaseline = renewBaseline !== null || args.includes('--write-baseline');

  const reviewsData = JSON.parse(fs.readFileSync(resolveDataFile('data/reviews.json'), 'utf8'));
  const outletsData = JSON.parse(fs.readFileSync(resolveDataFile('data/outlet-registry.json'), 'utf8'));
  const showsData = JSON.parse(fs.readFileSync(resolveDataFile('data/shows.json'), 'utf8'));

  const reviews = reviewsData.reviews || reviewsData;
  const outlets = outletsData.outlets || outletsData;
  const shows = showsData.shows || showsData;

  const showCategoryById = {};
  for (const s of shows) if (s.id) showCategoryById[s.id] = s.category;

  const flagged = getFlaggedOutlets(reviews, outlets, showCategoryById);

  if (writeBaseline) {
    // Only baseline rows that have actually crossed the digest's own
    // redStreak>=2 threshold (scripts/lib/outlet-heartbeat-state.js) — not
    // every row this LIVE recompute currently sees as 'red'. A row on its
    // first red week hasn't alerted yet; baselining it here would suppress
    // its first real alert before it's ever triaged (BRO-2521 what-else:
    // caught thewrap::off-broadway, redStreak=1, getting pre-baselined by
    // the old unconditional `flagged.map(...)`).
    const stateFile = resolveDataFile('data/audit/outlet-heartbeat-state.json');
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
    const p = baselinePath();
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* first write */ }
    // An ack whose outlet has published since is about an old silence: a write re-acks it as new.
    const live = ackDocForRows(prev, flagged);
    if (prev) prev = { ...prev, entries: Object.fromEntries(Object.entries(prev.entries || {}).filter(([k]) => live.keys.includes(k))) };
    // BRO-7758: quiet (dormant/selective) pairs keep an ack they already hold.
    const keys = baselineKeysToWrite(flagged, state, new Set((prev && prev.keys) || []));
    const unknown = unknownRenewKeys(renewBaseline, keys);
    if (unknown.length) { console.error(`--renew-baseline names pair(s) not currently baselinable: ${unknown.join(', ')}`); process.exit(2); }
    const { doc: payload, stats } = buildBaseline(keys, prev, {
      renew: renewBaseline || false,
      meta: {
        description: 'Known/acknowledged outlet×market pairs already silent beyond cadence (card #643). The "Quality: outlet-heartbeat red flags" digest check (scripts/health-check.js) alerts only on pairs NOT listed here once they cross the redStreak>=2 threshold. Only rows that have actually crossed that threshold get baselined here (see BRO-2521) — a merely-red-this-week row is left off so it can still alert once triaged. Each ack records the lastReviewDate of the silence it is about (BRO-7758): it holds while that silence lasts (max 365 days) and lapses once the outlet publishes again; an entry without lastReviewDate expires after ttlDays (BRO-3364). Regenerate after triaging with: node scripts/monitor-outlet-recency.js --write-baseline (keeps existing acks\' dates); --renew-baseline=<outlet>::<market> re-acks one pair from today, bare --renew-baseline every listed pair.',
      },
    });
    stampAckSilence(payload, prev, flagged);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(payload, null, 2) + '\n');
    console.error(`Wrote baseline: ${keys.length} known silent outlet×market pair(s) (redStreak>=2) → ${p} (${stats.added} new, ${stats.kept} kept their ack date, ${stats.renewed} renewed, ${stats.dropped} dropped)`);
    process.exit(0);
  }

  if (jsonOut) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), flagged }, null, 2));
  } else {
    console.error(`=== Outlet recency monitor (${flagged.length} T1/T2 outlet×market rows silent beyond cadence) ===`);
    for (const r of flagged) {
      const cov = typeof r.coverageRate === 'number' ? `, coverage ${Math.round(r.coverageRate * 100)}% → missed ${r.missedOpenings}/${r.missesNeeded ?? '∞'} openings` : '';
      console.error(`  ${isQuietRow(r) ? 'quiet' : 'RED  '} ${r.outletId} / ${r.market}  silent ${r.silentDays}d (threshold ${r.thresholdDays}d, median gap ${r.medianGapDays}d, last review ${r.lastReviewDate}${cov})`);
    }
    if (!flagged.length) console.error('  (none)');
  }

  if (dryRun) process.exit(0);
  process.exit(flagged.some((r) => !isQuietRow(r)) ? 1 : 0); // BRO-7758: dormant/selective-coverage pairs never fail the run
}

if (require.main === module) main();

module.exports = { getFlaggedOutlets, marketOfCategory };
