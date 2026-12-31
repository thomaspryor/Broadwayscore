#!/usr/bin/env npx ts-node --project scripts/tsconfig.json

/**
 * LLM Review Scoring Pipeline
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts [options]
 *
 * Options:
 *   --show=<slug>         Process only one show
 *   --all                 Process all shows (default if no --show)
 *   --unscored-only       Only score reviews without existing LLM scores (default: true)
 *   --rescore             Re-score even if already scored
 *   --needs-rescore       Only score reviews flagged with needsRescore=true (excerpt→fullText upgrades)
 *   --outdated            Re-score reviews with promptVersion older than current PROMPT_VERSION
 *   --force-full-run      Skip the A/B distribution check (required for --outdated runs >100 reviews)
 *   --stale-scores        Score reviews with stale excerpt-based scores that now have fullText
 *   --retry-emergency     Retry stuck singleModelEmergency reviews once (clears flag if 2+ models succeed)
 *   --ensemble-source=X   Only rescore reviews with this ensembleSource (e.g. two-model-fallback)
 *   --score-range=MIN-MAX Only process reviews with existing LLM score in this range (e.g. 78-82)
 *   --dry-run             Don't save results, just print what would happen
 *   --verbose             Detailed logging
 *   --limit=N             Only process N reviews
 *   --calibrate           Run calibration analysis after scoring
 *   --validate            Run aggregator validation after scoring
 *   --model=<model>       Claude model to use (sonnet or haiku)
 *   --ensemble            Use ensemble mode (Claude + OpenAI for triangulation)
 *   --ground-truth        Run ground truth calibration against numeric ratings
 *   --rate-limit=N        Delay between API calls in ms (default: 100)
 *
 * Examples:
 *   # Score all unscored reviews for one show
 *   ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --show=cabaret-2024
 *
 *   # Score with ensemble mode (Claude + OpenAI)
 *   ANTHROPIC_API_KEY=sk-... OPENAI_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --ensemble --limit=10
 *
 *   # Score all shows, run calibration and validation
 *   ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --all --calibrate --validate
 *
 *   # Dry run with verbose output
 *   ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --dry-run --verbose --limit=5
 *
 *   # Run ground truth calibration against numeric ratings
 *   npx ts-node scripts/llm-scoring/index.ts --ground-truth
 *
 *   # Just run calibration (no scoring)
 *   npx ts-node scripts/llm-scoring/index.ts --calibrate-only
 *
 *   # Just run validation (no scoring)
 *   npx ts-node scripts/llm-scoring/index.ts --validate-only
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { ReviewScorer } from './scorer';
import { EnsembleReviewScorer, ModelOutcome, ScoreReviewFileResult } from './ensemble-scorer';
import {
  assembleRequests,
  estimateBatchUsage,
  submitBatches,
  pollUntilTerminal,
  fetchAndMerge,
  recordBatchSpend,
  outcomesForItem,
  buildBatchState,
  computeInputHash,
  BatchState,
  PendingBatchItem,
} from './batch-runner';
import { runCalibration, runEnsembleCalibration } from './calibration';
import { runValidation } from './validation';
import { findGroundTruthReviews, calculateGroundTruthCalibration, printGroundTruthReport } from './ground-truth';
import { ReviewTextFile, ScoringPipelineOptions, PipelineRunSummary, OpenAIScoringModel } from './types';

// Import content quality module for garbage detection
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assessTextQuality, qualityOptsFor, detectGarbageFromReasoning, hasBotStubTruncationSignal } = require('../lib/content-quality.js');
const { getBestTextForScoring } = require('../lib/text-quality');
const { shouldSuppressExcerptOnlyWrongShow, shouldSuppressExcerptOnlyNotAReview, shouldSuppressExcerptOnlyAggregatorListed, shouldSuppressThinTextNotAReview } = require('../lib/excerpt-wrongshow-guard');
const { invalidateWrongProductionAutoClear, invalidateWrongShowAutoClear } = require('../lib/review-write-guard');
const { laneBypasses } = require('../lib/opening-night-lane/trust-model');
const { writableShowIds } = require('../lib/opening-night-lane/lease-guard');
const { humanClearOverridingRejection } = require('../lib/human-cleared-rejection');
const { EXCERPT_FIELDS } = require('../lib/excerpt-fields');
// Shared with the cascade gate's queue counter (scripts/count-scoring-queue.js)
// so "would this review be scoreable?" has exactly one answer — see task #652.
const { selectScorableText, strippedFullTextSelection } = require('../lib/scorable-text');
const { declaredRunsForPrompt } = require('../lib/declared-runs');
const { rescoreFixesBandContradiction } = require('../lib/published-score-star-band');
// Same predicates the cascade gate counts with — one source, so the gate can
// never again believe there is work the scorer will not take (task #652).
const {
  isActionableUnscored,
  isActionableRescore,
  isActionableStale,
  isActionableEmergencyRetry,
} = require('../lib/scoring-queue-counts');

import { detectMultiShow } from './multi-show-detector';
import { trimMultiShowText } from './trim-multi-show';
import { PROMPT_VERSION, SYSTEM_PROMPT_V5, buildPromptV5, BUCKET_RANGES } from './config';
import { isScoreable } from './is-scoreable';
require('../lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { detectPreOpeningInterviewFeature } = require('../lib/preopening-interview-signal');
const { emitStage } = require('../lib/stage-latency');
const { decideBatchDrain, decideDrainFollowUp, mayStartNewBatch, routeNewReview, SYNC_FALLBACK_MAX_REVIEWS } = require('../lib/batch-drain-decision');
const { urgentScoringShowIds, takeWithLongestWaiting, waitingSinceMs } = require('../lib/scoring-lane');
const { loadReviewEvidence } = require('../lib/review-evidence');
const { clearFailureFlags } = require('../lib/clear-failure-flags');
const { writeFileIfChanged } = require('../lib/write-if-changed');
const { isInFallbackCooldown } = require('../lib/manual-clear-fallback-cooldown');
const { markRescoreComplete, stampTerminalScoringFailure, isBlockedFromRescore, isDeterministicTextGateFailure, stampRejectedTextFingerprint, isBlockedByStickyRejection, isHallucinationRefusal, applyScoringFailureMemory } = require('../lib/rescore-lifecycle');
const { NO_JUDGMENT_OF_SHOW, settleNoOpinionOfShow } = require('../lib/no-opinion-of-show');
const { pushWithRetry } = require('../lib/push-with-retry.js');
// venue-classification import removed — market context now passed via input-builder

// ========================================
// SEMVER COMPARISON
// ========================================

/**
 * Compare two semver strings. Returns <0 if a<b, 0 if equal, >0 if a>b.
 */
function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// ========================================
// A/B DISTRIBUTION CHECK (RESCORE GUARDRAIL)
// ========================================

const AB_SAMPLE_SIZE = 50;
const AB_BUCKET_SHIFT_THRESHOLD = 5; // % shift in any bucket triggers warning

interface ABCheckResult {
  passed: boolean;
  sampleSize: number;
  bucketShifts: Record<string, { old: number; new: number; shift: number }>;
  meanSignedDrift: number;
  meanAbsDrift: number;
  details: string;
}

/**
 * Before a bulk rescore, sample N reviews, score them with the new prompt,
 * and compare against their existing scores. If the distribution shifts
 * significantly, refuse to proceed without --force-full-run.
 */
async function runABDistributionCheck(
  files: Array<{ path: string; data: ReviewTextFile }>,
  getScorableText: (data: ReviewTextFile, filePath: string) => string | null,
  scorer: EnsembleReviewScorer,
  verbose: boolean
): Promise<ABCheckResult> {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`  RESCORE A/B DISTRIBUTION CHECK`);
  console.log(`  Scoring ${AB_SAMPLE_SIZE} random reviews with new prompt (v${PROMPT_VERSION})`);
  console.log(`  to compare against their existing scores.`);
  console.log(`${'='.repeat(60)}\n`);

  // Sample reviews that have existing scores (for comparison)
  const withScores = files.filter(f => (f.data as any).llmScore?.score != null);
  const shuffled = [...withScores].sort(() => Math.random() - 0.5);
  const sample = shuffled.slice(0, AB_SAMPLE_SIZE);

  const buckets = ['Rave', 'Positive', 'Mixed', 'Negative', 'Pan'] as const;
  const oldBucketCounts: Record<string, number> = {};
  const newBucketCounts: Record<string, number> = {};
  for (const b of buckets) { oldBucketCounts[b] = 0; newBucketCounts[b] = 0; }

  const drifts: number[] = [];
  let scored = 0;

  for (let i = 0; i < sample.length; i++) {
    const { path: filePath, data: reviewFile } = sample[i];
    const text = getScorableText(reviewFile, filePath);
    if (!text) continue;

    const oldScore = (reviewFile as any).llmScore.score as number;
    const oldBucket = (reviewFile as any).llmScore.bucket as string;

    process.stdout.write(`  [${i + 1}/${sample.length}] ${reviewFile.showId} / ${reviewFile.outletId || ''}... `);

    try {
      const result = await scorer.scoreReview(text);
      if (!result || !('score' in result)) {
        console.log('SKIPPED (rejection/error)');
        continue;
      }

      const newScore = result.score;
      const newBucket = result.bucket;
      const drift = newScore - oldScore;
      drifts.push(drift);

      oldBucketCounts[oldBucket] = (oldBucketCounts[oldBucket] || 0) + 1;
      newBucketCounts[newBucket] = (newBucketCounts[newBucket] || 0) + 1;
      scored++;

      const dir = drift > 0 ? '↑' : drift < 0 ? '↓' : '=';
      console.log(`${oldScore}→${newScore} (${dir}${Math.abs(drift)}) [${oldBucket}→${newBucket}]`);
    } catch (e: any) {
      console.log(`ERROR: ${e.message?.slice(0, 60)}`);
    }
  }

  if (scored < 10) {
    return {
      passed: true,
      sampleSize: scored,
      bucketShifts: {},
      meanSignedDrift: 0,
      meanAbsDrift: 0,
      details: 'Too few reviews scored for comparison — proceeding.'
    };
  }

  // Calculate stats
  const meanSigned = drifts.reduce((a, b) => a + b, 0) / drifts.length;
  const meanAbs = drifts.map(d => Math.abs(d)).reduce((a, b) => a + b, 0) / drifts.length;

  // Bucket shifts as percentages
  const bucketShifts: Record<string, { old: number; new: number; shift: number }> = {};
  let maxShift = 0;
  for (const b of buckets) {
    const oldPct = (oldBucketCounts[b] / scored) * 100;
    const newPct = (newBucketCounts[b] / scored) * 100;
    const shift = newPct - oldPct;
    bucketShifts[b] = { old: Math.round(oldPct), new: Math.round(newPct), shift: Math.round(shift) };
    maxShift = Math.max(maxShift, Math.abs(shift));
  }

  // Print report
  console.log(`\n${'─'.repeat(55)}`);
  console.log(`  A/B CHECK RESULTS (n=${scored})`);
  console.log(`${'─'.repeat(55)}`);
  console.log(`  Mean signed drift:   ${meanSigned > 0 ? '+' : ''}${meanSigned.toFixed(1)} pts`);
  console.log(`  Mean absolute drift: ${meanAbs.toFixed(1)} pts`);
  console.log('');
  console.log('  Bucket        Old%   New%   Shift');
  for (const b of buckets) {
    const s = bucketShifts[b];
    const sign = s.shift > 0 ? '+' : '';
    const flag = Math.abs(s.shift) >= AB_BUCKET_SHIFT_THRESHOLD ? ' ⚠️' : '';
    console.log(`  ${b.padEnd(12)} ${String(s.old).padStart(4)}%  ${String(s.new).padStart(4)}%  ${sign}${s.shift}%${flag}`);
  }

  const passed = maxShift < AB_BUCKET_SHIFT_THRESHOLD && Math.abs(meanSigned) < 5;

  if (!passed) {
    console.log(`\n  ⛔ DISTRIBUTION SHIFT DETECTED`);
    console.log(`  A bucket shifted by ≥${AB_BUCKET_SHIFT_THRESHOLD}% or mean drift ≥5 pts.`);
    console.log(`  This suggests the prompt change has unintended side effects.`);
    console.log(`  Pass --force-full-run to override this check.`);
  } else {
    console.log(`\n  ✅ Distribution looks stable. Proceeding.`);
  }
  console.log('');

  return {
    passed,
    sampleSize: scored,
    bucketShifts,
    meanSignedDrift: meanSigned,
    meanAbsDrift: meanAbs,
    details: passed
      ? `Distribution stable: max bucket shift ${maxShift.toFixed(0)}%, mean drift ${meanSigned > 0 ? '+' : ''}${meanSigned.toFixed(1)}`
      : `Distribution shifted: max bucket shift ${maxShift.toFixed(0)}%, mean drift ${meanSigned > 0 ? '+' : ''}${meanSigned.toFixed(1)}`
  };
}

// ========================================
// CONSTANTS
// ========================================

const REVIEW_TEXTS_DIR = path.join(__dirname, '../../data/review-texts');
const SHOWS_JSON_PATH = path.join(__dirname, '../../data/shows.json');
const RUNS_LOG_PATH = path.join(__dirname, '../../data/llm-scoring-runs.json');
const GARBAGE_SKIPS_PATH = path.join(__dirname, '../../data/llm-scoring-garbage-skips.json');
const PROJECT_ROOT = path.join(__dirname, '../..');
// Batch manifests store repo-relative paths (buildBatchState); selection uses
// absolute ones. Compare only after resolving (BRO-5047: the in-flight hold
// compared the two forms directly and never matched).
const manifestAbsPath = (p: string): string => (path.isAbsolute(p) ? p : path.join(PROJECT_ROOT, p));
const SCORING_PROGRESS_PATH = path.join(PROJECT_ROOT, 'data', 'collection-state', 'scoring-progress.json');
// In-flight batch state lives in its OWN file, not inside scoring-progress.json.
// scoring-progress.json is rewritten wholesale by every run (including parallel
// rescore lanes, which get their own workflow concurrency group), and
// gitCheckpoint resolves push conflicts with `merge -X ours` — so a concurrent
// run's stale copy could erase the vendor batch IDs from origin and make the
// next scheduled run resubmit a batch we had already paid for. A file only the
// batch path ever writes has no such second writer. (task #516 ship-check)
const SCORING_BATCH_STATE_PATH = path.join(PROJECT_ROOT, 'data', 'collection-state', 'scoring-batch-state.json');

// Every saveReviewFile() call that changes bytes on disk increments this,
// regardless of whether the file ended up scored or merely rejected/flagged
// (identical rewrites are skipped and not counted, BRO-3108). `processed` alone misses
// all-rejected batches — the CI gate (scripts/lib/scoring-progress-gate.js)
// reads this to know real review-text writes happened even when zero files
// scored (P1 352637c5-416f-81ab).
let filesModifiedCount = 0;

// ========================================
// SCORING PRIORITY
// ========================================

interface ShowPriorityInfo {
  status: string;
  openingDate: string | null;
  category: string;
  venue: string | null;
  type: string | null;
  priorRuns: Array<{ openingDate?: string; closingDate?: string; venue?: string; note?: string }> | null;
}

/**
 * Load show metadata for scoring prioritization.
 * Returns a map of showId → { status, openingDate }.
 */
function loadShowPriority(): Map<string, ShowPriorityInfo> {
  const map = new Map<string, ShowPriorityInfo>();
  try {
    const shows = JSON.parse(fs.readFileSync(SHOWS_JSON_PATH, 'utf-8'));
    for (const show of (shows.shows || shows)) {
      map.set(show.id, {
        status: show.status || 'closed',
        openingDate: show.openingDate || null,
        category: show.category || 'broadway',
        venue: show.venue || null,
        type: show.type || null,
        priorRuns: declaredRunsForPrompt(show),
      });
    }
  } catch {
    // Fall through — no prioritization if shows.json missing
  }
  return map;
}

/**
 * Load show ID → title mapping for quality checks.
 * assessTextQuality needs the human-readable title to validate show mentions.
 */
function loadShowTitles(records: Map<string, Record<string, any>> = loadShowRecords()): Map<string, string> {
  const map = new Map<string, string>();
  for (const [id, show] of records) map.set(id, show.title);
  return map;
}

/**
 * Full shows.json records by id, for isScoreable(). The guards behind it
 * (review-guards.js isIncludableForRebuild) read category / status / type,
 * not just the title: a { title } stub made every tour production's own
 * review look like tour contamination, so the Baltimore Sun review of the
 * Maybe Happy Ending tour and 40 other tour reviews were never selected
 * (BRO-4563).
 */
function loadShowRecords(): Map<string, Record<string, any>> {
  const map = new Map<string, Record<string, any>>();
  try {
    const shows = JSON.parse(fs.readFileSync(SHOWS_JSON_PATH, 'utf-8'));
    for (const show of (shows.shows || shows)) {
      if (show.id && show.title) {
        map.set(show.id, show);
      }
    }
  } catch {
    // Fall through
  }
  return map;
}

/**
 * Sort reviews by scoring priority:
 *   1. Full-text reviews before excerpt-only
 *   1b. (needsRescore drain only) reviews whose current score contradicts the
 *       critic's own rating band, so a capped drain fixes those first (BRO-305)
 *   2. Open shows before previews before closed
 *   3. Newer opening dates first
 */
