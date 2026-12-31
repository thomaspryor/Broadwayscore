#!/usr/bin/env node
/**
 * check-provider-spend.js — daily billing-API reconciliation (Scraping Cost
 * System v2, Sprint 0; plan: claude-outputs/scraping-cost-system-v2-plan.md).
 *
 * Reads yesterday-agnostic ground truth from each provider's billing API,
 * appends one record per UTC day to data/audit/provider-spend-daily.jsonl
 * (idempotent: re-running a day replaces that day's record), and writes
 * data/audit/provider-spend-snapshot.json for the morning digest
 * (digest-snapshots.js registry). Breaches route through owner-alert-router.
 *
 * FAIL-CLOSED: an unreachable billing API records status 'unknown' for that
 * provider — the day cannot count toward the 7-day verification streak and
 * the digest says "could not measure", never "within budget". Exit code stays
 * 0 for unknown providers (observability must not kill the carrier workflow);
 * only a programming error exits non-zero.
 *
 * Runs in data-health-check.yml (daily 02:15 UTC, has all provider secrets,
 * commits data/audit). CLI: --dry-run (no writes, no alerts), --day=YYYY-MM-DD.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const {
  fetchBdZoneCostDay, fetchBbUsageForDay, fetchSbUsage, fetchSdAccount,
} = require('./lib/provider-billing');
const {
  computeDayRecord, budgetBreaches, llmScoringBreach, computeStreak, renderSnapshot, utcYesterday, rebuildDailyAggregate,
  ledgerFreshnessHours, missingLedgerDays, STALE_HOURS_THRESHOLD, CONTINUITY_WINDOW_DAYS,
  attributionGaps, attributionWindowVerdict, latencyByProvider, ledgerWriteMode,
} = require('./lib/provider-spend-core');
const {
  countCallsByProvider, topCallers, creditsByProvider, topCallersByCredits,
  computeAttributedPct, CREDIT_BILLED_PROVIDERS, BILLING_COUNT_FIELD, LEDGER_PATH: CALL_LEDGER_PATH,
} = require('./lib/provider-telemetry');

const REPO = path.join(__dirname, '..');
const LEDGER = path.join(REPO, 'data', 'audit', 'provider-spend-daily.jsonl');
const SNAPSHOT = path.join(REPO, 'data', 'audit', 'provider-spend-snapshot.json');
const THRESHOLDS_PATH = path.join(REPO, 'scripts', 'config', 'provider-spend-thresholds.json');
// BRO-3349: these four moved to lib/provider-spend-core.js (imported above)
// so scripts/health-check.js's "Data quality: provider spend ledger" row can
// share the SAME freshness predicate instead of re-deriving it. They are
// re-exported below unchanged, so every existing caller/test of this script's
// module surface keeps working. Why the move rather than health-check.js
// requiring this file directly: this file is a CLI with top-level side
// effects (hasHelpFlag/process.exit, argv-derived DAY), and provider-spend-
// core.js is the file whose own docstring already claims ownership of "pure
// decision functions" for this subsystem.
// S0-T6: durable daily rollup of the per-call ledger. The raw ledger
// (CALL_LEDGER_PATH, provider-telemetry.js) rotates at MAX_LEDGER_LINES (always
// keeping every row since 00:00Z two days back, BRO-4936), so it cannot answer a
// 7-day attribution question by itself. This file is NEVER rotated; each
// day's rows are written once and, on re-run, idempotently replaced (same
// pattern as LEDGER above).
const DAILY_AGG = path.join(REPO, 'data', 'audit', 'scraper-spend-daily-agg.jsonl');

if (require.main === module && hasHelpFlag(process.argv)) {
  console.log('Usage: node scripts/check-provider-spend.js [--dry-run] [--write-local] [--day=YYYY-MM-DD]\n'
    + 'Daily scraping-spend reconciliation against provider billing APIs.\n'
    + 'Default day is YESTERDAY (UTC) — the last COMPLETE day. Reconciling the\n'
    + 'in-progress day would permanently record a few-hours-old partial figure.\n'
    + 'Writes data/audit/provider-spend-daily.jsonl + provider-spend-snapshot.json\n'
    + '+ scraper-spend-daily-agg.jsonl ONLY in GitHub Actions. Outside CI it is\n'
    + 'read-only (as --dry-run) unless --write-local is passed (BRO-8758: a local\n'
    + 'write blocks every Mac launchd job\'s code sync). A --write-local result is\n'
    + 'discarded by the next sync once CI moves the file; commit it first to keep it.');
  process.exit(0);
}

// BRO-8758: outside GitHub Actions this is read-only unless --write-local.
const WRITE_MODE = ledgerWriteMode({ argv: process.argv, env: process.env });
const DRY_RUN = !WRITE_MODE.write;
const dayArg = (process.argv.find((a) => a.startsWith('--day=')) || '').slice(6);
const DAY = /^\d{4}-\d{2}-\d{2}$/.test(dayArg) ? dayArg : utcYesterday();

function readLedger() {
  let lines;
  try { lines = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean); }
  catch { return []; }
  const records = [];
  for (const line of lines) {
    try { records.push(JSON.parse(line)); }
    catch { /* a corrupt line loses one day, never the run */ }
  }
  return records.sort((a, b) => (a.day < b.day ? -1 : 1));
}