function prioritizeReviews(
  files: Array<{ path: string; data: ReviewTextFile }>,
  showPriority: Map<string, ShowPriorityInfo>,
  bandContradictionFirst = false
): Array<{ path: string; data: ReviewTextFile }> {
  const statusOrder: Record<string, number> = { open: 0, previews: 1, closed: 2 };
  // Computed once per file, not per comparison (band detection is not free).
  const contradicts = new Set<string>();
  if (bandContradictionFirst) {
    for (const f of files) if (rescoreFixesBandContradiction(f.data)) contradicts.add(f.path);
  }

  return [...files].sort((a, b) => {
    // 1. Full text first
    const aHasText = !!(a.data as any).fullText && (a.data as any).fullText.length >= 200;
    const bHasText = !!(b.data as any).fullText && (b.data as any).fullText.length >= 200;
    if (aHasText !== bHasText) return aHasText ? -1 : 1;

    // 1b. A live band contradiction before a routine rescore
    const aBand = contradicts.has(a.path);
    const bBand = contradicts.has(b.path);
    if (aBand !== bBand) return aBand ? -1 : 1;

    // 2. Show status: open > previews > closed
    const aShow = showPriority.get((a.data as any).showId || '');
    const bShow = showPriority.get((b.data as any).showId || '');
    const aStatus = statusOrder[aShow?.status || 'closed'] ?? 2;
    const bStatus = statusOrder[bShow?.status || 'closed'] ?? 2;
    if (aStatus !== bStatus) return aStatus - bStatus;

    // 3. Newer opening date first
    const aDate = aShow?.openingDate || '1900-01-01';
    const bDate = bShow?.openingDate || '1900-01-01';
    if (aDate !== bDate) return bDate.localeCompare(aDate);

    return 0;
  });
}

// ========================================
// LIVE PROGRESS REPORTING
// ========================================

/**
 * Write live progress to GITHUB_STEP_SUMMARY (visible in Actions UI during run)
 * and to a progress JSON file that gets committed at each checkpoint.
 */
function writeProgress(
  processedSoFar: number,
  totalFiles: number,
  errors: number,
  skipped: number,
  startTime: number,
  globalCounts?: { totalReviewFiles: number; totalScored: number; totalUnscored: number; totalSkipped: number }
): void {
  const elapsed = Math.round((Date.now() - startTime) / 1000);
  const elapsedMin = Math.round(elapsed / 60);
  const rate = processedSoFar > 0 ? (elapsed / processedSoFar).toFixed(1) : '?';
  const remaining = processedSoFar > 0 ? Math.round((totalFiles - processedSoFar) * elapsed / processedSoFar / 60) : '?';
  const pct = totalFiles > 0 ? Math.round(processedSoFar / totalFiles * 100) : 0;
  const timestamp = new Date().toISOString();

  // Write to GITHUB_STEP_SUMMARY (visible in Actions web UI during run)
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const summary = [
      `## Scoring Progress: ${processedSoFar}/${totalFiles} (${pct}%)`,
      `| Metric | Value |`,
      `|--------|-------|`,
      `| Processed | ${processedSoFar} |`,
      `| Skipped | ${skipped} |`,
      `| Errors | ${errors} |`,
      `| Elapsed | ${elapsedMin} min |`,
      `| Rate | ${rate}s per review |`,
      `| Est. remaining | ${remaining} min |`,
      `| Last updated | ${timestamp} |`,
      ``
    ].join('\n');
    try { fs.writeFileSync(summaryPath, summary); } catch {}
  }

  // Write progress JSON for monitoring
  const progressPath = SCORING_PROGRESS_PATH;
  // Surface in-flight batch status here (the authoritative copy lives in
  // scoring-batch-state.json) so a poll-only night is legible to monitors
  // instead of just reporting processed: 0 with no explanation.
  const batchStatus = readBatchState();
  const progress = {
    pipeline: 'llm-ensemble-scoring',
    processed: processedSoFar,
    total: totalFiles,
    pct,
    skipped,
    errors,
    filesModified: filesModifiedCount,
    elapsedSeconds: elapsed,
    rateSecondsPerReview: parseFloat(rate) || 0,
    estimatedRemainingMinutes: typeof remaining === 'number' ? remaining : null,
    lastUpdated: timestamp,
    runId: process.env.GITHUB_RUN_ID || null,
    // Global counts across ALL review files (not just this batch/shard)
    // These are the authoritative numbers — local data/review-texts/ is gitignored
    // from the public repo, so only these counts are reliable after git pull.
    ...(globalCounts ? {
      globalTotalFiles: globalCounts.totalReviewFiles,
      globalScored: globalCounts.totalScored,
      globalUnscored: globalCounts.totalUnscored,
      globalSkipped: globalCounts.totalSkipped,
    } : {}),
    ...(batchStatus ? {
      batchInFlight: true,
      batchSubmittedAt: batchStatus.submittedAt,
      batchItemCount: batchStatus.itemCount,
    } : {})
  };
  try { fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2) + '\n'); } catch {}
}

// ========================================
// BATCH STATE (--batch resume, task #516)
// ========================================

/**
 * In-flight batch state is committed by gitCheckpoint(), so a runner that is
 * cancelled or times out mid-poll leaves its vendor batch IDs + manifest on
 * origin for the next scheduled run to resume from instead of resubmitting.
 *
 * Vendors expire a batch 24h after submission. Anything older than the grace
 * window below can no longer be fetched, and merging it would write model
 * output derived from days-old review text over whatever has happened since —
 * including scores a synchronous run wrote in the meantime. Expired state is
 * discarded loudly rather than merged. (task #516 ship-check)
 */
const BATCH_STATE_MAX_AGE_HOURS = 48;
// A drain that cannot retrieve a paid vendor leg keeps the state and retries
// next run — right for a transient 429, fatal for a batch that went terminal
// with neither an output nor an error file, which can NEVER be fetched. The
// 48h age gate above is far too slow to be the only escape (vendors expire
// batches at 24h), so bound the retries too: after this many consecutive
// refused drains the batch is abandoned and its reviews score fresh.
const MAX_UNRETRIEVABLE_DRAINS = 3;

// How long ONE run will wait on an in-flight batch before giving up for this
// run. Two values, because the two kinds of caller want opposite things:
//
//   --batch runs (llm-ensemble-score.yml's nightly cron) — waiting IS the job.
//     The run exists to submit → poll → merge, and its step budget is sized for
//     it (that workflow passes --batch-poll-minutes=120 explicitly).
//
//   Synchronous / inline runs (opening-night-poller.yml, opening-night-express.yml,
//     llm-ensemble-score.yml's needsRescore drain) — latency is the whole point
//     (see parseArgs' comment above `--batch`). These callers never SUBMIT a
//     batch; they only pass through the unconditional drain below. They should
//     harvest a batch that is already done and never block on one that isn't.
//
// This was a single hardcoded 20 in both places, so every inline caller silently
// inherited the batch-mode wait. In opening-night-poller.yml that 20 min exceeds
// the step's own `timeout-minutes: 10`, so the drain's graceful "still in flight"
// return was unreachable: Actions killed the step, its $GITHUB_OUTPUT counters
// were never written, and the pipeline gate read the missing counters as
// "score: all 1 failed" — paging the owner on runs whose gather/collect/rebuild/
// deploy had all succeeded (2026-08-29..31). opening-night-express.yml:333 has no
// step timeout at all, so it silently stalled the full 20 min instead. Defaulting
// by MODE fixes every inline caller at once, and means the next one cannot
// inherit the bug by forgetting a flag.
const BATCH_MODE_POLL_MINUTES = 20;
const INLINE_POLL_MINUTES = 0; // one status check, no sleep — batch-runner.ts:377

function readProgressFile(): any {
  try {
    return JSON.parse(fs.readFileSync(SCORING_PROGRESS_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

function readBatchState(): BatchState | null {
  try {
    const batch = JSON.parse(fs.readFileSync(SCORING_BATCH_STATE_PATH, 'utf-8'));
    return batch && batch.submittedAt && Array.isArray(batch.manifest) ? (batch as BatchState) : null;
  } catch {
    return null;
  }
}

function batchStateAgeHours(batch: BatchState): number {
  const ms = Date.parse(batch.submittedAt);
  return Number.isFinite(ms) ? (Date.now() - ms) / 3_600_000 : Infinity;
}

function writeBatchState(batch: BatchState | null): void {
  try {
    if (batch) {
      fs.writeFileSync(SCORING_BATCH_STATE_PATH, JSON.stringify(batch, null, 2) + '\n');
    } else if (fs.existsSync(SCORING_BATCH_STATE_PATH)) {
      fs.unlinkSync(SCORING_BATCH_STATE_PATH);
    }
  } catch (e: any) {
    console.log(`   ⚠️ Failed to persist batch state: ${e.message}`);
  }
}

// ========================================
// GIT CHECKPOINT
// ========================================

/**
 * Commit and push scored review files as a checkpoint.
 * Only runs in CI (detects GITHUB_ACTIONS env var).
 * Returns true if checkpoint succeeded.
 */
function gitCheckpoint(processedSoFar: number, totalFiles: number): boolean {
  if (!process.env.GITHUB_ACTIONS) {
    return false; // Skip checkpoints in local runs
  }

  try {
    console.log(`\n📌 Checkpoint: committing ${processedSoFar}/${totalFiles} scored reviews...`);

    // The batch-state file must ride along or a cancelled runner's vendor batch
    // IDs never reach origin and the next scheduled run resubmits (double spend).
    execSync('git add data/collection-state/scoring-progress.json', { cwd: PROJECT_ROOT, stdio: 'pipe' });
    try {
      execSync('git add -A data/collection-state/scoring-batch-state.json', { cwd: PROJECT_ROOT, stdio: 'pipe' });
    } catch { /* file may not exist outside batch mode */ }

    // Check if there are staged changes
    try {
      execSync('git diff --staged --quiet', { cwd: PROJECT_ROOT, stdio: 'pipe' });
      console.log('   No changes to commit, skipping checkpoint.');
      return true;
    } catch {
      // Non-zero exit = there ARE staged changes, proceed
    }

    execSync(
      `git commit -m "checkpoint: scored ${processedSoFar}/${totalFiles} reviews"`,
      { cwd: PROJECT_ROOT, stdio: 'pipe' }
    );

    // Push through the shared helper (task #420). This replaced a hand-rolled
    // fetch → rebase → merge-fallback → 3-attempt loop that duplicated
    // push-with-retry.sh without any of its fixes: the explicit-destination
    // fetch refspec (#394), the single-timeout fetch (#464), HEAD preservation
    // (#543), and — the one that actually bit — the shallow depth bound (#466).
    // Both `git fetch origin main` calls here were unbounded, and this file
    // runs under opening-night-express.yml, which checks out at the default
    // fetch-depth: 1; from a shallow clone an unbounded fetch makes upload-pack
    // send the whole ~2.1 GB / 165k-commit repo instead of the small delta
    // (measured on a real runner, run 30218025467).
    const { ok, stderr } = pushWithRetry({ cwd: PROJECT_ROOT, branch: 'HEAD:main', retries: 3 });
    if (ok) {
      console.log('   ✓ Checkpoint pushed');
      return true;
    }
    console.log(`   ⚠️ Checkpoint push failed (will retry at next checkpoint): ${stderr.split('\n').slice(-3).join(' ')}`);
    return false;
  } catch (e: any) {
    console.log(`   ⚠️ Checkpoint error: ${e.message}`);
    return false;
  }
}

// ========================================
// CONTENT QUALITY TYPES
// ========================================

interface ContentQualityResult {
  quality: 'valid' | 'garbage' | 'suspicious';
  confidence: 'high' | 'medium' | 'low';
  issues: string[];
}

interface GarbageSkipEntry {
  showId: string;
  outletId: string;
  filePath: string;
  quality: string;
  confidence: string;
  issues: string[];
  skippedAt: string;
}

// ========================================
// CLI PARSING
// ========================================

function parseArgs(): ScoringPipelineOptions & {
  calibrateOnly: boolean;
  validateOnly: boolean;
  ensemble: boolean;
  groundTruth: boolean;
  needsRescore: boolean;
  staleScores: boolean;
  outdated: boolean;
  forceFullRun: boolean;
  ensembleSource?: string;
  ensembleCalibrateOnly: boolean;
  upgradeEnsemble: boolean;
  retryEmergency: boolean;
  openaiModel: OpenAIScoringModel;
  checkpointInterval: number;
  shard?: number;
  totalShards?: number;
  scoreRange?: [number, number];
  maxPromptVersion?: string;
  skipAlreadyAnchored: boolean;
  batch: boolean;
  // undefined = "no explicit --batch-poll-minutes"; resolved mode-aware at use.
  batchPollMinutes?: number;
  /** BRO-5047: score only reviews for shows near opening night (plain catch-up dispatches). */
  onlyUrgent?: boolean;
} {
  const args = process.argv.slice(2);

  const showArg = args.find(a => a.startsWith('--show='));
  const showId = showArg ? showArg.split('=')[1] : undefined;

  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1]) : undefined;

  const rateLimitArg = args.find(a => a.startsWith('--rate-limit='));
  const rateLimitMs = rateLimitArg ? parseInt(rateLimitArg.split('=')[1]) : 100;

  const checkpointArg = args.find(a => a.startsWith('--checkpoint='));
  const checkpointInterval = checkpointArg ? parseInt(checkpointArg.split('=')[1]) : (process.env.GITHUB_ACTIONS ? 50 : 0);

  const shardArg = args.find(a => a.startsWith('--shard='));
  const shard = shardArg ? parseInt(shardArg.split('=')[1]) : undefined;

  const totalShardsArg = args.find(a => a.startsWith('--total-shards='));
  const totalShards = totalShardsArg ? parseInt(totalShardsArg.split('=')[1]) : undefined;

  const modelArg = args.find(a => a.startsWith('--model='));
  const modelChoice = modelArg ? modelArg.split('=')[1] : 'sonnet';
  const model = modelChoice === 'haiku'
    ? 'claude-haiku-4-5-20251001' as const
    : (require('../lib/models').SCORING_SONNET as 'claude-sonnet-4-6' | 'claude-sonnet-5-5');

  const outdated = args.includes('--outdated');

  // Ensemble OpenAI leg model. Default is the scoring pin SCORING_OPENAI
  // (models.js), which moves only after a passing A/B (CLAUDE.md §13);
  // --openai-model= overrides it for experiments. Validated against the models
  // the shared request builder knows (llm-batch.js OPENAI_REQUEST_PROFILES), so
  // a typo fails here instead of on the first API call.
  const { SCORING_OPENAI } = require('../lib/models');
  const { openaiScoringModels } = require('../lib/llm-batch.js');
  const openaiModelArg = args.find(a => a.startsWith('--openai-model='));
  const openaiModelRaw = openaiModelArg ? openaiModelArg.split('=')[1] : SCORING_OPENAI;
  if (!openaiScoringModels().includes(openaiModelRaw)) {
    console.error(`--openai-model=${openaiModelRaw} is not a known OpenAI scoring model (known: ${openaiScoringModels().join(', ')})`);
    process.exit(2);
  }
  const openaiModel = openaiModelRaw as OpenAIScoringModel;

  const ensembleSourceArg = args.find(a => a.startsWith('--ensemble-source='));
  const ensembleSource = ensembleSourceArg ? ensembleSourceArg.split('=')[1] : undefined;

  const scoreRangeArg = args.find(a => a.startsWith('--score-range='));
  const scoreRange = scoreRangeArg ? scoreRangeArg.split('=')[1].split('-').map(Number) as [number, number] : undefined;

  const maxPromptVersionArg = args.find(a => a.startsWith('--max-prompt-version='));
  const maxPromptVersion = maxPromptVersionArg ? maxPromptVersionArg.split('=')[1] : undefined;

  const upgradeEnsemble = args.includes('--upgrade-ensemble');
  const retryEmergency = args.includes('--retry-emergency');

  const rescoreReasonArg = args.find(a => a.startsWith('--rescore-reason='));
  const rescoreReason = rescoreReasonArg ? rescoreReasonArg.split('=').slice(1).join('=') : undefined;

  // Phase B-WE W1-T5: --max-cost=N circuit breaker. Matches
  // classify-non-reviews.js:84 convention. Default 0 = no cap.
  const maxCostArg = args.find(a => a.startsWith('--max-cost='));
  const maxCost = maxCostArg ? parseFloat(maxCostArg.split('=')[1]) : 0;

  // Phase B-WE ship-check fix: --skip-already-anchored flag. When set,
  // skip files where scoreSource is already 'anchored-v6' or 'llm-v6'.
  // Required for safe re-runs of W3 after a partial completion (e.g.,
  // --max-cost hit, network failure). Otherwise --rescore re-processes
  // every file and doubles cost. Default false to preserve existing
  // --rescore semantics for other workflows.
  const skipAlreadyAnchored = args.includes('--skip-already-anchored');

  // Task #516: --batch routes every model call through the vendor Batch APIs
  // (Anthropic Message Batches / OpenAI Batches / Gemini batch mode) at a 50%
  // discount, at the cost of submit-now/poll-later latency. Scheduled nightly
  // runs use it; opening-night workflow_dispatch/chain runs stay synchronous
  // because latency is the whole point there.
  const batch = args.includes('--batch');
  const batchPollArg = args.find(a => a.startsWith('--batch-poll-minutes='));
  // Left UNDEFINED when the flag is absent so the mode-aware default applies at
  // the single resolution site below (BATCH_MODE_POLL_MINUTES vs
  // INLINE_POLL_MINUTES). Duplicating a literal 20 here as well is what let the
  // two defaults drift apart and made an explicit `--batch-poll-minutes=0`
  // impossible to express (`0 || 20` === 20).
  const batchPollMinutes = batchPollArg ? parseInt(batchPollArg.split('=')[1], 10) : undefined;

  return {
    showId,
    onlyUrgent: args.includes('--only-urgent'),
    unscoredOnly: !args.includes('--rescore') && !args.includes('--needs-rescore') && !outdated && !ensembleSource && !args.includes('--stale-scores') && !upgradeEnsemble && !retryEmergency,
    minTextLength: 50,
    model,
    dryRun: args.includes('--dry-run'),
    verbose: args.includes('--verbose'),
    limit,
    rateLimitMs,
    runCalibration: args.includes('--calibrate'),
    runValidation: args.includes('--validate'),
    calibrateOnly: args.includes('--calibrate-only'),
    validateOnly: args.includes('--validate-only'),
    ensemble: args.includes('--ensemble'),
    groundTruth: args.includes('--ground-truth'),
    needsRescore: args.includes('--needs-rescore'),
    staleScores: args.includes('--stale-scores'),
    outdated,
    forceFullRun: args.includes('--force-full-run'),
    ensembleSource,
    ensembleCalibrateOnly: args.includes('--ensemble-calibrate'),
    upgradeEnsemble,
    retryEmergency,
    openaiModel,
    checkpointInterval,
    shard,
    totalShards,
    scoreRange,
    maxPromptVersion,
    rescoreReason,
    maxCost,
    skipAlreadyAnchored,
    batch,
    batchPollMinutes
  };
}

// ========================================
// FILE OPERATIONS
// ========================================

/**
 * Get all review text files
 */
/** Review files whose show (its directory under review-texts) the opening-night lane does not hold right now. */
export function dropLeasedFiles<T extends { path: string }>(files: T[], opts: Record<string, unknown> = {}): T[] {
  const showOf = (f: T) => path.basename(path.dirname(f.path));
  const ok = new Set<string>(writableShowIds([...new Set(files.map(showOf))], { label: 'scoring', ...opts }));
  return files.filter((f) => ok.has(showOf(f)));
}

function getAllReviewFiles(showId?: string, showIds?: string[]): Array<{ path: string; data: ReviewTextFile }> {
  const files: Array<{ path: string; data: ReviewTextFile }> = [];

  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    return files;
  }

  const shows = showIds
    ? showIds
    : showId
    ? [showId]
    : fs.readdirSync(REVIEW_TEXTS_DIR).filter(f => {
        const fullPath = path.join(REVIEW_TEXTS_DIR, f);
        // Skip symlinks to avoid processing the same directory twice
        if (fs.lstatSync(fullPath).isSymbolicLink()) return false;
        return fs.statSync(fullPath).isDirectory();
      });

  for (const show of shows) {
    const showDir = path.join(REVIEW_TEXTS_DIR, show);
    if (!fs.existsSync(showDir)) continue;

    const reviewFiles = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));

    for (const file of reviewFiles) {
      try {
        const filePath = path.join(showDir, file);
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ReviewTextFile;
        files.push({ path: filePath, data });
      } catch {
        // Skip malformed files
      }
    }
  }

  return files;
}