// The per-call attribution ledger (scripts/lib/provider-telemetry.js, task
// #752) — separate file from the billing ledger above. Same
// corrupt-line-tolerant read; a bad row loses one call record, never the run.
// BRO-8511: exact duplicate lines are one call. A Mac row can reach origin
// twice (scraper-spend-local-flush.js plus a sync-audit-checkout.sh recovery
// push of the same working-tree ledger); counting it twice would overstate
// attribution and hide a real gap. Same identity trimLedgerLines uses.
function readCallLedger(ledgerPath = CALL_LEDGER_PATH) {
  let lines;
  try { lines = [...new Set(fs.readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean))]; }
  catch { return []; }
  const records = [];
  for (const line of lines) {
    try { records.push(JSON.parse(line)); }
    catch { /* skip corrupt line */ }
  }
  return records;
}

// Same corrupt-line-tolerant read as the ledgers above; a bad row loses one
// aggregate record, never the run.
function readDailyAgg() {
  let lines;
  try { lines = fs.readFileSync(DAILY_AGG, 'utf8').split('\n').filter(Boolean); }
  catch { return []; }
  const records = [];
  for (const line of lines) {
    try { records.push(JSON.parse(line)); }
    catch { /* skip corrupt line */ }
  }
  return records;
}

async function main() {
  let thresholds;
  try {
    thresholds = JSON.parse(fs.readFileSync(THRESHOLDS_PATH, 'utf8'));
  } catch (err) {
    // A broken thresholds file must be loud, not a silent green: crash with
    // ::error:: — the stale snapshot then trips the digest 36h staleness banner.
    throw new Error(`thresholds config unreadable at ${THRESHOLDS_PATH}: ${err.message}`);
  }
  const ledger = readLedger();
  const prev = [...ledger].reverse().find((r) => r.day < DAY) || null;

  // BRO-3227: check the ledger AS COMMITTED (before this run adds anything)
  // — this run's own write always looks fresh by construction, so freshness/
  // continuity only means something measured against what survived to disk.
  const now = new Date();
  // Also check scoring across GitHub runs, even if today's scoring queue is empty.
  const {
    DEFAULT_RUNS_LOG_PATH, reportRollingCostAlerts, sumCostUsdForUtcDay, llmScoringDay,
  } = require('./lib/llm-scoring-cost-recording');
  // BRO-7576: DAY's whole-UTC-day LLM scoring cost, recorded on the day record
  // below; the daily spend condition is judged on its 7-day average here.
  let llmDay = { covered: false };
  let scoringRuns = null;
  try {
    scoringRuns = JSON.parse(fs.readFileSync(DEFAULT_RUNS_LOG_PATH, 'utf8'));
    await reportRollingCostAlerts(scoringRuns, { now, dryRun: DRY_RUN });
    llmDay = sumCostUsdForUtcDay(scoringRuns, DAY, { now });
  } catch (err) {
    console.warn(`[llm-scoring] rolling spend check unavailable (non-fatal): ${err.message}`);
  }
  const freshnessHours = ledgerFreshnessHours(ledger, now);
  const missingDays = missingLedgerDays(ledger, now, CONTINUITY_WINDOW_DAYS);
  const ledgerUnhealthy = freshnessHours > STALE_HOURS_THRESHOLD || missingDays.length > 0;
  if (ledgerUnhealthy) {
    const parts = [];
    if (freshnessHours > STALE_HOURS_THRESHOLD) {
      const ageText = Number.isFinite(freshnessHours) ? `${freshnessHours.toFixed(1)}h` : 'no entries ever recorded';
      parts.push(`most recent entry was ${ageText} old before this run (> ${STALE_HOURS_THRESHOLD}h threshold)`);
    }
    if (missingDays.length) parts.push(`missing day(s) in the trailing ${CONTINUITY_WINDOW_DAYS}: ${missingDays.join(', ')}`);
    console.error(`::error::provider-spend-daily.jsonl is stale/discontinuous — ${parts.join('; ')}. Continuing so today's (${DAY}) entry can still land.`);
  }

  const zone = process.env.BRIGHTDATA_ZONE || 'web_unlocker2';
  const [bbUsage, bdSerp, bdUnlocker, sb, sd] = await Promise.all([
    fetchBbUsageForDay(process.env.BROWSERBASE_API_KEY, process.env.BROWSERBASE_PROJECT_ID, DAY),
    fetchBdZoneCostDay('serp_api1', DAY, process.env.BRIGHTDATA_TOKEN),
    fetchBdZoneCostDay(zone, DAY, process.env.BRIGHTDATA_TOKEN),
    fetchSbUsage(require('./lib/sb-switch').usageMeterKey()), // BRO-8330/9399: free usage meter stays live while spending is permanently off
    fetchSdAccount(process.env.SCRAPINGDOG_API_KEY),
  ]);

  const record = computeDayRecord({
    day: DAY,
    bb: bbUsage,
    bd: bdSerp == null || bdUnlocker == null ? null : { serp: bdSerp, unlocker: bdUnlocker },
    sb,
    sd,
    prev,
    readAt: new Date().toISOString(),
  });

  // attributedPct (task #752): compare the call-level ledger against the
  // billing-API totals just fetched. This is what converts "we believe we
  // capture all scraping spend" into a number that fails loudly when it's
  // wrong — the exact gap that let the Aug 1 Browserbase rebound go unnamed.
  const callLedger = readCallLedger();
  const latency = latencyByProvider(callLedger, DAY);
  console.log(`[provider-spend] ${DAY}: latency by provider and function (nearest-rank, ms):`);
  if (!latency.length) console.log('  No timed calls available for this day.');
  for (const row of latency) console.log(`  ${row.provider} / ${row.fn}: n=${row.count} p50=${row.p50}ms p90=${row.p90}ms`);
  const ledgerCounts = countCallsByProvider(callLedger, DAY);
  // ScrapingBee/Scrapingdog "dayCredits" is the counter delta since the
  // previous record's reading, not the UTC day. Sum ledger credits over that
  // same window once the previous record carries its reading time; comparing
  // a ~13:00->13:00 billed window to a 00:00->24:00 ledger day put
  // Scrapingdog at 13% on 2026-09-28 when the matching window was ~81%.
  record.capturedAt = now.toISOString();
  const creditScope = prev && prev.capturedAt && prev.capturedAt < record.capturedAt
    ? { from: prev.capturedAt, to: record.capturedAt }
    : DAY;
  const ledgerCredits = creditsByProvider(callLedger, creditScope);
  const attributedPct = computeAttributedPct(ledgerCounts, record.providers, ledgerCredits);
  record.attributedPct = attributedPct;
  // Not under record.providers: those are billing-API readings with their own
  // measurability/streak rules. Uncovered = could not measure, never $0.
  // A re-run (--day=, or a second run the same day) that can no longer see the
  // whole day keeps the figure an earlier run measured instead of erasing it.
  const earlierLlm = ledger.find((r) => r.day === DAY)?.llmScoring;
  record.llmScoring = llmDay.covered
    ? llmScoringDay(llmDay, earlierLlm)
    : (earlierLlm?.status === 'ok' ? earlierLlm : { status: 'unknown' });
  // Billed-unit denominator per provider — reuses provider-telemetry.js's
  // BILLING_COUNT_FIELD directly (not a re-typed copy) so this can't drift
  // from computeAttributedPct's own denominator if the mapping ever changes.
  const attribution = {};
  for (const provider of Object.keys(attributedPct)) {
    if (attributedPct[provider] == null) continue;
    const isCreditBased = CREDIT_BILLED_PROVIDERS.has(provider);
    const top = isCreditBased
      ? topCallersByCredits(callLedger, creditScope, provider, 5).map((t) => ({ script: t.script, amount: t.credits }))
      : topCallers(callLedger, DAY, provider, 5).map((t) => ({ script: t.script, amount: t.count }));
    const billingUnit = BILLING_COUNT_FIELD[provider](record.providers[provider] || {});
    const topSum = top.reduce((s, t) => s + t.amount, 0);
    const topCoveragePct = billingUnit ? Math.min(1, topSum / billingUnit) : (billingUnit === 0 ? 1 : null);
    attribution[provider] = {
      pct: attributedPct[provider], top, unit: isCreditBased ? 'credits' : 'calls', topCoveragePct,
    };
  }

  const series = [...ledger.filter((r) => r.day !== DAY), record];
  const breaches = budgetBreaches(record, thresholds, series);
  const streak = computeStreak(series, thresholds);
  const snapshot = renderSnapshot({
    record, streak, breaches, generatedAt: new Date().toISOString(), attribution,
    attributionCoverageMin: thresholds.attributionCoverageMin ?? 0.8,
  });

  // BRO-5043: LLM API (Gemini + OpenAI) spend line for the morning digest.
  // Record only, and never allowed to break the scraper-spend snapshot.
  try {
    const llm = require('./lib/llm-usage-summary');
    const title = llm.digestTitle(llm.readRows(), DAY);
    if (title) snapshot.items.push({ title });
  } catch (err) {
    console.log(`::warning::LLM spend digest line skipped: ${err.message}`);
  }

  console.log(`[provider-spend] ${DAY}: ${snapshot.bannerText}`);
  for (const item of snapshot.items) console.log(`  ${item.title}`);

  // S0-T6: roll today's per-call ledger into the durable daily aggregate
  // BEFORE the raw ledger rotates it away. Idempotent by day, same as LEDGER.
  const existingAgg = readDailyAgg();
  const aggSeries = rebuildDailyAggregate(existingAgg, callLedger, DAY);
  if (aggSeries === null) {
    console.warn(`::warning::[provider-spend] ${DAY}: raw ledger does not cover ${DAY} 00:00Z; keeping existing daily aggregate rows unchanged and skipping aggregate rewrite.`);
  } else {
    const todaysAggRows = aggSeries.filter((r) => r.day === DAY);
    console.log(`[provider-spend] ${DAY}: daily aggregate: ${todaysAggRows.length} (provider,workflow,script,fn) row(s)`);
    for (const row of todaysAggRows.slice(0, 5)) {
      console.log(`  ${row.provider} ${row.credits}cr / ${row.calls} calls: ${row.script} (${row.fn}, workflow=${row.workflow || 'none'})`);
    }
  }

  // BRO-4215: computed before the dry-run return so --dry-run shows them.
  const attributionAlertProviders = thresholds.attributionAlertProviders || ['scrapingbee', 'scrapingdog', 'brightdata'];
  const attributionAlertMin = thresholds.attributionAlertMin ?? 0.8;
  const gaps = attributionGaps(series, {
    min: attributionAlertMin,
    days: thresholds.attributionAlertDays ?? 2,
    providers: attributionAlertProviders,
    floors: thresholds.attributionAlertMinUnexplained || {},
  });
  for (const gap of gaps) {
    console.log(`[provider-spend] ${DAY}: attribution gap — ${gap.provider} ${gap.pcts.map((p) => `${Math.round(p * 100)}%`).join(', ')} (< ${Math.round(attributionAlertMin * 100)}%)`);
  }

  let expiringAllowances = [];
  try { expiringAllowances = require('./lib/browserbase-caps').expiringCallerAllowances(); } catch (err) { console.log(`::warning::Browserbase allowance expiry check failed: ${err.message}`); }
  for (const a of expiringAllowances) {
    console.log(`[provider-spend] Browserbase allowance for ${a.caller} ${a.expired ? 'ended' : `ends in ${a.daysLeft} day(s)`} (${a.until})`);
  }

  // Summaries can land in the run log after the morning job measured a day
  // (a batch still running at 00:00Z, a delayed push), so re-measure the day
  // before DAY and correct it when the log now covers it.
  if (Array.isArray(scoringRuns)) {
    const dayBefore = new Date(Date.parse(`${DAY}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    const prevRec = series.find((r) => r.day === dayBefore);
    const re = prevRec ? sumCostUsdForUtcDay(scoringRuns, dayBefore, { now }) : null;
    if (re?.covered) prevRec.llmScoring = llmScoringDay(re, prevRec.llmScoring);
  }
  const llmVerdict = llmScoringBreach(record, series, thresholds.llmScoringDailyUsd);
  console.log(`[provider-spend] ${DAY}: LLM scoring ${record.llmScoring.status === 'ok'
    ? `$${record.llmScoring.cost} (${record.llmScoring.runs} run summaries)` : 'could not measure (run log does not cover the day)'}${llmVerdict
    ? `; ${llmVerdict.days}-day average $${llmVerdict.avg} without first scores vs $${llmVerdict.threshold} line, $${llmVerdict.avgTotal} in all: ${llmVerdict.breached ? 'OVER' : 'ok'}` : ''}`);

  // BRO-8116: reviewer (session LLM) spend, fed by readRows() so the tracked and home ledgers count once.
  let sessionVerdict = null;
  try {
    sessionVerdict = require('./lib/provider-spend-core').llmSessionBreach(
      require('./lib/llm-usage-summary').readRows(), DAY, thresholds.llmSessionDailyUsd);
  } catch (err) {
    console.log(`::warning::session LLM spend check skipped: ${err.message}`);
  }
  if (sessionVerdict) {
    console.log(`[provider-spend] ${DAY}: session LLM (reviewer) spend ${Object.entries(sessionVerdict.perDay).map(([d, v]) => `${d} $${v}`).join(', ')} vs $${sessionVerdict.threshold} line: ${sessionVerdict.breached ? 'OVER' : 'ok'}${sessionVerdict.unpriced ? ` (${sessionVerdict.unpriced} unpriced row(s) not counted)` : ''}`);
  }

  if (DRY_RUN) {
    console.log(WRITE_MODE.reason === 'local-read-only'
      ? '[provider-spend] not in GitHub Actions: read-only, no writes, no alerts (pass --write-local to write data/audit; BRO-8758)'
      : '[provider-spend] --dry-run: no writes, no alerts');
    return;
  }

  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.writeFileSync(LEDGER, series.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 2) + '\n');
  if (aggSeries !== null) {
    fs.writeFileSync(DAILY_AGG, aggSeries.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }

  if (breaches.overspend.length || breaches.unmeasured.length) {
    const { routeAlert } = require('./lib/owner-alert-router');
    const over = breaches.overspend.length > 0;
    await routeAlert({
      conditionKey: `provider-spend:${over ? 'overspend' : 'unmeasured'}`,
      // Stable title (BRO-232 S4 — breach detail lives in description/
      // decisionPrompt): headStandsAlone requires decisionPrompt's clipped
      // head to name the title verbatim (owner-alert-router.js), so a
      // per-day-varying provider/amount list in the title would make that
      // match unreliable. Mirrors check-linear-cap.js's decision:true row.
      title: over ? 'Scraping spend over budget' : 'Scraping spend unmeasurable',
      description: over
        ? `Day ${DAY}. Over budget: ${breaches.overspend.join('; ')}. ${snapshot.items.map((i) => i.title).join(' · ')}. Verification streak reset to ${streak}.`
        : `Day ${DAY}. Unmeasurable: ${breaches.unmeasured.join(', ')}. ${snapshot.items.map((i) => i.title).join(' · ')}. Verification streak reset to ${streak}.`,
      hint: over
        ? 'Attribute via data/audit/provider-spend-daily.jsonl trend + the Monday cost report top-consumer table; the v2 plan file lists the demand levers.'
        : 'Billing API unreachable — check the provider key/status in check-secrets-health before trusting any green day.',
      severity: over ? 'error' : 'warn',
      disposition: 'digest',
      cooldownHours: 20,
      // Genuine judgment call (BRO-232 S4, the "credit burn" example from
      // task #1184's follow-up plan): raise the budget or cut usage is an
      // owner policy decision, not something a dispatched fix session can
      // resolve — a "BSC Daily: Scraping spend over budget" P1 card can
      // never mechanically satisfy its own verify command. The unmeasurable
      // branch stays a normal auto-fix candidate (its hint is literally
      // "check the provider key/status" — a real technical investigation).
      ...(over ? {
        decision: true, // person-hold-ok: buying credits or raising the scraping budget is a money decision
        decisionPrompt: `Scraping spend over budget: ${breaches.overspend.join('; ')}. Should I buy more credits (or raise the Bright Data line), or do you want scraping volume cut to stay within it?`,
      } : {}),
    });
  }

  // BRO-7576: LLM scoring spend, on the 7-day average of whole UTC days. This
  // is the only place the condition is raised or resolved (the scoring writers
  // used to flip it on a rolling 24h total, 15 times in 51 days). Same owner
  // judgment call as the scraping overspend above (raise the line or cut
  // scoring volume), so decision:true keeps digest-autofix from filing it as a
  // fix card (BRO-6062/6317 were such cards, closed when the window aged out).
  // An unmeasured day (llmVerdict null) neither alarms nor clears.
  try {
    const { DAILY_COST_CONDITION_KEY } = require('./lib/llm-scoring-cost-recording');
    const router = require('./lib/owner-alert-router');
    if (llmVerdict?.breached) {
      const title = 'LLM scoring daily spend over budget';
      const spent = llmVerdict.reason === 'total'
        ? `averaging $${llmVerdict.avgTotal}/day in all over the last ${llmVerdict.days} measured days, more than ${llmVerdict.totalFactor} times the $${llmVerdict.threshold} llmScoringDailyUsd line`
        : `averaging $${llmVerdict.avg}/day on re-scoring over the last ${llmVerdict.days} measured days, above the $${llmVerdict.threshold} llmScoringDailyUsd line`;
      await router.routeAlert({
        conditionKey: DAILY_COST_CONDITION_KEY,
        title,
        description: `${title}: ${spent}. ${DAY}: $${llmVerdict.today}, of which $${llmVerdict.todayFirst} for first scores.`,
        hint: 'Per-day totals: llmScoring.cost in data/audit/provider-spend-daily.jsonl. Per-run detail: data/llm-scoring-runs.json (source, processed, costUsd). Loops are alarmed separately (llm-scoring:cost-repeat-signature, llm-scoring:cost-breach).',
        severity: 'warning',
        disposition: 'digest',
        cooldownHours: 20,
        decision: true, // person-hold-ok: raising the scoring budget is a money decision
        // Never offers fewer first scores: every new review gets scored (owner rule).
        decisionPrompt: `${title}: ${spent}. ${llmVerdict.reason === 'total' ? 'Raise the line for a large import, or stop to find what is being scored so much?' : 'Raise the line, or re-score old reviews less often?'} New reviews keep being scored either way.`,
      });
    } else if (llmVerdict) {
      router.resolveCondition(DAILY_COST_CONDITION_KEY, {
        reason: `LLM scoring averaged $${llmVerdict.avg}/day beyond first scores ($${llmVerdict.avgTotal} in all) over ${llmVerdict.days} measured days through ${DAY}, at or below the $${llmVerdict.threshold} line.`,
      });
    }
  } catch (err) {
    console.log(`::warning::LLM scoring spend alarm failed (non-fatal): ${err.message}`);
  }

  // BRO-8116: advisory (digest) alarm on reviewer spend. A null verdict neither alarms nor clears.
  try {
    const router = require('./lib/owner-alert-router');
    const key = 'llm-session:daily-spend';
    if (sessionVerdict?.breached) {
      const title = 'LLM reviewer daily spend over budget';
      await router.routeAlert({
        conditionKey: key,
        title,
        description: `${title}: $${sessionVerdict.worstUsd} on ${sessionVerdict.worstDay}, above the $${sessionVerdict.threshold} llmSessionDailyUsd line.`,
        hint: 'Rows: the committed session-usage ledger under data/audit (kind=session). Mac rows reach CI via scripts/push-session-llm-usage.sh (launchd, every 6h; BRO-8356), cloud rows at wrap-up, so this can lag. Per-caller detail: node scripts/gemini-usage-summary.js.',
        severity: 'warning',
        disposition: 'digest',
        cooldownHours: 20,
        decision: true, // person-hold-ok: changing the session spending budget is a money decision
        decisionPrompt: `${title}: an estimated $${sessionVerdict.worstUsd} (list prices, not the invoice) on ${sessionVerdict.worstDay} against a $${sessionVerdict.threshold}/day line. Raise the line, or switch the reviewers to a cheaper model?`,
      });
    } else if (require('./lib/provider-spend-core').sessionAlertClears(sessionVerdict)) {
      // Incomplete evidence (unpriced rows, or no rows at all: BRO-8356) never clears an open alert.
      router.resolveCondition(key, { reason: `Reviewer spend $${sessionVerdict.worstUsd} (worst of the last ${Object.keys(sessionVerdict.perDay).length} days to ${DAY}), at or below the $${sessionVerdict.threshold} line.` });
    }
  } catch (err) {
    console.log(`::warning::session LLM spend alarm failed (non-fatal): ${err.message}`);
  }

  // BRO-5526: a clean day resolves the budget conditions. Only the attribution-gap
  // family used to call resolveCondition, so overspend/unmeasured stayed 'open' in
  // the alert ledger after the spend recovered and acceptance checks
  // (check-alert-condition-absent.js) could not tell fixed from still-firing.
  try {
    resolveClearedBudgetConditions(series, thresholds, DAY, require('./lib/owner-alert-router').resolveCondition);
  } catch (err) {
    console.log(`::warning::spend-condition resolve failed: ${err.message}`);
  }

  // BRO-4215: a SUSTAINED attribution gap is its own actionable condition.
  // Until now a low attributedPct only added a digest line; ScrapingBee sat at
  // 12-23% for weeks (Reddit Sentiment + Show Score rows discarded at runner
  // exit) and the same gap would have alerted on 29 days back to 2026-08-02.
  // disposition 'auto' files a card and dispatches a fix session, so a gap is
  // worked instead of observed. One conditionKey per provider. Wrapped so a
  // router failure here can never skip the stale-ledger alert below.
  try {
  for (const gap of gaps) {
    const { routeAlert } = require('./lib/owner-alert-router');
    const pctText = gap.pcts.map((p) => `${Math.round(p * 100)}%`).join(', ');
    const top = (attribution[gap.provider]?.top || []).map((t) => `${t.script} ${t.amount}`).join('; ');
    await routeAlert({
      conditionKey: `provider-spend:attribution-gap:${gap.provider}`,
      title: `Untracked ${gap.provider} spend: ledger explains only ${pctText} of billed`,
      description: `data/audit/provider-spend-daily.jsonl attributedPct.${gap.provider} was below ${Math.round(attributionAlertMin * 100)}% on each of the last ${gap.pcts.length} days (${pctText}), so most of this provider's billed spend comes from callers whose rows never reach data/audit/scraper-spend-ledger.jsonl. Top logged callers today: ${top || 'none'}.`,
      hint: 'Method that found BRO-4215: (1) collect the provider balance readings CI logs print (ScrapingBee: "[SB Credits] N remaining" from scraper.js checkScrapingBeeCredits) across job logs for one day; (2) per interval, compare billed delta vs ledger rows in that window; (3) list workflow runs active in high-gap intervals and absent in matched ones; (4) grep those job logs for "[SB Call]"/"[SD Call]" lines to confirm. Usual causes: a job that writes telemetry but never commits the ledger (bash scripts/lint-workflow-guards.sh ledger-coverage), a script calling the provider with no record*Call (node --test scripts/lib/sb-call-telemetry-coverage.test.mjs scripts/lib/bd-call-telemetry-coverage.test.mjs), or runs in progress when the day closed.',
      severity: 'error',
      disposition: 'auto',
      cooldownHours: 72,
      cardAction: 'Investigate',
      // Machine-checkable finish line (SAFE_CHECK_FORMS in autonomous-triage-core.js),
      // so the parked-card drain can dispatch it and the Done gate can close it.
      verify: { line: `VERIFY: node scripts/check-attribution-gap-clear.js --provider=${gap.provider}` },
    });
  }
  // Gap closed today: resolve the condition so a later regression files a fresh
  // card immediately instead of waiting out the 72h cooldown.
  {
    const { resolveCondition } = require('./lib/owner-alert-router');
    for (const provider of attributionAlertProviders) {
      // Same rule as the card's VERIFY (check-attribution-gap-clear.js): the whole
      // alert window must be clear, or one good day would resolve the condition
      // and let the next bad pair file a duplicate card.
      const v = attributionWindowVerdict(series, provider, {
        min: attributionAlertMin, days: thresholds.attributionAlertDays ?? 2,
        floors: thresholds.attributionAlertMinUnexplained || {},
      });
      if (v.verdict === 'clear') {
        resolveCondition(`provider-spend:attribution-gap:${provider}`, { reason: `attributedPct ${v.pcts.map((p) => Math.round(p * 100) + '%').join(', ')} through ${DAY}` });
      }
    }
  }
  } catch (err) {
    console.log(`::warning::attribution-gap alerting failed: ${err.message}`);
  }

  try {
    await runAllowanceExpiryAlerts({ expiring: expiringAllowances, router: require('./lib/owner-alert-router') });
  } catch (err) {
    console.log(`::warning::Browserbase allowance expiry alerting failed: ${err.message}`);
  }

  // BRO-3227: fires independently of the overspend/unmeasured breach above —
  // a stale/discontinuous ledger is a "the truth layer itself is broken"
  // condition, not a spend condition, so it gets its own conditionKey and
  // survives even on a day with no budget breach at all. Routed AFTER this
  // run's own write lands, so a real fix (today's entry landing) is on
  // record even if this alert is what someone acts on.
  if (ledgerUnhealthy) {
    const { routeAlert } = require('./lib/owner-alert-router');
    const parts = [];
    if (freshnessHours > STALE_HOURS_THRESHOLD) {
      const ageText = Number.isFinite(freshnessHours) ? `${freshnessHours.toFixed(1)}h` : 'no entries ever recorded';
      parts.push(`most recent entry was ${ageText} old before this run`);
    }
    if (missingDays.length) parts.push(`missing day(s): ${missingDays.join(', ')}`);
    await routeAlert({
      conditionKey: 'provider-spend:stale-ledger',
      title: 'Provider spend ledger is stale or discontinuous',
      description: `Before today's (${DAY}) write: ${parts.join('; ')}. See data/audit/provider-spend-daily.jsonl.`,
      hint: 'Check whether check-provider-spend.js ran on the missing day(s), and whether its write survived a later push-with-retry.sh hard-reset (BRO-3317 class bug) — that class silently discarded 11 days of this same ledger once already.',
      severity: 'warn',
      disposition: 'digest',
      cooldownHours: 20,
    });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::check-provider-spend crashed: ${err && err.message}`);
    process.exit(1);
  });
}

const RESOLVE_CLEAR_DAYS = 3;

const ALLOWANCE_KEY_PREFIX = 'browserbase:caller-allowance-expiring:';
/** Card acceptance: runs the real CALLER_ALLOWANCES against today's date. Kept out of every unit manifest. */
const VERIFY_NO_EXPIRING_ALLOWANCE = 'VERIFY: node --test tests/live/browserbase-allowance-no-expiring.test.mjs';

/**
 * BRO-6872: a Browserbase caller allowance (browserbase-caps.js CALLER_ALLOWANCES) ending soon, or already ended
 * while still listed, files one card per caller. On 2026-11-04 the lane's and the TB collector's allowances were
 * found set to end on 2026-11-19, Much Ado About Nothing's opening night, with nothing to warn anyone. Modeled on
 * audit-dependencies.js runAlerts: every open key this run does not report is swept-resolved, so an extended or
 * deleted entry closes its own card, and an ended entry keeps it open.
 * @param {{ expiring: Array<{caller,until,daysLeft,expired}>, router: { routeAlert, resolveCondition, loadLedger } }} p
 * @returns {Promise<string[]>} the condition keys routed this run
 */
async function runAllowanceExpiryAlerts({ expiring, router }) {
  const { routeAlert, resolveCondition, loadLedger } = router;
  const current = new Set(expiring.map((a) => ALLOWANCE_KEY_PREFIX + a.caller));
  const conditions = (loadLedger() || {}).conditions || {};
  for (const [key, c] of Object.entries(conditions)) {
    if (key.startsWith(ALLOWANCE_KEY_PREFIX) && c && c.status === 'open' && !current.has(key)) {
      resolveCondition(key, { reason: 'allowance extended or deleted' });
    }
  }
  const routed = [];
  for (const a of expiring) {
    const key = ALLOWANCE_KEY_PREFIX + a.caller;
    const when = a.expired ? `ended on ${a.until.slice(0, 10)}` : `ends on ${a.until.slice(0, 10)} (${a.daysLeft} day(s))`;
    await routeAlert({
      conditionKey: key,
      title: `Browserbase allowance for ${a.caller} ${when}: extend with evidence or delete`,
      description: `${a.expired ? 'Since that date' : 'From that date'} ${a.caller} gets no reserved Browserbase sessions, so once the account passes its non-reserve limit (often by mid-morning UTC) it is refused for the rest of the day. For the opening-night lane and the Talkin' Broadway collector that means Talkin' Broadway reviews go unread. A helper session handles this; the owner does not need to act.\n\nTechnical: CALLER_ALLOWANCES['${a.caller}'] in scripts/lib/browserbase-caps.js, until ${a.until}.`,
      hint: `Count the caller's sessions per day over the last 2-3 weeks from the Browserbase sessions list, filtered by user_metadata.caller (scripts/lib/browserbase-live-usage.js counts it the same way). Post the per-day counts on the card. If it is still used, extend \`until\` by at most 90 days with a one-line evidence comment; if not, delete the entry (and move any tests that use it).`,
      severity: a.expired ? 'error' : 'warning',
      disposition: 'auto',
      cardAction: a.expired ? 'Fix' : 'Investigate',
      cooldownHours: 72,
      verify: { line: VERIFY_NO_EXPIRING_ALLOWANCE, note: 'passes when no listed allowance ends within 14 days' },
    });
    routed.push(key);
  }
  return routed;
}

/**
 * Resolve the budget conditions once the last RESOLVE_CLEAR_DAYS consecutive calendar
 * days (ending at `day`) are all recorded and clean. An unmeasured day is unproven, so
 * it never clears overspend; a single green day never resolves (a flapping condition
 * would otherwise get its decision card swept on one good pass). Returns keys resolved.
 */
function resolveClearedBudgetConditions(series, thresholds, day, resolveCondition, windowDays = RESOLVE_CLEAR_DAYS) {
  const byDay = new Map(series.map((r) => [r.day, r]));
  const breaches = [];
  for (let i = 0; i < windowDays; i++) {
    const d = new Date(Date.parse(`${day}T00:00:00Z`) - i * 86400000).toISOString().slice(0, 10);
    const rec = byDay.get(d);
    if (!rec) return [];
    breaches.push(budgetBreaches(rec, thresholds, series));
  }
  const resolved = [];
  const noUnmeasured = breaches.every((b) => !b.unmeasured.length);
  if (noUnmeasured && breaches.every((b) => !b.overspend.length)
    && resolveCondition('provider-spend:overspend', { reason: `no provider over budget for ${windowDays} days through ${day}` })) resolved.push('provider-spend:overspend');
  if (noUnmeasured
    && resolveCondition('provider-spend:unmeasured', { reason: `all providers measured for ${windowDays} days through ${day}` })) resolved.push('provider-spend:unmeasured');
  return resolved;
}

module.exports = {
  resolveClearedBudgetConditions, runAllowanceExpiryAlerts, ALLOWANCE_KEY_PREFIX,
  ledgerFreshnessHours, missingLedgerDays, STALE_HOURS_THRESHOLD, CONTINUITY_WINDOW_DAYS,
  readCallLedger,
};