/**
 * Save scored review file — clears stale failure flags before writing (Pattern Card #1).
 *
 * `skipRejectionReasonClear` exists for the rejection-stamping write itself: that
 * call sets `rejectionReason` on the SAME in-memory object a moment before
 * calling this function, so clearFailureFlags's stale-garbage_text-clear rule
 * (rejectionReason cleared once fullText is >=500 chars) would immediately
 * null out the reason it was just asked to persist — garbage nav/paywall text
 * is frequently long even though it's unscoreable. That produced 178+
 * `rejectedBy` stamps with `rejectionReason: null` (BRO-79). Scoped to just
 * that one sub-rule (not a blanket skip of clearFailureFlags) so this write
 * still clears any OTHER stale flag on the object (incompleteReason,
 * serpRetryCount, scoreStatus, etc.) exactly as every other saveReviewFile
 * call does — ship-check adversarial review flagged an earlier version that
 * skipped clearFailureFlags entirely as broader than necessary.
 */
/** Score a multi-show section without losing the stored body (BRO-5294). */
function applyMultiShowTrim(reviewFile: any, trimResult: { text: string; method: string; originalLength: number; trimmedLength: number }): void {
  if (typeof reviewFile.__preTrimFullText !== 'string') reviewFile.__preTrimFullText = reviewFile.fullText;
  reviewFile.fullText = trimResult.text;
  reviewFile.multiShowTrim = { method: trimResult.method, originalLength: trimResult.originalLength, scoredLength: trimResult.trimmedLength, at: new Date().toISOString() };
}

function clearMultiShowTrim(reviewFile: any): void {
  if (reviewFile && reviewFile.multiShowTrim) reviewFile.multiShowTrim = null;
}

function restorePreTrimFullText(data: any): void {
  if (data && typeof data.__preTrimFullText === 'string') {
    data.fullText = data.__preTrimFullText;
  }
  if (data) delete data.__preTrimFullText;
}

function saveReviewFile(filePath: string, data: any, opts: { skipRejectionReasonClear?: boolean } = {}): void {
  // BRO-5294: a multi-show trim narrows only what the models read. The stored
  // body keeps the full text (a bad trim once threw away master-class-2011's
  // verdict), and multiShowTrim records what was scored.
  restorePreTrimFullText(data);
  clearFailureFlags(data, { skipRejectionReasonClear: !!opts.skipRejectionReasonClear });
  // BRO-3108: byte-identical re-serialisations are not modifications — they
  // used to bump filesModified and make no-op runs dispatch a rebuild.
  if (writeFileIfChanged(filePath, JSON.stringify(data, null, 2) + '\n')) filesModifiedCount++;
}

/**
 * Stamp a file for the head-of-line blocking fix (Notion 3ad637c5-416f-8169)
 * — shared by every failure path that can produce a deterministic text-gate
 * rejection: the live scoring loop, --batch submission prep, and --batch
 * resume prep.
 *
 * Deliberately gates on the error STRING PREFIX, not the inputValidationFailed
 * boolean. Both real gate sites (scorer.ts, ensemble-scorer.ts) stamp their
 * error as `input_validation_failed:${reason}` — a pure function of the text.
 * ensemble-scorer.ts also sets inputValidationFailed:true on its POST-LLM
 * hallucinated_score refusal (`error: 'hallucinated_score: ...'`), which is
 * NOT deterministic — it depends on stochastic model reasoning about text
 * that already passed the length/nav-chrome gates, so a retry can legitimately
 * succeed. Gating on the boolean would permanently exclude those files from
 * --needs-rescore (the text they'd be fingerprinted against never changes).
 * The prefix check catches the deterministic gates (input_validation_failed:* and the no-usable-text exit).
 */
function maybeStampBlockedRescore(filePath: string, error: string | undefined, dryRun: boolean): void {
  if (dryRun) return;
  // BRO-9129: also counts the stochastic hallucinated_score refusal; repeat refusals
  // on unchanged text across separate nights park the file (rescore-lifecycle.js).
  if (!isDeterministicTextGateFailure(error) && !isHallucinationRefusal(error)) return;
  const fileData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  if (applyScoringFailureMemory(fileData, error)) saveReviewFile(filePath, fileData);
}

/**
 * Persist a Haiku-fallback failure on a manually-cleared file. Without this,
 * a file whose fallback score fails leaves ZERO state on disk — the next run
 * (and every run after) re-attempts the full ensemble + fallback from
 * scratch on the same file forever, burning API credits with no progress
 * (P1 352637c5-416f-81ab). isInFallbackCooldown() reads these fields to skip
 * re-processing until the backoff window elapses.
 */
const MANUAL_CLEAR_FALLBACK_MAX_ATTEMPTS = 5;

function recordManualClearFallbackFailure(filePath: string, fileData: any, reason: string): void {
  fileData.manualClearFallbackFailedAt = new Date().toISOString();
  fileData.manualClearFallbackFailureReason = String(reason).substring(0, 300);
  fileData.manualClearFallbackAttempts = (fileData.manualClearFallbackAttempts || 0) + 1;
  // Codex adversarial review (P1 352637c5-416f-81ab ship-check): the linear
  // backoff never terminates — a permanently-failing file would retry every
  // 7 days forever. Cap at MAX_ATTEMPTS and mark abandoned so it stops
  // auto-retrying and surfaces for manual review instead, mirroring the
  // serpDiscoveryAbandoned terminal state in review-guards.js.
  if (fileData.manualClearFallbackAttempts >= MANUAL_CLEAR_FALLBACK_MAX_ATTEMPTS) {
    fileData.manualClearFallbackAbandoned = true;
  }
  saveReviewFile(filePath, fileData);
}

/** No model has scored this review before (BRO-7576). Not `assignedScore`: a new review can carry its printed rating there. */
const { neverScored } = require('../lib/llm-scoring-cost-recording') as { neverScored: (review: unknown) => boolean };

/**
 * Save run summary. Returns the updated run log (including this summary) so
 * callers can check cumulative cost without re-reading the file — see
 * scripts/lib/llm-scoring-cost-recording.js (BRO-3381).
 */
function saveRunSummary(summary: PipelineRunSummary): PipelineRunSummary[] {
  const { appendRunSummary } = require('../lib/llm-scoring-cost-recording');
  return appendRunSummary(summary, { runsLogPath: RUNS_LOG_PATH });
}

// ========================================
// MAIN PIPELINE
// ========================================

async function main(): Promise<void> {
  const options = parseArgs();

  // Handle calibrate-only and validate-only modes
  if (options.calibrateOnly) {
    runCalibration(true);
    return;
  }

  if (options.validateOnly) {
    runValidation(true);
    return;
  }

  // Handle ensemble-calibrate mode
  if (options.ensembleCalibrateOnly) {
    console.log('=== Ensemble Calibration Analysis ===\n');
    const result = runEnsembleCalibration(true);
    if (result) {
      // Save results
      const outputPath = path.join(__dirname, '../../data/ensemble-calibration.json');
      fs.writeFileSync(outputPath, JSON.stringify(result, null, 2) + '\n');
      console.log(`\nResults saved to: ${outputPath}`);
    }
    return;
  }

  // Handle ground-truth calibration mode
  if (options.groundTruth) {
    const projectRoot = path.join(__dirname, '../..');
    const reviewsJsonPath = path.join(projectRoot, 'data/reviews.json');
    const reviewTextsDir = path.join(projectRoot, 'data/review-texts');

    console.log('Finding ground truth reviews (with numeric ratings)...');
    const groundTruth = findGroundTruthReviews(reviewsJsonPath, reviewTextsDir);
    console.log(`Found ${groundTruth.length} reviews with numeric ratings\n`);

    const result = calculateGroundTruthCalibration(groundTruth, options.ensemble);
    printGroundTruthReport(result);

    // Save results
    const outputPath = path.join(projectRoot, 'data/ground-truth-calibration.json');
    fs.writeFileSync(outputPath, JSON.stringify(result, null, 2));
    console.log(`\nResults saved to ${outputPath}`);
    return;
  }

  // Check for API keys
  const claudeApiKey = process.env.ANTHROPIC_API_KEY;
  const openaiApiKey = process.env.OPENAI_API_KEY;
  const geminiApiKey = process.env.GEMINI_API_KEY;
  const openrouterApiKey = process.env.OPENROUTER_API_KEY;

  if (!claudeApiKey) {
    console.error('Error: ANTHROPIC_API_KEY environment variable not set');
    console.error('Usage: ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts [options]');
    process.exit(1);
  }
  // Post-guard non-optional alias. The `process.exit` narrowing above does not
  // reach into the nested handleScoringResult() closure (task #516 moved the
  // Haiku-fallback ReviewScorer construction there), so strictNullChecks —
  // which scripts/llm-scoring/tsconfig.json turns ON for the CI gate, unlike
  // the parent scripts/tsconfig.json — sees `string | undefined` at that call.
  const claudeApiKeyChecked: string = claudeApiKey;

  if (options.ensemble && !openaiApiKey) {
    console.error('Error: OPENAI_API_KEY environment variable required for ensemble mode');
    console.error('Usage: ANTHROPIC_API_KEY=... OPENAI_API_KEY=... npx ts-node scripts/llm-scoring/index.ts --ensemble');
    process.exit(1);
  }

  // Initialize scorer (single or ensemble)
  let scorer: ReviewScorer | EnsembleReviewScorer;

  if (options.ensemble) {
    scorer = new EnsembleReviewScorer(claudeApiKey, openaiApiKey!, geminiApiKey, openrouterApiKey, {
      claudeModel: options.model,
      openaiModel: options.openaiModel,
      geminiModel: require('../lib/models').SCORING_GEMINI,
      kimiModel: 'moonshotai/kimi-k2.5',
      verbose: options.verbose
    });
    const modelCount = (scorer as EnsembleReviewScorer).getModelCount();
    if (modelCount === 4) {
      console.log(`Using 4-MODEL ensemble mode (Claude Sonnet + ${options.openaiModel} + Gemini 2.5 Flash + Kimi K2.5)\n`);
    } else if (modelCount === 3) {
      console.log(`Using 3-MODEL ensemble mode (Claude Sonnet + ${options.openaiModel} + Gemini 2.5 Flash)\n`);
      if (!openrouterApiKey) {
        console.log('  (Set OPENROUTER_API_KEY to enable 4-model mode with Kimi K2.5)\n');
      }
    } else {
      console.log(`Using 2-MODEL ensemble mode (Claude Sonnet + ${options.openaiModel})\n`);
      if (!geminiApiKey) {
        console.log('  (Set GEMINI_API_KEY to enable 3-model mode)\n');
      }
    }
  } else {
    scorer = new ReviewScorer(claudeApiKey, {
      model: options.model,
      verbose: options.verbose
    });
  }

  // Sprint 3 (Phase B): announce anchored-bands mode if flag is set. Detection
  // happens per-review inside EnsembleReviewScorer.scoreReviewFile; this log
  // surfaces the mode at startup so CI logs / operators can confirm.
  if (process.env.ANCHORED_BANDS_PILOT === '1') {
    console.log('🎯 Anchored bands ENABLED (V6 prompt + band clamp; high-rel star/grade reviews score within [floor, ceiling]).\n');
  }

  // Get review files
  // Support comma-separated show IDs: --show=foo,bar,baz
  const showIds = options.showId?.includes(',') ? options.showId.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  // BRO-6648 S1-T3: shows the opening-night lane holds are the lane's to score; drop them from this run.
  const everyFile = getAllReviewFiles(showIds ? undefined : options.showId, showIds);
  const allFiles = dropLeasedFiles(everyFile);

  if (allFiles.length === 0) {
    if (everyFile.length) { console.log('Every requested show is held by the opening-night lane; nothing to score this run.'); return; }
    console.log('No review files found.');
    if (options.showId) {
      console.log(`Check if show directory exists: ${path.join(REVIEW_TEXTS_DIR, options.showId)}`);
    }
    return;
  }

  // Pre-load show titles so isScoreable() can activate the wrongShow stale-flag
  // override (predicate needs show.title; falls back safely when undefined).
  // Reused later for assessTextQuality (line ~870). Notion 34e637c5-416f-8121.
  const showRecords = loadShowRecords();
  const showTitles = loadShowTitles(showRecords);
  const showFor = (d: any): Record<string, any> | undefined =>
    (d.showId ? showRecords.get(d.showId) : undefined);

  // Context object the shared queue predicates need (scripts/lib/scoring-queue-counts.js).
  const queueCtx = (f: { path: string; data: any }) => ({
    show: showFor(f.data),
    showTitle: f.data.showId ? showTitles.get(f.data.showId) : undefined,
    filePath: f.path,
  });

  // Filter based on mode
  let filesToProcess: typeof allFiles;
  if (options.needsRescore) {
    // Filter to reviews flagged for rescoring (had excerpt-based score, now have fullText)
    let blockedSkipped = 0;
    filesToProcess = allFiles.filter(f => {
      if ((f.data as any).needsRescore !== true) return false;
      // Head-of-line blocking fix (Notion 3ad637c5-416f-8169): a file that
      // already failed a deterministic text-gate check (body_too_short etc.)
      // with the SAME fullText will fail identically again. Skip it so the
      // capped drain reaches the scoreable tail instead of re-spending 3-model
      // API cost on the same unscoreable head every run. A later fullText
      // change (recovered/re-scraped text) clears this automatically — see
      // isBlockedFromRescore in scripts/lib/rescore-lifecycle.js.
      if (isBlockedFromRescore(f.data as any)) {
        blockedSkipped++;
        return false;
      }
      // Shared with the cascade gate's counter (task #652) so "is this queued
      // work the scorer can actually take?" has exactly one answer.
      if (!isActionableRescore(f.data as any, queueCtx(f))) return false;
      // Optional: filter by specific rescoreReason (enables parallel runs for different reasons)
      if (options.rescoreReason) {
        const reason = (f.data as any).rescoreReason || '';
        return reason.startsWith(options.rescoreReason);
      }
      return true;
    });
    if (blockedSkipped > 0) {
      console.log(`Skipping ${blockedSkipped} reviews blocked by a prior terminal text-gate failure (fullText unchanged since)\n`);
    }
    console.log(`Filtering to reviews flagged for rescoring${options.rescoreReason ? ` (reason: "${options.rescoreReason}")` : ''}: ${filesToProcess.length} reviews\n`);
  } else if (options.outdated) {
    // Filter to reviews scored with an older prompt version
    filesToProcess = allFiles.filter(f => {
      const meta = (f.data as any).llmMetadata;
      if (!meta || !meta.promptVersion) return false;
      return compareSemver(meta.promptVersion, PROMPT_VERSION) < 0;
    });
    console.log(`Filtering to outdated reviews (promptVersion < ${PROMPT_VERSION}): ${filesToProcess.length} reviews\n`);
  } else if (options.ensembleSource) {
    // Filter to reviews with a specific ensemble source (e.g. two-model-fallback)
    filesToProcess = allFiles.filter(f => {
      const source = (f.data as any).ensembleData?.ensembleSource;
      return source === options.ensembleSource;
    });
    console.log(`Filtering to reviews with ensembleSource="${options.ensembleSource}": ${filesToProcess.length} reviews\n`);
  } else if (options.staleScores) {
    // Filter to reviews with fullText + old score that was likely based on
    // excerpt. Predicate shared with the cascade gate's counter (task #652).
    filesToProcess = allFiles.filter(f => isActionableStale(f.data as any, queueCtx(f)));
    console.log(`Filtering to stale-scored reviews (fullText + old excerpt-based score): ${filesToProcess.length} reviews\n`);
  } else if (options.upgradeEnsemble) {
    // Filter to reviews with old single-model llmScore but no ensemble scoring
    // Exclude quality-flagged reviews (same pre-filter as scoring pipeline)
    filesToProcess = allFiles.filter(f => {
      const d = f.data as any;
      if (!d.llmScore || d.ensembleData) return false;
      if (!isScoreable(d, showFor(d), f.path)) return false;
      return true;
    });
    console.log(`Filtering to single-model reviews needing ensemble upgrade: ${filesToProcess.length} reviews\n`);
  } else if (options.retryEmergency) {
    // Filter to reviews stuck with singleModelEmergency that haven't been auto-retried yet.
    // One retry per stuck review; if Gemini was down at the original scoring time and is
    // back up now, the retry produces a 2-of-N+ ensemble and the flag clears naturally.
    // If still single-model after retry, retryCount=1 sticks and the predicate excludes it
    // from future auto-retries (human review takes over).
    // Predicate shared with the cascade gate's counter (task #652).
    filesToProcess = allFiles.filter(f => isActionableEmergencyRetry(f.data as any, queueCtx(f)));
    console.log(`Filtering to stuck-emergency reviews for one-shot retry: ${filesToProcess.length} reviews\n`);
  } else if (options.unscoredOnly) {
    // Filter to unscored reviews.
    //
    // The blocked-skip mirrors the --needs-rescore branch above (task #652).
    // The 2026-07-11 anti-starvation drain only rescued Phase 2, so the daily
    // unscored pass kept re-picking the same deterministically-unscoreable
    // heads every run: run 30516591548 reported "Valid files: 45 -> Processed:
    // 0, Errors: 45", every one of them input_validation_failed:body_too_short
    // on text that had not changed since the previous run's identical failure.
    let unscoredBlockedSkipped = 0;
    let stickyRejectionSkipped = 0;
    filesToProcess = allFiles.filter(f => {
      if ((f.data as any).llmScore && !require('../lib/review-guards').isUrlCorrectedAwaitingFreshScore(f.data)) return false; // BRO-7331
      if (isBlockedFromRescore(f.data as any)) {
        unscoredBlockedSkipped++;
        return false;
      }
      // BRO-5047: already rejected as not_a_review on this exact text. The
      // shared predicate below excludes it too; counted here only to log it.
      if (isBlockedByStickyRejection(f.data as any, { promptVersion: PROMPT_VERSION })) {
        stickyRejectionSkipped++;
        return false;
      }
      // Shared with the cascade gate's counter (task #652). Keeping the count
      // and the selection on one predicate is the whole point of the fix — a
      // looser counter is what starved phases 2-4 for months.
      return isActionableUnscored(f.data as any, queueCtx(f));
    });
    if (stickyRejectionSkipped > 0) {
      console.log(`Skipping ${stickyRejectionSkipped} unscored reviews already rejected as not_a_review on unchanged text\n`);
    }
    if (unscoredBlockedSkipped > 0) {
      console.log(`Skipping ${unscoredBlockedSkipped} unscored reviews blocked by a prior terminal text-gate failure (fullText unchanged since)\n`);
    }
  } else {
    filesToProcess = allFiles;
  }

  // Additional filter: score range (can combine with --outdated or --rescore)
  if (options.scoreRange) {
    const [minScore, maxScore] = options.scoreRange;
    const before = filesToProcess.length;
    filesToProcess = filesToProcess.filter(f => {
      const score = (f.data as any).llmScore?.score;
      return score != null && score >= minScore && score <= maxScore;
    });
    console.log(`Filtering to score range ${minScore}-${maxScore}: ${filesToProcess.length} reviews (from ${before})\n`);
  }

  // Additional filter: max prompt version (only process reviews scored with version <= this)
  if (options.maxPromptVersion) {
    const before = filesToProcess.length;
    filesToProcess = filesToProcess.filter(f => {
      const meta = (f.data as any).llmMetadata;
      if (!meta || !meta.promptVersion) return false; // exclude unversioned
      return compareSemver(meta.promptVersion, options.maxPromptVersion!) <= 0;
    });
    console.log(`Filtering to promptVersion <= ${options.maxPromptVersion}: ${filesToProcess.length} reviews (from ${before})\n`);
  }

  // Track garbage skips for logging
  const garbageSkips: GarbageSkipEntry[] = [];

  // showTitles is loaded above (line ~776) for the isScoreable wrongShow gate;
  // assessTextQuality reuses it for show-mention validation.

  // Helper to get scorable text (fullText or excerpts).
  //
  // The selection itself lives in scripts/lib/scorable-text.js so the cascade
  // gate's counter can ask the SAME question (task #652 — the workflow's
  // inline "has text" check was `fullText.length > 100`, which counted 16
  // reviews the scorer skips outright, permanently pinning UNSCORED above 0).
  // This wrapper keeps the telemetry that is specific to a scoring run.
  const getScorableText = (data: ReviewTextFile, filePath: string): string | null => {
    const selection = selectScorableText(data, {
      showTitle: showTitles.get(data.showId) || undefined,
      minTextLength: options.minTextLength,
      onFullTextRejected: (qualityCheck: ContentQualityResult) => {
        if (options.verbose) {
          const label = qualityCheck.quality === 'garbage' ? 'garbage' : 'suspicious';
          console.log(`  Skipping ${label} fullText: ${qualityCheck.issues.join(', ')}`);
        }
        garbageSkips.push({
          showId: data.showId || 'unknown',
          outletId: data.outletId || 'unknown',
          filePath,
          quality: qualityCheck.quality,
          confidence: qualityCheck.confidence,
          issues: qualityCheck.issues,
          skippedAt: new Date().toISOString()
        });
        // Multi-show reviews with garbage fullText legitimately fall through to
        // excerpts — no trimming needed, the excerpt IS the per-show slice.
        if (data.isMultiShowReview && options.verbose) {
          console.log(`  Multi-show review falling back to excerpts (fullText was garbage/missing)`);
        }
      },
    });
    return selection ? selection.text : null;
  };

  // Pre-filter: skip reviews already flagged as unscorable
  // Pre-filter: skip reviews flagged as unscorable (uses shared isScoreable utility)
  // Per-file rejection logging added after Titanique postmortem ("0 valid files" with no explanation)
  let dataQualitySkipped = 0;
  let starRatingSkipped = 0;
  let fallbackCooldownSkipped = 0;
  let showNotMentionedWithExcerpts = 0;
  const scorableFiles = filesToProcess.filter(f => {
    const d = f.data as any;
    // Skip files whose manually-cleared Haiku fallback failed recently — without
    // this, the same file re-runs the full ensemble + fallback on every scoring
    // pass forever with no progress (P1 352637c5-416f-81ab).
    if (isInFallbackCooldown(d)) {
      fallbackCooldownSkipped++;
      return false;
    }
    // Skip reviews where the page itself published an explicit star rating that
    // a human extracted into assignedScore. The star rating is authoritative —
    // running an ensemble can only INTRODUCE singleModelEmergency by overriding
    // the score with an LLM read of partial/paywalled text. (Innocence 2026-04-27:
    // Bachtrack 4★ + NYSR 5★ silently excluded after ensemble override.)
    if (
      d.assignedScore != null &&
      d.scoreSource === 'manual_extracted_star_rating' &&
      !options.needsRescore &&
      !options.outdated
    ) {
      starRatingSkipped++;
      return false;
    }
    // BRO-9286: a named copy hidden as duplicateOf an Unknown-byline copy of the same URL is scored as if canonical,
    // so the direction heal (heal-duplicate-of-direction.js) can flip the pair without dropping its only score.
    const bylineUpgrade = !!d.duplicateOf && require('../lib/duplicate-direction-heal').isBylineUpgradeCandidateFile(f.path, d);
    if (!isScoreable(bylineUpgrade ? { ...d, duplicateOf: null } : d, showFor(d), f.path)) {
      dataQualitySkipped++;
      // Log the specific reason for rejection
      const reasons: string[] = [];
      if (d.duplicateOf) reasons.push(`duplicateOf=${d.duplicateOf}`);
      if (d.wrongShow) reasons.push('wrongShow');
      if (d.wrongProduction) reasons.push('wrongProduction');
      if (d.wrongAttribution) reasons.push('wrongAttribution');
      if (d.contentTier === 'invalid') reasons.push('contentTier=invalid');
      if (d.incompleteReason === 'scraper_garbage') reasons.push('scraper_garbage');
      // Mirror is-scoreable.ts: stale-flag exemption for individual-review URLs
      // means the file is scoreable even with isRoundupArticle=true on disk.
      if (d.isRoundupArticle && !require('../lib/review-guards').isLikelyStaleRoundupFlag(d)) reasons.push('isRoundupArticle');
      if (d.rejectionReason) reasons.push(`rejectionReason=${d.rejectionReason}`);
      if (d.showNotMentioned) reasons.push('showNotMentioned-no-excerpts');
      if (d.fullTextWrongAuthor) reasons.push('fullTextWrongAuthor-no-excerpts');
      console.log(`  [SKIP] ${f.path}: ${reasons.join(', ') || 'unknown'}`);
      return false;
    }
    // Count showNotMentioned reviews that passed (have valid excerpts)
    if (d.showNotMentioned) {
      showNotMentionedWithExcerpts++;
    }
    return true;
  });
  if (dataQualitySkipped > 0) {
    console.log(`Skipped ${dataQualitySkipped} reviews (duplicateOf/wrongShow/wrongProduction/wrongAttribution/multiShow/roundup/showNotMentioned-no-excerpts/invalid)\n`);
  }
  if (starRatingSkipped > 0) {
    console.log(`Skipped ${starRatingSkipped} reviews with manual_extracted_star_rating (page-published star rating is authoritative)\n`);
  }
  if (fallbackCooldownSkipped > 0) {
    console.log(`Skipped ${fallbackCooldownSkipped} reviews still in manual-clear-fallback cooldown (retry after backoff window)\n`);
  }
  if (showNotMentionedWithExcerpts > 0) {
    console.log(`Including ${showNotMentionedWithExcerpts} showNotMentioned reviews with valid aggregator excerpts\n`);
  }

  // Apply text length filter - now includes reviews with excerpts
  let textTooShortSkipped = 0;
  const validFilesUnsorted = scorableFiles.filter(f => {
    if (getScorableText(f.data, f.path) !== null) return true;
    textTooShortSkipped++;
    const textLen = ((f.data as any).fullText || '').length;
    console.log(`  [SKIP] ${f.path}: text too short (fullText=${textLen} chars, no valid excerpts)`);
    return false;
  });
  if (textTooShortSkipped > 0) {
    console.log(`Skipped ${textTooShortSkipped} reviews with insufficient text\n`);
  }

  // Prioritize: full-text first, open shows first, newer shows first
  const showPriority = loadShowPriority();
  const validFiles = prioritizeReviews(validFilesUnsorted, showPriority, options.needsRescore);
  if (options.needsRescore) {
    const bandFirst = validFiles.filter(f => rescoreFixesBandContradiction(f.data)).length;
    if (bandFirst > 0) console.log(`Rescore drain: ${bandFirst} reviews whose score contradicts their star band go first`);
  }
  const fullTextCount = validFiles.filter(f => !!(f.data as any).fullText && (f.data as any).fullText.length >= 200).length;
  console.log(`Priority sort: ${fullTextCount} full-text reviews first, then ${validFiles.length - fullTextCount} excerpt-only\n`);

  // BRO-5047 (owner decision 2026-10-11): reviews for shows in or near their
  // opening-night window score immediately and are never batched; a plain
  // catch-up dispatch (--only-urgent) scores only those and leaves the rest
  // for the next half-price batch run.
  const urgentShowIds: Set<string> = urgentScoringShowIds(Array.from(showRecords.values()), { evidence: loadReviewEvidence() });
  // Files held by a batch still in flight are skipped later anyway; dropping
  // them BEFORE the limit slice keeps them from filling the run's slots.
  // A state the drain will discard (too old, or from an older prompt) holds nothing.
  const stateBeforeSlice = readBatchState();
  const stateWillBeDiscarded = !!stateBeforeSlice && (
    batchStateAgeHours(stateBeforeSlice) > BATCH_STATE_MAX_AGE_HOURS ||
    (!!stateBeforeSlice.promptVersion && stateBeforeSlice.promptVersion !== PROMPT_VERSION));
  const heldBeforeSlice = new Set<string>(stateWillBeDiscarded ? [] : (stateBeforeSlice?.manifest || []).map((m: any) => manifestAbsPath(m.filePath)));
  let laneFiles = validFiles.filter(f => !heldBeforeSlice.has(f.path));
  if (laneFiles.length < validFiles.length) {
    console.log(`Leaving ${validFiles.length - laneFiles.length} review(s) to the in-flight batch\n`);
  }
  if (options.onlyUrgent) {
    const before = laneFiles.length;
    laneFiles = laneFiles.filter(f => urgentShowIds.has((f.data as any).showId));
    console.log(`Urgent only: ${laneFiles.length} review(s) for shows near opening night; ${before - laneFiles.length} catch-up review(s) left for the next half-price batch run\n`);
  }

  // Apply sharding (split work across parallel runs)
  let shardedFiles = laneFiles;
  if (options.shard !== undefined && options.totalShards && options.totalShards > 1) {
    shardedFiles = laneFiles.filter((_, i) => i % options.totalShards! === options.shard!);
    console.log(`Shard ${options.shard}/${options.totalShards}: ${shardedFiles.length} files (from ${laneFiles.length} valid)\n`);
  }

  // Apply limit
  // A quarter of the slots go to the reviews that have waited longest (BRO-10085): newest-first alone starves old shows.
  const finalFiles: typeof shardedFiles = takeWithLongestWaiting(shardedFiles, options.limit, {
    waitingSince: (f: any) => waitingSinceMs(f.data),
    isUrgent: (f: any) => urgentShowIds.has(f.data.showId),
  });

  // Summary
  console.log('=== LLM Review Scoring Pipeline ===\n');
  console.log(`Model: ${options.model}`);
  console.log(`Total review files: ${allFiles.length}`);
  console.log(`Unscored files: ${filesToProcess.length}`);
  console.log(`Valid files (text >= ${options.minTextLength} chars): ${validFiles.length}`);
  if (options.shard !== undefined) console.log(`Shard: ${options.shard}/${options.totalShards}`);
  console.log(`Files to process: ${finalFiles.length}`);
  if (options.checkpointInterval && options.checkpointInterval > 0 && !options.dryRun) {
    console.log(`Checkpoint: every ${options.checkpointInterval} reviews (git commit+push)`);
  }
  if (options.dryRun) console.log('DRY RUN - no files will be modified\n');
  console.log('');

  // Process files
  const startedAt = new Date().toISOString();
  const startTime = Date.now();
  let processed = 0;
  let firstScored = 0; // BRO-7576: of `processed`, reviews no model had scored before
  let skipped = 0;
  let errors = 0;
  let garbageSkipped = 0;
  let suspiciousWarnings = 0;
  // Lazy single-model Haiku scorer used when ensemble rejects a manually-cleared
  // file (otherwise the file lands in 'manually-cleared but unscored' limbo —
  // SKIP-REJECT correctly suppresses the rejection write but used to also skip
  // scoring entirely. Discovered 2026-05-01 with Operawire/Eugene-Onegin and
  // NYCR/La-Traviata, where the ensemble repeatedly rejected as wrong_show
  // despite human verification — files needed manual Haiku scoring to land.
  // Instantiated once per run only when first triggered, to avoid wasting a
  // client object on runs where the path is never hit.
  let manualClearFallbackScorer: ReviewScorer | null = null;

  // Write initial progress
  writeProgress(0, finalFiles.length, 0, 0, startTime);
  const errorDetails: Array<{ showId: string; outletId: string; error: string }> = [];
  // Note: garbageSkips is declared earlier and shared with getScorableText()

  // Phase B-WE W1-T5: --max-cost circuit breaker. Sample cumulative token
  // usage before/after each scoreReviewFile to compute per-call delta and
  // accumulate. When cumulative cost >= maxCost (CLI arg, 0 = unlimited),
  // abort cleanly. Matches stats.budgetUsed convention from
  // classify-non-reviews.js:84.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { estimateCost: __estimateCost } = require('./cost');
  const maxCost: number = (options as any).maxCost || 0;
  const skipAlreadyAnchored: boolean = (options as any).skipAlreadyAnchored === true;
  let budgetUsed = 0;
  let budgetAborted = false;
  // BRO-6549: wall-clock run budget (--time-budget-min=N, 0 = off). The poller's
  // inline-scoring step has a hard 10-minute step timeout; stop starting new
  // reviews once the next one could not finish within the remaining time.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { parseTimeBudgetMin, createRunBudget } = require('../lib/run-budget');
  const runBudget = createRunBudget(parseTimeBudgetMin(process.argv.slice(2)));
  // 2x: the ensemble call plus a possible serial Haiku fallback (handleScoringResult).
  const reviewReserveMs = (Number(process.env.LLM_REVIEW_BUDGET_MS) || 0) * 2;

  // Phase B-WE ship-check fix P0-2: --max-cost requires --ensemble shape.
  // ReviewScorer (single) returns flat {input, output, total}; the delta
  // tracking below expects {claude, openai, gemini, kimi}. Mismatched shape
  // would silently yield $0 per call and the cap never fires.
  if (maxCost > 0 && !options.ensemble) {
    console.log(`\n⛔ --max-cost requires --ensemble (single-scorer mode lacks per-model token shape). Aborting.\n`);
    process.exit(2);
  }

  if (maxCost > 0) {
    console.log(`\n💰 Budget cap: $${maxCost.toFixed(2)} (--max-cost). Per-call cost tracked from token deltas.\n`);
  }
  if (skipAlreadyAnchored) {
    console.log(`\n🔁 --skip-already-anchored: files with scoreSource='anchored-v6' or 'llm-v6' will be skipped for safe re-run.\n`);
  }

  /**
   * Everything that happens to a scoring result AFTER the models have
   * spoken: scoreability-rejection routing (wrongShow / wrongProduction /
   * contentTier), the manually-cleared Haiku rescue, needsRescore clearing,
   * singleModelEmergency retry bookkeeping, post-scoring garbage-reasoning
   * detection, and the file write + stage-latency emit.
   *
   * Extracted verbatim from the per-file loop (task #516) so --batch feeds
   * its merged results through the IDENTICAL post-processing. This block has
   * accumulated a decade of incident-driven carve-outs; forking it for batch
   * mode would have been the single largest correctness risk in this change.
   *
   * Returns TRUE where the original inline block did `continue` — the caller
   * must then skip the rest of the loop iteration. That is not cosmetic: the
   * loop tail runs the --max-cost token accounting, the rate-limit sleep and
   * the `processed % checkpointInterval === 0` git checkpoint. Because a
   * rejected/skipped file does not increment `processed`, letting it fall
   * through would re-fire gitCheckpoint (commit + fetch + rebase + push to the
   * public repo) on EVERY subsequent rejection once `processed` sits on a
   * multiple of the interval, and would start charging rejection-path tokens
   * against the budget cap. Both are sync-path regressions, so the signal is
   * plumbed rather than dropped.
   */
  async function handleScoringResult(
    result: ScoreReviewFileResult,
    filePath: string,
    reviewFile: ReviewTextFile,
    priorEmergencyRetryCount: number
  ): Promise<boolean> {
    const firstScore = neverScored(reviewFile);

    // Handle scoreability rejection (v5.2+)
    if (result.success && (result as any).rejected) {
      const rejection = (result as any).rejection as string;
      const rejectionReasoning = (result as any).rejectionReasoning as string;

      if (!options.dryRun) {
        const fileData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

        // Truncation is not evidence of "not a review" — skip the stamp entirely
        // when the TEXT THE ENSEMBLE ACTUALLY SCORED shows a known bot-detection/
        // paywall stub signal. BRO-2495 (2026-08-26): the NYT review of Paranormal
        // Activity was correctly THUMB-scored (dtliThumb=Up) from DTLI's own page,
        // never depending on the paywalled fullText — but an ensemble re-run saw
        // the NYT bot-detection stub sitting in fullText and rejected the file as
        // not_a_review anyway, silently dropping the highest-weight T1 review on
        // opening night. Covers both not_a_review and garbage_text (the BRO-79
        // audit found the same stub/truncation artifact gets classified as either
        // one depending on which model spoke first — see
        // scripts/audit-bro79-ensemble-rejections.js).
        //
        // Gated on getBestTextForScoring(reviewFile).type === 'fullText' (ship-check
        // finding): hasBotStubTruncationSignal only inspects fullText/its cached
        // classification, but getBestTextForScoring can select an aggregator
        // EXCERPT instead (e.g. a truncated fullText with no verdict language vs an
        // excerpt that has one — text-quality.js:505-520). Without this gate, a
        // model correctly rejecting a genuinely non-review excerpt would have its
        // verdict discarded just because the file's UNRELATED, unused fullText
        // happens to carry a wall signal.
        //
        // Deliberately does NOT run the Haiku fallback scorer (unlike the
        // manuallyCleared branch below): the point is "a wall is not content
        // evidence," not "a human confirmed this needs a rescue score" —
        // scoring stub/paywall text would risk fabricating a score. And
        // deliberately does NOT leave the file to be silently retried forever:
        // stampTerminalScoringFailure/isBlockedFromRescore (the same
        // self-healing fingerprint the deterministic text-gate path already
        // uses — see maybeStampBlockedRescore above) skip re-selecting this
        // file for a full ensemble re-run until fullText actually changes.
        const scoredTextType = getBestTextForScoring(reviewFile).type;
        if (
          (rejection === 'not_a_review' || rejection === 'garbage_text') &&
          scoredTextType === 'fullText' &&
          hasBotStubTruncationSignal(fileData)
        ) {
          console.log(`SKIP-REJECT (${rejection} on known bot-stub/paywall truncation): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `bot_stub_truncation:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // BRO-5785: a wrong_show verdict that only saw a (possibly mis-paired) aggregator excerpt, with a URL
        // slug naming the show and no fullText, writes no flag. Same shape as the bot-stub branch: stamp so it
        // is not re-selected. No new queue marker: the file stays an excerpt-tier, fullText-less review, which
        // collect-review-texts.js already selects, and isBlockedFromRescore unblocks when fullText length changes.
        const excerptGuard = shouldSuppressExcerptOnlyWrongShow({
          rejection,
          scoredTextType,
          fileData,
          showTitle: showTitles.get(reviewFile.showId || '') || undefined,
        });
        // Human-cleared / combined / lane files keep the Haiku rescue path below, so the guard defers to it.
        if (excerptGuard.suppress && !humanClearOverridingRejection(fileData, rejection)) {
          console.log(`SKIP-REJECT (wrong_show on excerpt only, URL names show; awaiting fullText): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `excerpt_only_wrong_show:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // BRO-7044: same for a not_a_review verdict on an excerpt-only file whose URL is a "<show>-review" slug.
        const notAReviewGuard = shouldSuppressExcerptOnlyNotAReview({
          rejection,
          scoredTextType,
          fileData,
          showTitle: showTitles.get(reviewFile.showId || '') || undefined,
        });
        if (notAReviewGuard.suppress && !humanClearOverridingRejection(fileData, rejection)) {
          console.log(`SKIP-REJECT (not_a_review on excerpt only, URL is a review slug; awaiting fullText): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `excerpt_only_not_a_review:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // BRO-7050: any remaining ensemble rejection judged on an aggregator excerpt alone, for a file an
        // aggregator lists, writes no flag (the two URL-slug guards above are its narrower cases).
        const aggListedGuard = shouldSuppressExcerptOnlyAggregatorListed({
          rejection, scoredTextType, fileData, show: showPriority.get(reviewFile.showId || ''),
        });
        if (aggListedGuard.suppress && !humanClearOverridingRejection(fileData, rejection)) {
          console.log(`SKIP-REJECT (${rejection} on excerpt only, aggregator lists it; awaiting fullText): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `excerpt_only_aggregator_listed:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // BRO-8097: a not_a_review verdict on a body under 600 chars (a stored teaser, any text type) is a verdict
        // on the teaser. Same shape as the guards above: no flag, stamped so it is not re-selected until fullText changes.
        const thinGuard = shouldSuppressThinTextNotAReview({ rejection, fileData });
        if (thinGuard.suppress && !humanClearOverridingRejection(fileData, rejection)) {
          console.log(`SKIP-REJECT (not_a_review on a thin body, listed or review URL; awaiting fullText): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `thin_text_not_a_review:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // BRO-4807: an opening-night lane review (provenance + productionVerified:"aggregator") is never excluded by
        // the ensemble's wrong-show / wrong-production / not-a-review / garbage verdict. Same shape as the bot-stub
        // branch above: no flag, no rejection fields, no fabricated score, and stamped so it is not re-selected.
        const laneGuard = rejection === 'not_a_review' ? 'nonReview'
          : rejection === 'garbage_text' ? 'scraperGarbage'
          : null; // wrong_show / wrong_production lane rejections take the manuallyCleared Haiku fallback below
        if (laneGuard && laneBypasses(fileData, laneGuard)) {
          console.log(`SKIP-REJECT (${rejection} on opening-night lane review): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, `lane_review_rejection:${rejection}`);
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }

        // Skip rejection write if a human has manually cleared wrongProduction.
        // Discovered 2026-04-22 (Notion 34b637c5-416f-81ff-a6d6-d453e7ed537c):
        // the ensemble rejected 4 audit B-class false-positive clears because the
        // scoreability-check prompt told the LLM the market was Broadway even for
        // WE shows. Without this carve-out, re-running llm-scoring after a manual
        // clear would re-set rejectedAt/rejectedBy and the downstream
        // isIncludableForRebuild rejectedAt guard would exclude them again.
        // The guard at scripts/lib/review-guards.js also respects these flags as
        // belt-and-suspenders, so dropping this write just avoids churn and
        // preserves the human verdict as the source of truth.
        // Also covers `wrong_show`: human-verified correct production implies correct
        // show — the 2026-04-22 Giant case surfaced a second round where the LLM
        // re-rejected with wrong_show ("Mark Rosenblatt play, not the musical I know")
        // despite wrong_production being manually cleared. Treating both rejection
        // types symmetrically matches the isIncludableForRebuild guard at
        // scripts/lib/review-guards.js.
        // Combined reviews (joint NYer/Variety pieces covering 2+ shows) are
        // expected to fail wrong_show on the half of the article about the
        // OTHER show. Treat them like manually-cleared so the Haiku fallback
        // scores the trimmed section instead of leaving the file in
        // "rejected but no score" limbo. Issue #316 ship-check (P0/B).
        // BRO-4838: the same holds for a not_a_review verdict on a file a person has said IS a review
        // (nonReviewManualClear / wrongArticle clear); the decision lives in scripts/lib/human-cleared-rejection.js.
        const humanClear = humanClearOverridingRejection(fileData, rejection);
        if (humanClear === 'non-review') {
          // A not_a_review verdict on a file a person read and called a review says the STORED text has no
          // evaluation in it (a truncated page, a lede plus site chrome), so a Haiku score here would be a guess.
          // Keep the person's verdict (no rejection stamp, any earlier score stands) and block re-scoring until the
          // text changes, the same way as the lane branch above.
          console.log(`SKIP-REJECT (not_a_review on a file a person cleared as a review; text too thin to score): ${rejectionReasoning?.substring(0, 80) || ''}`);
          stampTerminalScoringFailure(fileData, 'human_cleared_review_text_unscoreable');
          saveReviewFile(filePath, fileData);
          skipped++;
          return true;
        }
        if (humanClear) {
          console.log(`SKIP-REJECT (${rejection} on manually-cleared file): ${rejectionReasoning?.substring(0, 80) || ''}`);
          // Fallback: a human has verified this file matches the show, but the
          // ensemble still rejected it — score the text directly with a single
          // Haiku call so the file lands in reviews.json instead of staying in
          // 'manually-cleared but unscored' limbo. (2026-05-01 Eugene Onegin /
          // La Traviata opera incident — required manual rescue with Haiku.)
          if (!manualClearFallbackScorer) {
            manualClearFallbackScorer = new ReviewScorer(claudeApiKeyChecked, {
              // claude-3-5-haiku-20241022 deprecated 2026-02-19; bumped to
              // current Haiku 4.5 (2026-05-17 root fix per Notion
              // 363637c5-416f-81cc-8240-c48df8b4cfd2). With opera-aware
              // input-builder this fallback should rarely fire, but keep
              // it on a non-deprecated model so the rescue actually works.
              model: 'claude-haiku-4-5-20251001',
              verbose: false,
            });
          }
          try {
            const fbResult = await manualClearFallbackScorer.scoreReviewFile(reviewFile);
            if (fbResult.success && fbResult.scoredFile) {
              const scoredAny = fbResult.scoredFile as any;
              if (scoredAny.llmScore) {
                scoredAny.llmScore.reasoning =
                  '[manual-cleared Haiku fallback] ' + (scoredAny.llmScore.reasoning || '');
              }
              // BRO-5055: preserve page-parsed provenance across the label swap.
              require('../lib/score-source-provenance.js').setScoreSourcePreservingProvenance(scoredAny, 'manual-cleared-haiku-fallback');
              scoredAny.scoreSourceReason =
                `ensemble rejected as ${rejection} but file is human-cleared (${humanClear}); Haiku single-model scored the text directly`;
              // BRO-6121: apply the star band the ensemble would have (clamp + llmScore.band), or the
              // star-band detector re-flags this file as unanchored on every pass.
              require('../lib/anchor-fallback-score.js').anchorFallbackScore(scoredAny, reviewFile);
              scoredAny.scoredAt = new Date().toISOString();
              // Retire the rescore queue entry here too. Without this the file
              // scores successfully but stays needsRescore:true and is re-scored
              // by EVERY subsequent drain (2026-07-26). See scripts/lib/rescore-lifecycle.js.
              markRescoreComplete(scoredAny);
              if (!options.dryRun) saveReviewFile(filePath, scoredAny);
              console.log(`  ✓ FALLBACK SCORED (Haiku): ${scoredAny.assignedScore} (${scoredAny.llmScore?.bucket})`);
              processed++;
              if (firstScore) firstScored++;
              return true;
            }
            console.log(`  ⚠ Haiku fallback did not produce a score: ${fbResult.error || 'unknown'}`);
            if (fbResult.error === NO_JUDGMENT_OF_SHOW) settleNoOpinionOfShow(fileData);
            recordManualClearFallbackFailure(filePath, fileData, fbResult.error || 'no_score_produced');
          } catch (e: any) {
            console.log(`  ⚠ Haiku fallback exception: ${e.message}`);
            recordManualClearFallbackFailure(filePath, fileData, e.message);
          }
          skipped++;
          return true;
        }

        // Route rejection to appropriate flags
        // Off-Broadway shows are exempt from wrongProduction flagging:
        // OB shows commonly transfer from regional/fringe theaters, so LLM often
        // misidentifies the production as "wrong" when it's actually correct.
        // WE shows now get market+venue context in the prompt (2026-04-13), so the
        // LLM can correctly distinguish Broadway vs West End productions.
        const showInfo = showPriority.get(reviewFile.showId || '');
        // Regional was briefly added here alongside off-broadway (2026-07-30) and
        // then deliberately removed. The real repair is upstream: the prompt used
        // to call a regional tryout a Broadway production, so the model rejected
        // it correctly (scripts/lib/market-label.js). With the label fixed, a
        // blanket regional exemption would only convert a VISIBLE false positive
        // into a SILENT false negative — a genuine mismatch (e.g. last season's
        // different production at the same regional house) could never be
        // flagged. Off-Broadway keeps its carve-out for the documented
        // transfer-confusion reason; regional does not need one.
        const isOffBroadway = showInfo?.category === 'off-broadway';
        if (rejection === 'wrong_show') {
          // Combined reviews are excluded from manuallyCleared above and
          // would normally hit this branch — but a joint review should NOT
          // get wrongShow:true on the half about the other show. The
          // manuallyCleared carve-out routes them to the Haiku fallback.
          // This guard is belt-and-suspenders: if execution somehow lands
          // here for a combined review (e.g. config drift), don't churn
          // wrongShow:true on every poller pass. Issue #316 ship-check
          // (P0/A).
          if (fileData.isCombinedReview === true) {
            console.log(` (combined review — skipping wrongShow flag write)`);
          } else {
            // lane-guarded: lane reviews are routed to the manuallyCleared Haiku fallback above, so they never reach here
            fileData.wrongShow = true;
            invalidateWrongShowAutoClear(fileData);
          }
        } else if (rejection === 'wrong_production' && !isOffBroadway) {
          // lane-guarded: lane reviews are routed to the manuallyCleared Haiku fallback above, so they never reach here
          fileData.wrongProduction = true;
          invalidateWrongProductionAutoClear(fileData);
          fileData.wrongProductionProvenance = 'content';
        } else if (rejection === 'wrong_production' && isOffBroadway) {
          console.log(` (OB exempt — skipping wrongProduction flag)`);
        } else if (rejection === 'not_a_review') {
          fileData.contentTier = 'invalid';
        } else if (rejection === 'garbage_text') {
          fileData.contentTier = 'needs-rescrape';
        }
        // BRO-9129: isBlockedByStickyRejection() steps aside while needsRescore is set, and a rebuild
        // recomputes contentTier, so a flagged file rejected as not_a_review was re-sent (and re-paid
        // for) by every nightly drain. Stamp the same fullText-length fingerprint the text gates use
        // so --needs-rescore skips it until the text changes.
        if (rejection === 'not_a_review' && (fileData as any).needsRescore === true) {
          stampTerminalScoringFailure(fileData, 'rescore_not_a_review');
        }
        // BRO-8093: an OB-exempt verdict is recorded but never applied, so a
        // wrongProductionAutoCleared stamp on the same file did not override it.
        // Without this marker scripts/lib/autoclear-vs-ensemble-scan.js reads the
        // pair as an autoclear-vs-ensemble violation (mexodus NYT, 2026-11-22) and
        // every land floor goes red. Rewritten on every rejection so a later,
        // applied verdict never inherits a stale exemption.
        fileData.rejectedAt = new Date().toISOString();
        if (rejection === 'wrong_production' && isOffBroadway) {
          (fileData as any).rejectionFlagNotApplied = 'ob-exempt';
          // ties the marker to THIS verdict; the scan ignores it once a later verdict replaces it
          (fileData as any).rejectionFlagNotAppliedAt = fileData.rejectedAt;
        } else {
          delete (fileData as any).rejectionFlagNotApplied;
          delete (fileData as any).rejectionFlagNotAppliedAt;
          delete (fileData as any).rejectionFlagNotAppliedNote;
        }
        fileData.rejectedBy = 'ensemble-scoreability-check';
        fileData.rejectionReason = rejection;
        fileData.rejectionReasoning = rejectionReasoning;
        // How many rejecting models actually named `rejection` — see
        // rejectionAgreeCount doc comment (types.ts). Only ensembleResult
        // carries it (finalizeScoredFile's rejection branch); other writers
        // of rejectedBy='ensemble-scoreability-check' leave it null and
        // hasEnsembleConsensus() falls back to its pre-existing heuristic.
        // Overwritten UNCONDITIONALLY (never left stale from a prior
        // rejection) — same pattern as rejectedAt/rejectionReason above;
        // ship-check finding (Codex): a conditional write here would let a
        // stale count from an earlier rejection survive onto a later,
        // differently-typed one that this code path didn't recompute it for.
        const ensembleRejectionAgreeCount = (result as any).ensembleResult?.rejectionAgreeCount;
        fileData.rejectionAgreeCount = typeof ensembleRejectionAgreeCount === 'number'
          ? ensembleRejectionAgreeCount
          : null;
        fileData.promptVersion = PROMPT_VERSION;
        stampRejectedTextFingerprint(fileData); // BRO-5047: skip until text/prompt change
        saveReviewFile(filePath, fileData, { skipRejectionReasonClear: true });
      }

      console.log(`REJECTED (${rejection}): ${(result as any).rejectionReasoning?.substring(0, 80) || ''}`);
      skipped++;
      return true;
    }

    if (result.success && result.scoredFile) {
      // Always clear needsRescore after successful scoring — shared with the
      // Haiku-fallback path via rescore-lifecycle.js so a third success path
      // can't silently skip it (2026-07-26 incident).
      const scoredAny = result.scoredFile as any;
      markRescoreComplete(scoredAny);

      // singleModelEmergency retry lifecycle: if scoring rebuilt ensembleData with the
      // emergency flag still set (Gemini/etc still down), record the retry attempt so
      // the daily auto-retry phase skips this file going forward. If the flag cleared,
      // ensembleData was rebuilt without it and the count is naturally absent.
      if (
        options.retryEmergency &&
        priorEmergencyRetryCount === 0 &&
        scoredAny.ensembleData?.singleModelEmergency === true
      ) {
        scoredAny.ensembleData.singleModelEmergencyRetryCount = priorEmergencyRetryCount + 1;
        scoredAny.ensembleData.singleModelEmergencyRetriedAt = new Date().toISOString();
      }

      // Post-scoring garbage detection: check if LLM reasoning indicates
      // the text was not an actual review (closes the feedback loop)
      const llmResult = result.scoredFile.llmScore;
      if (llmResult) {
        const garbageCheck = detectGarbageFromReasoning(
          llmResult.reasoning,
          llmResult.confidence
        );
        if (garbageCheck.isGarbage) {
          scoredAny.contentTier = 'needs-rescrape';
          scoredAny.garbageReasoningDetected = garbageCheck.matchedPattern;
          scoredAny.garbageReasoningFlaggedAt = new Date().toISOString();
        }
      }

      if (!options.dryRun) {
        saveReviewFile(filePath, result.scoredFile);
        try {
          const sd = result.scoredFile as any;
          emitStage({
            showId: sd.showId,
            reviewKey: `${sd.outletId}:${sd.criticName}:${sd.url || ''}`,
            stage: 'scored',
            metadata: { score: (result.scoredFile.llmScore as any).score, ensemble: !!(sd.ensembleData) },
          });
        } catch (e: any) { process.stderr.write(`[stage-latency] score emit failed: ${e.message}\n`); }
      }

      const score = result.scoredFile.llmScore.score;
      const bucket = result.scoredFile.llmScore.bucket;
      const confidence = result.scoredFile.llmScore.confidence;

      // Show ensemble details if available
      const ed = result.scoredFile.ensembleData;
      let ensembleInfo = '';
      if (ed) {
        const geminiPart = ed.geminiScore !== null && ed.geminiScore !== undefined ? ` G:${ed.geminiScore}` : '';
        const kimiPart = ed.kimiScore !== null && ed.kimiScore !== undefined ? ` K:${ed.kimiScore}` : '';
        ensembleInfo = ` [C:${ed.claudeScore} O:${ed.openaiScore}${geminiPart}${kimiPart}${ed.needsReview ? ' ⚠️' : ''}]`;
      }

      console.log(`${score} (${bucket}, ${confidence})${ensembleInfo}`);
      processed++;
      if (firstScore) firstScored++;
    } else {
      console.log(`FAILED: ${result.error}`);
      errors++;
      errorDetails.push({
        showId: reviewFile.showId,
        outletId: reviewFile.outletId || '',
        error: result.error || 'Unknown error'
      });
      // Head-of-line blocking fix (Notion 3ad637c5-416f-8169) — see
      // maybeStampBlockedRescore() for why this checks the error prefix and
      // not the inputValidationFailed boolean (the boolean also covers the
      // non-deterministic hallucinated_score refusal).
      maybeStampBlockedRescore(filePath, result.error, options.dryRun === true);
    }
    // Success and hard-failure both fell THROUGH in the original loop.
    return false;
  }

  /**
   * Rebuild the prepared items for a batch that was submitted by an EARLIER
   * run (resume path). The prep is deliberately not persisted — it embeds the
   * full review text — so it is recomputed from the same review file on disk.
   *
   * That recomputation is deterministic as long as the file hasn't changed:
   * prepareScoringInput() is pure, and the pre-flagged multi-show trim is
   * re-applied here because the submitting run had already written
   * isMultiShowReview:true to disk before trimming. An entry whose file has
   * since gone missing or become unscorable yields null and is reported, not
   * silently dropped.
   */
  function reconstructBatchItems(state: BatchState): Array<PendingBatchItem | null> {
    const items: Array<PendingBatchItem | null> = new Array(state.itemCount).fill(null);
    const submittedMs = Date.parse(state.submittedAt);
    for (const entry of state.manifest) {
      // Manifest paths are stored repo-relative (they get committed to the
      // public repo and must resolve on a different checkout).
      const absPath = path.isAbsolute(entry.filePath)
        ? entry.filePath
        : path.join(PROJECT_ROOT, entry.filePath);
      try {
        const reviewFile = JSON.parse(fs.readFileSync(absPath, 'utf-8')) as ReviewTextFile;
        // Someone (a sync run, a manual ingest) scored this file AFTER the
        // batch was submitted. Merging now would overwrite a newer score with
        // older model output. Leave it alone.
        const scoredAt = Date.parse((reviewFile as any).llmMetadata?.scoredAt || '');
        if (Number.isFinite(scoredAt) && Number.isFinite(submittedMs) && scoredAt > submittedMs) {
          console.log(`   ⚠️ Resume skip ${entry.showId}/${entry.outletId}: scored after submission (${(reviewFile as any).llmMetadata.scoredAt})`);
          continue;
        }
        reviewFile.showTitle = showTitles.get(reviewFile.showId) || undefined;
        const showMeta = showPriority.get(reviewFile.showId);
        if (showMeta) {
          reviewFile.category = showMeta.category ?? undefined;
          reviewFile.venue = showMeta.venue ?? undefined;
          reviewFile.type = showMeta.type ?? undefined;
          reviewFile.priorRuns = showMeta.priorRuns ?? undefined;
        }
        clearMultiShowTrim(reviewFile);
        if (reviewFile.isMultiShowReview && reviewFile.fullText) {
          const showTitle = showTitles.get(reviewFile.showId);
          if (showTitle) {
            const trimResult = trimMultiShowText(reviewFile.fullText, showTitle, reviewFile.showId, reviewFile);
            if (trimResult.trimmed && !trimResult.trimFailed) applyMultiShowTrim(reviewFile, trimResult);
          }
        }
        const prepared = (scorer as EnsembleReviewScorer).prepareScoringInput(reviewFile);
        if (!prepared.ok || !prepared.prep) {
          console.log(`   ⚠️ Resume prep failed for ${entry.showId}/${entry.outletId}: ${prepared.failure?.error}`);
          errorDetails.push({ showId: entry.showId, outletId: entry.outletId, error: `resume_prep_failed:${prepared.failure?.error || 'unknown'}` });
          // Head-of-line blocking fix (Notion 3ad637c5-416f-8169): same class
          // as the batch submission path — stamp deterministic text-gate
          // failures here too so a resumed batch doesn't re-fail forever.
          maybeStampBlockedRescore(absPath, prepared.failure?.error, options.dryRun === true);
          continue;
        }
        // The models scored the text as it was at SUBMIT time. If it changed
        // since (re-scrape, fullText upgrade, a star rating added that flips
        // the file into anchored-v6 mode), the stored output no longer
        // corresponds to this input — merging it would stamp current
        // provenance onto a stale score. Skip; the next run rescores it fresh.
        const currentHash = computeInputHash(prepared.prep);
        if (entry.inputHash && entry.inputHash !== currentHash) {
          console.log(`   ⚠️ Resume skip ${entry.showId}/${entry.outletId}: review input changed since submission`);
          errorDetails.push({ showId: entry.showId, outletId: entry.outletId, error: 'resume_input_hash_mismatch' });
          continue;
        }
        items[entry.index] = {
          filePath: absPath,
          showId: entry.showId,
          outletId: entry.outletId,
          reviewFile,
          prep: prepared.prep,
          priorEmergencyRetryCount: ((reviewFile as any).ensembleData?.singleModelEmergencyRetryCount) || 0,
        };
      } catch (e: any) {
        console.log(`   ⚠️ Resume reload failed for ${entry.filePath}: ${e.message}`);
        errorDetails.push({ showId: entry.showId, outletId: entry.outletId, error: `resume_reload_failed:${e.message}` });
      }
    }
    return items;
  }

  /**
   * Fetch a terminal batch's results and drive each item through the same
   * three stages the synchronous path uses: combineOutcomes →
   * finalizeScoredFile → handleScoringResult. Returns the set of filePaths
   * that were actually processed, so the caller can skip re-queueing them.
   */
  async function processBatchResults(
    state: BatchState,
    items: Array<PendingBatchItem | null>
  ): Promise<{ written: Set<string>; merged: boolean; abandoned: boolean }> {
    const { rows, unretrievableVendors, vendorResults } = await fetchAndMerge(state, batchKeys);
    const cfg = (scorer as EnsembleReviewScorer).getBatchConfig();
    const done = new Set<string>();
    if (unretrievableVendors.length === 0) recordBatchSpend(state, vendorResults); // BRO-7521: once per consumed batch

    // A vendor leg we PAID for whose results could not be retrieved is not the
    // same as a vendor returning per-item errors. Merging anyway would publish
    // a 2-model (or 1-model) consensus across the whole corpus off a transient
    // 429 on a results download — and then clear the state so the paid results
    // could never be retried. Keep the state; the next run re-fetches.
    if (unretrievableVendors.length > 0) {
      const { action, attempt } = decideBatchDrain({
        unretrievableVendors,
        drainCount: state.unretrievableDrainCount,
        maxDrains: MAX_UNRETRIEVABLE_DRAINS,
      });
      console.log(`\n   ⛔ REFUSING TO MERGE — could not retrieve results for: ${unretrievableVendors.join('; ')}`);
      if (action === 'abandon') {
        recordBatchSpend(state, vendorResults); // BRO-7521: this drain consumes the batch
        // Permanently unretrievable, not a transient blip. Keeping the state
        // any longer only wedges every subsequent run until the 48h age gate.
        // The paid leg is already lost either way, so abandon it and let the
        // items rescore fresh below.
        console.log(
          `::warning::Abandoning batch submitted ${state.submittedAt} after ${attempt} consecutive unretrievable drains ` +
            `(${unretrievableVendors.join('; ')}). The paid results are unrecoverable; these ${state.itemCount} review(s) will score fresh.`
        );
        return { written: done, merged: false, abandoned: true };
      }
      console.log(
        `      Merging would write a degraded ensemble corpus-wide. Batch state kept ` +
          `(drain ${attempt}/${MAX_UNRETRIEVABLE_DRAINS}); the next run retries the fetch.`
      );
      writeBatchState({ ...state, unretrievableDrainCount: attempt });
      process.exitCode = 2;
      return { written: done, merged: false, abandoned: false };
    }

    for (const row of rows) {
      const item = items[row.index];
      if (!item) {
        console.log(`[batch ${row.index + 1}/${rows.length}] SKIPPED (no reconstructable item for this request)`);
        errors++;
        continue;
      }
      process.stdout.write(`[batch ${row.index + 1}/${rows.length}] ${item.showId} / ${item.outletId}... `);
      try {
        const { outcomes, usage } = outcomesForItem(row, scorer as EnsembleReviewScorer, cfg.geminiEnabled);
        (scorer as EnsembleReviewScorer).recordBatchUsage(usage);
        const ensembleResult = (scorer as EnsembleReviewScorer).combineOutcomes(outcomes, item.prep.band);
        const result = (scorer as EnsembleReviewScorer).finalizeScoredFile(
          item.reviewFile,
          ensembleResult,
          item.prep
        );
        await handleScoringResult(result, item.filePath, item.reviewFile, item.priorEmergencyRetryCount);
        done.add(item.filePath);
      } catch (e: any) {
        console.log(`ERROR: ${e.message}`);
        errors++;
        errorDetails.push({ showId: item.showId, outletId: item.outletId, error: e.message });
      }
    }
    return { written: done, merged: true, abandoned: false };
  }

  // ========================================
  // --batch MODE SETUP (task #516)
  // ========================================
  // In batch mode the per-file loop stops calling scoreReviewFile() and
  // instead runs stage 1 (prepareScoringInput) and queues the item. Every
  // pre-filter above it — garbage detection, multi-show trim, the
  // already-anchored skip — runs completely unchanged, so batch and sync
  // score exactly the same set of files with exactly the same input text.
  const batchMode: boolean = options.batch === true;
  // `??`, not `||`: 0 is a MEANINGFUL budget (poll once, never sleep), and `||`
  // silently promoted it back to 20 — which is why passing --batch-poll-minutes=0
  // from a workflow could never have fixed the opening-night wedge.
  const batchPollMinutes: number =
    options.batchPollMinutes ?? (batchMode ? BATCH_MODE_POLL_MINUTES : INLINE_POLL_MINUTES);
  const pendingBatchItems: PendingBatchItem[] = [];
  const batchKeys = { anthropic: claudeApiKey!, openai: openaiApiKey!, gemini: geminiApiKey };
  let skipNewWork = false;
  // BRO-7490: a batch from an earlier run still holds the single batch slot, so
  // new work cannot be submitted this run; it is scored synchronously instead
  // (capped per run, see routeNewReview).
  let batchSlotBusy = false;
  let syncFallbackUsed = 0;
  let syncFallbackDeferred = 0;
  // Files locked by a batch that is still in flight. Re-scoring these
  // synchronously would double-pay the vendor and race the eventual merge, but
  // every OTHER file this run selected is fair game — see the "Still in flight"
  // branch below for why that distinction matters.
  let batchHeldPaths: Set<string> = new Set();
  // BRO-5047: token usage of reviews scored synchronously inside a --batch run
  // (urgent shows), so the run's cost line prices them at the full rate.
  const { addUsage: __addUsage, subtractUsage: __subtractUsage } = require('./cost');
  let syncUsageInBatchRun: any = null;
  let resumedFilePaths: Set<string> = new Set();

  if (batchMode) {
    if (!options.ensemble) {
      console.log(`\n⛔ --batch requires --ensemble (batch mode is defined per ensemble leg). Aborting.\n`);
      process.exit(2);
    }
    const cfg = (scorer as EnsembleReviewScorer).getBatchConfig();
    if (cfg.kimiEnabled) {
      // OpenRouter has no batch tier. Silently dropping Kimi would mean batch
      // runs score a 3-model ensemble where sync scored 4 — a scoring-logic
      // change disguised as a cost optimisation. Refuse instead.
      console.log(`\n⛔ --batch cannot run with Kimi enabled (OpenRouter has no batch tier; dropping it would change the ensemble). Unset OPENROUTER_API_KEY. Aborting.\n`);
      process.exit(2);
    }
    if (maxCost > 0) {
      console.log(`\n⚠️  --max-cost does not cap the batch in --batch mode (batch cost is committed at submission; a pre-submit estimate is printed instead). It still caps reviews scored synchronously (urgent shows, busy batch slot).\n`);
    }
    console.log(`\n📦 BATCH MODE — vendor Batch APIs (50% discount), submit → poll (≤${batchPollMinutes} min this run) → merge.\n`);
  }

  // Drain an in-flight batch from a previous run BEFORE queueing new work, so
  // a cancelled/timed-out runner collects what it already paid for instead of
  // resubmitting (decideNextAction from llm-batch.js).
  //
  // Deliberately NOT gated on batchMode. DISABLE_BATCH_SCORING=1 must stop new
  // batch SUBMISSIONS without stranding a paid batch: if the drain only ran in
  // batch mode, flipping the kill switch would leave the state on disk while
  // the sync path rescored the very same files, and re-enabling weeks later
  // would merge long-stale output over those newer scores.
  if (options.ensemble && !options.dryRun) {
    const existing = readBatchState();
    if (existing) {
      const ageHours = batchStateAgeHours(existing);
      if (ageHours > BATCH_STATE_MAX_AGE_HOURS) {
        console.log(`🗑️  Discarding batch state submitted ${existing.submittedAt} — ${ageHours.toFixed(1)}h old, past the ${BATCH_STATE_MAX_AGE_HOURS}h window (vendors expire batches at 24h). Those reviews will be scored fresh.\n`);
        writeBatchState(null);
      } else if (existing.promptVersion && existing.promptVersion !== PROMPT_VERSION) {
        // The prompt shipped a new version while this batch was in flight. Its
        // model output came from the OLD prompt; finalizeScoredFile would stamp
        // the CURRENT promptVersion on it, hiding it from --outdated forever.
        console.log(`🗑️  Discarding batch state: submitted under prompt v${existing.promptVersion}, current is v${PROMPT_VERSION}. Those reviews will be scored fresh.\n`);
        writeBatchState(null);
      } else {
        if (!batchMode) {
          console.log(`🔁 --batch is off, but a paid batch is in flight — draining it before anything else (no new batch will be submitted).`);
        }
        console.log(`🔁 Resuming in-flight batch submitted ${existing.submittedAt} (${existing.itemCount} items)`);
        const poll = await pollUntilTerminal(existing, batchKeys, { budgetMinutes: batchPollMinutes });
        if (poll.ready) {
          if (poll.forced) console.log(`   ⚠️ Forced merge: ${poll.reason}`);
          const items = reconstructBatchItems(existing);
          const outcome = await processBatchResults(existing, items);
          resumedFilePaths = outcome.written;
          if (outcome.merged) {
            writeBatchState(null);
            console.log(`   ✓ Resumed batch merged — ${resumedFilePaths.size} file(s) written\n`);
          } else if (outcome.abandoned) {
            // State cleared, so this run proceeds to score normally instead of
            // parking. Deliberately NOT exitCode 2: the wedge is resolved and
            // the work happens now — failing here would page on every abandon.
            writeBatchState(null);
            console.log(`   🗑️  Batch abandoned — state cleared; those reviews will be scored fresh this run.\n`);
          } else {
            console.log(`   ⏸️  Merge refused — state kept for the next run.\n`);
            // A paid vendor leg could not be retrieved; merging would write a
            // degraded ensemble corpus-wide, so this run parks entirely and
            // retries next time (bounded by MAX_UNRETRIEVABLE_DRAINS above, so
            // it cannot wedge forever). This is the ONE drain outcome where
            // stopping the whole run is correct.
            ({ skipAllNewWork: skipNewWork } = decideDrainFollowUp({
              outcome: 'refused',
              manifest: existing.manifest,
            }));
          }
        } else {
          // A batch that is STILL IN FLIGHT must not stop this run scoring
          // everything else. `skipNewWork = true` here short-circuited the whole
          // scoring loop below (`!skipNewWork && i < finalFiles.length`), so a
          // single in-flight batch for show A silently stopped every other show
          // from being scored at all — and because the run then exits 0 having
          // scored nothing, the opening-night pipeline gate reads score_total=0
          // as "score: nothing to do" and goes GREEN. That is strictly worse
          // than the timeout it replaced: a loud false failure became a silent
          // true one (2026-08-31 plan review, pre-mortem + devil's-advocate).
          //
          // Only the batch's OWN manifest files are off limits. The manifest
          // stores repo-relative paths and the loop compares absolute ones, so
          // resolve before comparing (BRO-5047: unresolved, nothing was held).
          const followUp = decideDrainFollowUp({ outcome: 'in-flight', manifest: existing.manifest });
          batchHeldPaths = new Set(followUp.holdPaths.map(manifestAbsPath));
          skipNewWork = followUp.skipAllNewWork; // false — this is the whole fix
          // In --batch mode "score normally" used to mean "queue", and the
          // queued work was then refused at submit (one slot): ~20h of scheduled
          // runs scored nothing on 2026-11-13/14 (BRO-7490).
          batchSlotBusy = batchMode && followUp.scoreNewWorkSync;
          console.log(
            `   ⏳ Still in flight (${poll.reason}). Keeping state; ` +
              `${batchHeldPaths.size} file(s) held for the batch, other reviews score normally` +
              (batchSlotBusy ? ` — synchronously, at full price, up to ${SYNC_FALLBACK_MAX_REVIEWS} this run (the batch slot is busy).\n` : `.\n`)
          );
        }
      }
    }
  }

  if (finalFiles.length === 0) {
    console.log('No reviews to process.');

    // A drained batch above may still have written files — record it so the
    // CI scoring-progress gate sees the real review-text writes instead of
    // concluding "nothing happened" (P1 352637c5-416f-81ab).
    if (resumedFilePaths.size > 0 && !options.dryRun) {
      writeProgress(processed, resumedFilePaths.size, errors, skipped, startTime);
      gitCheckpoint(processed, resumedFilePaths.size);
    }

    // Still run calibration/validation if requested
    if (options.runCalibration) {
      runCalibration(true);
    }
    if (options.runValidation) {
      runValidation(true);
    }
    return;
  }

  // ========================================
  // A/B DISTRIBUTION CHECK (rescore guardrail)
  // ========================================
  // When rescoring >100 reviews (--outdated or --rescore), run a sample comparison
  // to catch unintended distribution shifts BEFORE spending hundreds of dollars.
  // upgradeEnsemble = first-time ensemble scores (not a rescore), skip A/B check
  const isRescore = options.outdated || (!options.unscoredOnly && !options.needsRescore && !options.ensembleSource && !options.upgradeEnsemble && !options.retryEmergency);
  if (isRescore && finalFiles.length > 100 && !options.forceFullRun && !options.dryRun && options.ensemble) {
    const abResult = await runABDistributionCheck(
      finalFiles,
      getScorableText,
      scorer as EnsembleReviewScorer,
      options.verbose
    );

    if (!abResult.passed) {
      console.log(`\n⛔ ABORTING: Distribution check failed.`);
      console.log(`   ${abResult.details}`);
      console.log(`\n   To override, re-run with --force-full-run`);
      console.log(`   To investigate, re-run with --limit=20 --verbose\n`);
      process.exit(1);
    }
  }

  // `!skipNewWork` short-circuits the whole loop only when a resumed batch's
  // merge was REFUSED (unretrievable vendor leg). A batch merely still in flight
  // holds its own files (batchHeldPaths) and new work is routed by
  // routeNewReview (BRO-7490).
  for (let i = 0; !skipNewWork && i < finalFiles.length; i++) {
    const { path: filePath, data: reviewFile } = finalFiles[i];

    if (!runBudget.canStartItem(reviewReserveMs)) {
      console.log(`\n⏱️  Run time budget (${runBudget.minutes} min) reached after ${runBudget.elapsedMin()} min; leaving ${finalFiles.length - i} review(s) unscored for the next run`);
      break;
    }

    // Already written by this run's resume drain — don't re-queue it.
    if (resumedFilePaths.has(filePath)) continue;

    // Locked by a batch still in flight — scoring it now would double-pay and
    // race the merge. Everything else in finalFiles still scores this run.
    if (batchHeldPaths.has(filePath)) {
      skipped++;
      continue;
    }

    // Capture prior retry count BEFORE scoring rebuilds ensembleData (ensemble-scorer.ts:464).
    // If retry succeeds (2+ models), the new ensembleData has no singleModelEmergency and
    // the count naturally clears. If retry still single-model, we increment in the success
    // path below so the next cron skips this file (one-shot retry).
    const priorEmergencyRetryCount = ((reviewFile as any).ensembleData?.singleModelEmergencyRetryCount) || 0;

    // Attach show metadata for LLM context (input-builder uses these)
    reviewFile.showTitle = showTitles.get(reviewFile.showId) || undefined;
    const showMeta = showPriority.get(reviewFile.showId);
    if (showMeta) {
      reviewFile.category = showMeta.category ?? undefined;
      reviewFile.venue = showMeta.venue ?? undefined;
      reviewFile.type = showMeta.type ?? undefined;
      reviewFile.priorRuns = showMeta.priorRuns ?? undefined;
    }

    // Progress
    const showName = reviewFile.showId;
    const outletName = reviewFile.outlet || reviewFile.outletId;
    process.stdout.write(`[${i + 1}/${finalFiles.length}] ${showName} / ${outletName}... `);

    // Pre-scoring content quality check
    const scorableText = getScorableText(reviewFile, filePath);
    // BRO-4430: the selection stripped trailing site chrome (booking calendar,
    // "Latest News") from the stored text; score that, not the raw page.
    const strippedSelection = strippedFullTextSelection(reviewFile, scorableText);
    // BRO-8646: scored only. saveReviewFile puts the stored body back (the
    // same __preTrimFullText path the multi-show trim uses, BRO-5294): a
    // scoring run never changes fullText.
    if (strippedSelection) {
      if (typeof (reviewFile as any).__preTrimFullText !== 'string') (reviewFile as any).__preTrimFullText = reviewFile.fullText;
      reviewFile.fullText = strippedSelection;
    }
    if (scorableText && reviewFile.fullText && reviewFile.fullText.length >= 100) {
      // Use the REAL show title from shows.json (not a hyphens-to-spaces synthesis
      // of the showId). This mirrors the call in getScorableText() a few lines up.
      //
      // Pre-2026-04-11 bug: this block used to synthesize a fake title from
      // showId (e.g. "caroline-or-change-2004" → "caroline or change") and pass
      // it as the SECOND argument (where the function expects showId, not
      // showTitle). Inside assessTextQuality → validateShowMentioned, the
      // synthesized string "caroline or change" wouldn't match the text's
      // actual "caroline, or change" (with the comma), so the show appeared
      // to not be mentioned, which triggered the multi-show garbage branch
      // and rejected the review. Every review whose real title contained
      // punctuation the showId didn't carry (commas, apostrophes, "&", etc.)
      // got silently dropped. Measured impact: 13 of 68 orphans unblocked by
      // this one-line fix.
      const realShowTitle = showTitles.get(reviewFile.showId) || undefined;
      const qualityResult: ContentQualityResult = assessTextQuality(reviewFile.fullText, reviewFile.showId, realShowTitle, qualityOptsFor(reviewFile));

      if (qualityResult.quality === 'garbage' && qualityResult.confidence === 'high') {
        // Check if we have good excerpts to fall back to
        const hasGoodExcerpts = EXCERPT_FIELDS.some((field: string) => {
          const val = (reviewFile as any)[field];
          return val && val.length >= 50;
        });

        if (!hasGoodExcerpts) {
          // Skip scoring - content is garbage AND no excerpts to fall back to
          console.log(`SKIPPED (garbage: ${qualityResult.issues[0] || 'invalid content'})`);
          garbageSkipped++;
          garbageSkips.push({
            showId: reviewFile.showId,
            outletId: reviewFile.outletId || '',
            filePath,
            quality: qualityResult.quality,
            confidence: qualityResult.confidence,
            issues: qualityResult.issues,
            skippedAt: new Date().toISOString()
          });
          continue;
        } else {
          // fullText is garbage but we have excerpts - use excerpts for scoring
          console.log(`(using excerpts, fullText garbage) `);
          suspiciousWarnings++;
          // The getScorableText() will return excerpts since fullText will fail quality check
        }
      }

      if (qualityResult.quality === 'suspicious' || qualityResult.quality === 'garbage') {
        // Still score but add warning
        suspiciousWarnings++;
        if (options.verbose) {
          console.log(`(WARNING: ${qualityResult.issues.join(', ')}) `);
        }
      }
    }

    // multiShowTrim describes THIS run's scoring input: cleared here and set
    // again only if a trim below applies (BRO-5261).
    clearMultiShowTrim(reviewFile);

    // Multi-show detection: flag multi-show reviews for trimming, skip only roundup articles
    if (scorableText && reviewFile.showId && !reviewFile.isCombinedReview) {
      const multiShowResult = detectMultiShow(scorableText, reviewFile.showId, reviewFile);

      if (multiShowResult.isMultiShowReview) {
        // Flag the file for future runs
        if (!options.dryRun) {
          const fileData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          fileData.isMultiShowReview = true;
          fileData.multiShowReason = multiShowResult.reason;
          saveReviewFile(filePath, fileData);
        }
        // Trim reviewFile.fullText so the scorer receives only the relevant section
        const showTitle = showTitles.get(reviewFile.showId);
        if (showTitle && reviewFile.fullText) {
          const trimResult = trimMultiShowText(reviewFile.fullText, showTitle, reviewFile.showId, reviewFile);
          if (trimResult.trimmed && !trimResult.trimFailed) {
            applyMultiShowTrim(reviewFile, trimResult);
            console.log(`(multi-show: trimmed ${trimResult.originalLength}→${trimResult.trimmedLength} chars) `);
          } else {
            console.log(`(multi-show: ${multiShowResult.reason}, trim failed — scoring full text) `);
          }
        }
      }
    }

    // For pre-flagged multi-show reviews (from previous runs), trim fullText before scoring
    if (reviewFile.isMultiShowReview && reviewFile.fullText) {
      const showTitle = showTitles.get(reviewFile.showId);
      if (showTitle) {
        const trimResult = trimMultiShowText(reviewFile.fullText, showTitle, reviewFile.showId, reviewFile);
        if (trimResult.trimmed && !trimResult.trimFailed) {
          applyMultiShowTrim(reviewFile, trimResult);
          if (options.verbose) {
            console.log(`  Pre-flagged multi-show: trimmed ${trimResult.originalLength}→${trimResult.trimmedLength} chars`);
          }
        }
      }
    }

    // Phase B-WE ship-check fix P0-1: idempotence guard. When
    // --skip-already-anchored is set, skip any file whose scoreSource is
    // already 'anchored-v6' or 'llm-v6'. Safe re-runs after partial
    // completion (e.g., --max-cost hit) won't double-charge.
    if (skipAlreadyAnchored) {
      const existingSource = (reviewFile as any).scoreSource;
      if (existingSource === 'anchored-v6' || existingSource === 'llm-v6') {
        console.log(`SKIPPED (already ${existingSource})`);
        skipped++;
        continue;
      }
    }

    // BRO-4895: deterministic pre-score guard. A pre-press-night interview/feature
    // (Variety "Rent, Reborn", 2026-10-08) was scored 78 and published as a T1
    // review. Stamp it not_a_review before spending any LLM tokens. Runs for
    // single-model, ensemble and --batch paths alike.
    const interviewSignal = detectPreOpeningInterviewFeature(reviewFile, showFor(reviewFile));
    if (interviewSignal.suspect) {
      console.log(`REJECTED (not_a_review): ${interviewSignal.reason} (${interviewSignal.attributions} named quote attributions)`);
      if (!options.dryRun) {
        const fileData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        fileData.contentTier = 'invalid';
        fileData.rejectedAt = new Date().toISOString();
        fileData.rejectedBy = 'preopening-interview-signal';
        fileData.rejectionReason = 'not_a_review';
        fileData.rejectionReasoning = `Published on/before opening date with ${interviewSignal.attributions} named quote attributions: interview/feature, not a review (BRO-4895)`;
        fileData.rejectionAgreeCount = null;
        saveReviewFile(filePath, fileData, { skipRejectionReasonClear: true });
      }
      skipped++;
      continue;
    }

    // Sample token usage BEFORE the call so we can compute the per-call delta.
    const tokensBefore = (scorer as any).getTokenUsage
      ? JSON.parse(JSON.stringify((scorer as any).getTokenUsage()))
      : null;

    // BATCH: run stage 1 only, queue the item, and move on. The models are
    // called once for the whole run after this loop finishes. Reviews for
    // shows near opening night skip the batch and score now (BRO-5047).
    const { route, countsTowardCap } = routeNewReview({
      batchMode,
      urgent: urgentShowIds.has(reviewFile.showId),
      slotBusy: batchSlotBusy,
      syncFallbackUsed,
    });
    if (route === 'defer') {
      syncFallbackDeferred++;
      continue;
    }
    if (countsTowardCap) syncFallbackUsed++;
    if (route === 'queue') {
      const prepared = (scorer as EnsembleReviewScorer).prepareScoringInput(reviewFile);
      if (!prepared.ok || !prepared.prep) {
        const failure = prepared.failure || { success: false, error: 'prepare_scoring_input_failed' };
        console.log(`FAILED: ${failure.error}`);
        errors++;
        errorDetails.push({
          showId: reviewFile.showId,
          outletId: reviewFile.outletId || '',
          error: failure.error || 'Unknown error'
        });
        // Head-of-line blocking fix (Notion 3ad637c5-416f-8169): --batch mode
        // (the default for scheduled runs) rejects at this pre-submission
        // prepare step and never reaches handleScoringResult, so it needs the
        // same stamp the live-scoring FAILED branch gets.
        maybeStampBlockedRescore(filePath, failure.error, options.dryRun === true);
        continue;
      }
      pendingBatchItems.push({
        filePath,
        showId: reviewFile.showId,
        outletId: reviewFile.outletId || '',
        reviewFile,
        prep: prepared.prep,
        priorEmergencyRetryCount,
      });
      console.log(`QUEUED (batch #${pendingBatchItems.length})`);
      continue;
    }

    // `skipLoopTail` reproduces the `continue` the inline block used to do:
    // rejected / skipped / Haiku-fallback files must NOT reach the budget
    // accounting, the rate-limit sleep, or the checkpoint gate below.
    let skipLoopTail = false;
    try {
      const result = await scorer.scoreReviewFile(reviewFile);
      skipLoopTail = await handleScoringResult(result, filePath, reviewFile, priorEmergencyRetryCount);
    } catch (e: any) {
      console.log(`ERROR: ${e.message}`);
      errors++;
      errorDetails.push({
        showId: reviewFile.showId,
        outletId: reviewFile.outletId || '',
        error: e.message
      });
    }
    // BRO-5047: in a --batch run, these sync calls bill at full rate.
    if (batchMode && tokensBefore && (scorer as any).getTokenUsage) {
      syncUsageInBatchRun = __addUsage(syncUsageInBatchRun, __subtractUsage((scorer as any).getTokenUsage(), tokensBefore));
    }
    if (skipLoopTail) continue;

    // Phase B-WE W1-T5: per-call cost delta + budget cap check.
    if (maxCost > 0 && tokensBefore && (scorer as any).getTokenUsage) {
      const tokensAfter = (scorer as any).getTokenUsage();
      // Compute delta per model. Shapes are { input, output } per model (or
      // null); the claude leg additionally carries prompt-cache counters
      // (cacheWrite/cacheRead) which must ride along or the budget circuit
      // undercounts — input_tokens excludes cached tokens.
      const usageDelta: { claude?: { input: number; output: number; cacheWrite?: number; cacheRead?: number }; openai?: { input: number; output: number }; gemini?: { input: number; output: number }; kimi?: { input: number; output: number } } = {};
      for (const m of ['claude', 'openai', 'gemini', 'kimi'] as const) {
        const after = tokensAfter[m];
        const before = tokensBefore[m];
        if (after && before) {
          usageDelta[m] = {
            input: Math.max(0, after.input - before.input),
            output: Math.max(0, after.output - before.output),
            cacheWrite: Math.max(0, (after.cacheWrite || 0) - (before.cacheWrite || 0)),
            cacheRead: Math.max(0, (after.cacheRead || 0) - (before.cacheRead || 0)),
          };
        } else if (after && !before) {
          usageDelta[m] = { input: after.input, output: after.output, cacheWrite: after.cacheWrite || 0, cacheRead: after.cacheRead || 0 };
        }
      }
      const callCost = __estimateCost(usageDelta, { claudeModelName: options.model, openaiModelName: options.openaiModel });
      budgetUsed += callCost;
      if (budgetUsed >= maxCost) {
        console.log(`\n⛔ Budget cap reached ($${budgetUsed.toFixed(4)} >= $${maxCost.toFixed(2)}). Aborting cleanly after this review.`);
        budgetAborted = true;
        // Force a final checkpoint so we don't lose the just-completed work.
        if (options.checkpointInterval && options.checkpointInterval > 0 && !options.dryRun) {
          writeProgress(processed, finalFiles.length, errors, skipped, startTime);
          gitCheckpoint(processed, finalFiles.length);
        }
        break;
      }
    }

    // Rate limiting
    if (i < finalFiles.length - 1) {
      await new Promise(r => setTimeout(r, options.rateLimitMs));
    }

    // Checkpoint: commit and push progress every N processed reviews
    if (options.checkpointInterval && options.checkpointInterval > 0 && !options.dryRun) {
      if (processed > 0 && processed % options.checkpointInterval === 0) {
        writeProgress(processed, finalFiles.length, errors, skipped, startTime);
        gitCheckpoint(processed, finalFiles.length);
      }
    }
  }

  // ========================================
  // --batch SUBMIT → POLL → MERGE (task #516)
  // ========================================
  if (batchMode && !skipNewWork) {
    if (batchSlotBusy) {
      console.log(`\n📦 Batch slot busy: sent ${syncFallbackUsed} review(s) to synchronous scoring instead of queueing${syncFallbackDeferred ? `; ${syncFallbackDeferred} left for the next run (cap ${SYNC_FALLBACK_MAX_REVIEWS})` : ''}.`);
      if (syncFallbackDeferred) console.log(`::warning::Batch slot busy: ${syncFallbackDeferred} review(s) left unscored past the ${SYNC_FALLBACK_MAX_REVIEWS}-review sync cap.`);
    }
    if (pendingBatchItems.length === 0) {
      console.log(`\n📦 Batch mode: nothing queued — no batch submitted.`);
    } else {
      const cfg = (scorer as EnsembleReviewScorer).getBatchConfig();
      const requests = assembleRequests(pendingBatchItems, {
        geminiEnabled: cfg.geminiEnabled,
        claudeModel: cfg.claudeModel,
        openaiModel: cfg.openaiModel,
        geminiTemperature: cfg.geminiTemperature,
        geminiModel: cfg.geminiModel, // the batch lines' thinking config must match the job's model (BRO-7511)
      });

      // Cost is committed at submission, so print the (batch-discounted)
      // estimate BEFORE spending it — the batch-mode analogue of --max-cost's
      // per-call circuit breaker, which cannot apply here.
      const estUsage = estimateBatchUsage(requests);
      const estCost = __estimateCost(estUsage as any, { claudeModelName: options.model, openaiModelName: options.openaiModel, batch: true });
      const syncCost = __estimateCost(estUsage as any, { claudeModelName: options.model, openaiModelName: options.openaiModel });
      console.log(`\n📦 Submitting batch: ${pendingBatchItems.length} reviews × ${cfg.geminiEnabled ? 3 : 2} vendors`);
      console.log(
        `   Estimated cost (batch-discounted, upper bound): $${estCost.toFixed(4)} — vs $${syncCost.toFixed(4)} synchronous`
      );

      const batchGate = mayStartNewBatch(readBatchState());
      if (options.dryRun) {
        console.log(`   --dry-run: not submitting.\n`);
      } else if (!batchGate.allowed) {
        // BRO-5047: writing a new state here would drop the in-flight batch's
        // vendor IDs, and that paid batch could never be merged.
        // ::warning:: so a run that queued work and scored nothing is visible
        // in the Actions summary instead of reading as a quiet green.
        console.log(`::warning::Batch not submitted: ${batchGate.reason}. ${pendingBatchItems.length} reviews stay unscored for the next run.`);
      } else {
        const ids = await submitBatches(requests, batchKeys, { geminiModel: cfg.geminiModel });
        // All-or-nothing across the ENABLED legs. A partial submit would run
        // the entire night's corpus through a 2-model ensemble off one vendor's
        // transient 429 — a corpus-wide quality change that looks identical to
        // a normal run downstream. In sync mode the same outage degrades a
        // handful of individual reviews; here it degrades everything, so batch
        // holds itself to a stricter bar and lets the next run retry.
        const expectedVendors = ['claude', 'openai', ...(cfg.geminiEnabled ? ['gemini'] : [])];
        const acceptedVendors = [
          ids.claudeBatchId ? 'claude' : null,
          ids.openaiBatchId ? 'openai' : null,
          ids.geminiBatchId ? 'gemini' : null,
        ].filter(Boolean) as string[];
        const missing = expectedVendors.filter(v => !acceptedVendors.includes(v));
        if (missing.length > 0) {
          console.log(`   ⛔ Only ${acceptedVendors.length}/${expectedVendors.length} vendors accepted (missing: ${missing.join(', ')}).`);
          console.log(`      Abandoning this batch rather than scoring the whole corpus on a degraded ensemble.`);
          console.log(`      The ${acceptedVendors.length} accepted batch(es) will expire unused; these reviews stay unscored for the next run.`);
          process.exitCode = 2;
        } else {
          const state = buildBatchState(
            pendingBatchItems,
            ids,
            { claudeModel: cfg.claudeModel, openaiModel: cfg.openaiModel, geminiModel: cfg.geminiEnabled ? cfg.geminiModel : undefined },
            new Date().toISOString(),
            PROJECT_ROOT
          );
          // Persist + push the IDs BEFORE polling: if the runner is cancelled
          // mid-poll (GitHub job timeout, cascade cancel), the next scheduled
          // run resumes this batch instead of paying for it a second time.
          writeBatchState(state);
          gitCheckpoint(processed, finalFiles.length);

          const poll = await pollUntilTerminal(state, batchKeys, { budgetMinutes: batchPollMinutes });
          if (poll.ready) {
            if (poll.forced) console.log(`   ⚠️ Forced merge: ${poll.reason}`);
            const outcome = await processBatchResults(state, pendingBatchItems);
            if (outcome.merged) {
              writeBatchState(null);
              console.log(`\n   ✓ Batch merged — ${outcome.written.size} file(s) written`);
            } else {
              console.log(`\n   ⏸️  Merge refused — state kept; the next scheduled run retries the fetch.`);
            }
          } else {
            console.log(`\n   ⏳ Batch still in flight (${poll.reason}).`);
            console.log(`      State persisted to scoring-progress.json — the next scheduled run resumes polling.`);
          }
        }
      }
    }
  }

  // Compute global counts across ALL review files (not just this batch)
  // This is the authoritative count that gets committed to the public repo.
  const globalCounts = { totalReviewFiles: 0, totalScored: 0, totalUnscored: 0, totalSkipped: 0 };
  for (const f of everyFile) { // every file, including shows the lane holds this run
    globalCounts.totalReviewFiles++;
    const d = f.data as any;
    if (d.wrongShow || d.wrongProduction || d.contentTier === 'invalid') {
      globalCounts.totalSkipped++;
    } else if (d.llmScore) {
      globalCounts.totalScored++;
    } else {
      globalCounts.totalUnscored++;
    }
  }

  // Write final progress with global counts
  writeProgress(processed, finalFiles.length, errors, skipped, startTime, globalCounts);

  // Summary
  const completedAt = new Date().toISOString();
  const tokenUsage = scorer.getTokenUsage();

  console.log('\n========================================');
  console.log(`Processed: ${processed}`);
  console.log(`Skipped: ${skipped}`);
  console.log(`Garbage skipped: ${garbageSkipped}`);
  console.log(`Suspicious warnings: ${suspiciousWarnings}`);
  console.log(`Errors: ${errors}`);

  // Estimated USD cost for this run — set in either branch below, persisted
  // onto the run summary and checked against the cost-breach alarm (BRO-3381).
  let costUsd = 0;

  // Handle both single and ensemble scorer token usage
  if ('claude' in tokenUsage) {
    // Ensemble scorer
    const ensembleUsage = tokenUsage as { claude: { input: number; output: number; cacheWrite: number; cacheRead: number }; openai: { input: number; output: number }; gemini: { input: number; output: number } | null; kimi: { input: number; output: number } | null; total: number };
    const cw = ensembleUsage.claude.cacheWrite || 0;
    const cr = ensembleUsage.claude.cacheRead || 0;
    console.log(`Claude tokens: ${(ensembleUsage.claude.input + ensembleUsage.claude.output + cw + cr).toLocaleString()} (in: ${ensembleUsage.claude.input.toLocaleString()}, out: ${ensembleUsage.claude.output.toLocaleString()}, cache-write: ${cw.toLocaleString()}, cache-read: ${cr.toLocaleString()})`);
    if (cw + cr + ensembleUsage.claude.input > 0) {
      // Hit rate over prompt tokens — the metric Anthropic's billing email measures.
      const hitRate = (cr / (cr + cw + ensembleUsage.claude.input)) * 100;
      console.log(`Claude cache hit rate: ${hitRate.toFixed(1)}%`);
    }
    console.log(`OpenAI tokens: ${(ensembleUsage.openai.input + ensembleUsage.openai.output).toLocaleString()} (in: ${ensembleUsage.openai.input.toLocaleString()}, out: ${ensembleUsage.openai.output.toLocaleString()})`);
    if (ensembleUsage.gemini) {
      console.log(`Gemini tokens: ${(ensembleUsage.gemini.input + ensembleUsage.gemini.output).toLocaleString()} (in: ${ensembleUsage.gemini.input.toLocaleString()}, out: ${ensembleUsage.gemini.output.toLocaleString()})`);
    }
    if (ensembleUsage.kimi) {
      console.log(`Kimi tokens: ${(ensembleUsage.kimi.input + ensembleUsage.kimi.output).toLocaleString()} (in: ${ensembleUsage.kimi.input.toLocaleString()}, out: ${ensembleUsage.kimi.output.toLocaleString()})`);
    }

    // Estimate cost via cost.ts (single source of pricing coefficients —
    // includes prompt-cache write/read pricing on the claude leg).
    const { costBreakdown: __costBreakdown, mixedCostBreakdown: __mixedCostBreakdown } = require('./cost');
    const usageForCost = {
      claude: ensembleUsage.claude,
      openai: ensembleUsage.openai,
      gemini: ensembleUsage.gemini || undefined,
      kimi: ensembleUsage.kimi || undefined,
    };
    // BRO-5047: a batch run's urgent reviews were scored synchronously, at full rate.
    const breakdown = batchMode
      ? __mixedCostBreakdown(usageForCost, syncUsageInBatchRun, { claudeModelName: options.model, openaiModelName: options.openaiModel })
      : __costBreakdown(usageForCost, { claudeModelName: options.model, openaiModelName: options.openaiModel, batch: false });
    const costParts = [`Claude: $${breakdown.claude.toFixed(4)}`, `OpenAI: $${breakdown.openai.toFixed(4)}`];
    if (ensembleUsage.gemini) costParts.push(`Gemini: $${breakdown.gemini.toFixed(4)}`);
    if (ensembleUsage.kimi) costParts.push(`Kimi: $${breakdown.kimi.toFixed(4)}`);
    // batch:true applies BATCH_DISCOUNT_MULTIPLIER to the claude/openai/gemini
    // legs, so the printed figure is what the vendors actually bill for a
    // --batch run rather than the sync-rate equivalent.
    console.log(`Estimated cost${batchMode ? (syncUsageInBatchRun ? ' (batch-discounted share + full-price sync share)' : ' (batch-discounted)') : ''}: $${breakdown.total.toFixed(4)} (${costParts.join(', ')})`);
    costUsd = breakdown.total;
  } else {
    // Single scorer
    const singleUsage = tokenUsage as { input: number; output: number; total: number };
    console.log(`Tokens used: ${singleUsage.total.toLocaleString()} (input: ${singleUsage.input.toLocaleString()}, output: ${singleUsage.output.toLocaleString()})`);

    // Estimate cost
    const inputCostPer1M = options.model.includes('haiku') ? 1.00 : 3.00;
    const outputCostPer1M = options.model.includes('haiku') ? 5.00 : 15.00;
    const estimatedCost = (singleUsage.input / 1_000_000) * inputCostPer1M +
                          (singleUsage.output / 1_000_000) * outputCostPer1M;
    console.log(`Estimated cost: $${estimatedCost.toFixed(4)}`);
    costUsd = estimatedCost;
  }

  // Save run summary
  if (!options.dryRun) {
    // Normalize token usage for summary
    const normalizedTokenUsage = 'claude' in tokenUsage
      ? {
          input: (tokenUsage as any).claude.input + (tokenUsage as any).openai.input,
          output: (tokenUsage as any).claude.output + (tokenUsage as any).openai.output,
          cacheRead: (tokenUsage as any).claude.cacheRead || 0,
          cacheWrite: (tokenUsage as any).claude.cacheWrite || 0,
          total: (tokenUsage as any).total
        }
      : tokenUsage as { input: number; output: number; total: number };

    const summary: PipelineRunSummary = {
      startedAt,
      completedAt,
      totalReviews: allFiles.length,
      processed,
      firstScored,
      skipped: allFiles.length - validFiles.length,
      errors,
      tokensUsed: normalizedTokenUsage,
      costUsd,
      runId: process.env.GITHUB_RUN_ID || null,
      source: 'index',
      errorDetails
    };

    // Run calibration if requested
    if (options.runCalibration) {
      summary.calibration = runCalibration(options.verbose);
    }

    // Run validation if requested
    if (options.runValidation) {
      summary.validation = runValidation(options.verbose);
    }

    const runsAfterSave = saveRunSummary(summary);
    console.log(`\nRun summary saved to: ${RUNS_LOG_PATH}`);
    const { reportRollingCostAlerts, reportRunCostBreach } = require('../lib/llm-scoring-cost-recording');
    await reportRollingCostAlerts(runsAfterSave);

    // BRO-3381 — alarm (never abort) when this GitHub Actions run's cumulative
    // LLM scoring spend crosses the configured line. Summed by runId because a
    // scheduled workflow invokes index.ts more than once under one run id.
    await reportRunCostBreach(runsAfterSave, { runId: summary.runId, logPrefix: '[llm-scoring]' });

    // Save garbage skips if any
    if (garbageSkips.length > 0) {
      let existingSkips: GarbageSkipEntry[] = [];
      if (fs.existsSync(GARBAGE_SKIPS_PATH)) {
        try {
          existingSkips = JSON.parse(fs.readFileSync(GARBAGE_SKIPS_PATH, 'utf-8'));
        } catch {
          existingSkips = [];
        }
      }
      // Append new skips, keeping last 500
      const allSkips = [...existingSkips, ...garbageSkips].slice(-500);
      fs.writeFileSync(GARBAGE_SKIPS_PATH, JSON.stringify(allSkips, null, 2) + '\n');
      console.log(`Garbage skips saved to: ${GARBAGE_SKIPS_PATH} (${garbageSkips.length} new, ${allSkips.length} total)`);
    }
  } else {
    // Still run calibration/validation if requested
    if (options.runCalibration) {
      runCalibration(true);
    }
    if (options.runValidation) {
      runValidation(true);
    }
  }

  // Phase B-WE ship-check fix P1-4: surface budget-abort via exit code so
  // CI / parent scripts can detect a cap-hit without parsing logs.
  if (budgetAborted) {
    console.log(`\n⚠️  Budget cap was reached during this run. Exit code 2.`);
    process.exitCode = 2;
  }
}

// ========================================
// HELP
// ========================================

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`
LLM Review Scoring Pipeline

Usage:
  ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts [options]

Options:
  --show=<slug>         Process only one show
  --all                 Process all shows (default if no --show)
  --unscored-only       Only score reviews without existing LLM scores (default)
  --rescore             Re-score even if already scored
  --needs-rescore       Only score reviews flagged with needsRescore=true
  --retry-emergency     Retry stuck singleModelEmergency reviews once (one-shot per file)
  --outdated            Re-score reviews with promptVersion older than current
  --force-full-run      Skip A/B distribution check (required for rescore >100 reviews)
  --ensemble-source=X   Only rescore reviews with this ensembleSource (e.g. two-model-fallback)
  --shard=N             Shard index (0-based) for parallel runs
  --total-shards=N      Total number of parallel shards
  --dry-run             Don't save results, just print what would happen
  --verbose             Detailed logging
  --limit=N             Only process N reviews
  --time-budget-min=N   Stop starting new reviews after N minutes (default: off)
  --calibrate           Run calibration analysis after scoring
  --validate            Run aggregator validation after scoring
  --calibrate-only      Only run calibration (no scoring)
  --validate-only       Only run validation (no scoring)
  --ensemble-calibrate  Only run ensemble calibration (analyzes per-model performance)
  --model=<model>       Claude model: sonnet (default) or haiku
  --ensemble            Use ensemble mode (Claude + GPT-4o-mini for triangulation)
  --batch               Score via the vendor Batch APIs (50% cheaper, submit→poll→merge).
                        Requires --ensemble; refuses to run with Kimi enabled.
                        In-flight batches resume from scoring-progress.json.
  --batch-poll-minutes=N  Wall-clock budget for polling a batch this run (default: 20)
  --ground-truth        Run ground truth calibration against numeric ratings
  --rate-limit=N        Delay between API calls in ms (default: 100)

Examples:
  # Score all unscored reviews for one show
  ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --show=cabaret-2024

  # Score with ensemble mode (Claude + OpenAI)
  ANTHROPIC_API_KEY=sk-... OPENAI_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --ensemble --limit=10

  # Score all shows with calibration and validation
  ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --all --calibrate --validate

  # Dry run with verbose output
  ANTHROPIC_API_KEY=sk-... npx ts-node scripts/llm-scoring/index.ts --dry-run --verbose --limit=5

  # Run ground truth calibration
  npx ts-node scripts/llm-scoring/index.ts --ground-truth

  # Just run calibration analysis
  npx ts-node scripts/llm-scoring/index.ts --calibrate-only

  # Just run aggregator validation
  npx ts-node scripts/llm-scoring/index.ts --validate-only
`);
  process.exit(0);
}

// Run
main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
