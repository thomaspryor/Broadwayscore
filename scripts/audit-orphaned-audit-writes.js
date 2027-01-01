#!/usr/bin/env node
/**
 * BRO-2420: flag scripts that write data/audit/<file> inside a workflow whose
 * commit step never `git add`s it (the write is discarded at job end; BRO-182).
 *
 *   node scripts/audit-orphaned-audit-writes.js           report, exit 0 (advisory)
 *   node scripts/audit-orphaned-audit-writes.js --strict  exit 1 on any orphan
 *   node scripts/audit-orphaned-audit-writes.js --check   exit 1 only on orphans not in the baseline
 *   node scripts/audit-orphaned-audit-writes.js --update-baseline   rewrite the baseline (review the diff)
 *   node scripts/audit-orphaned-audit-writes.js --json
 *
 * Heuristic limits: paths held only in a lib constant/registry (e.g. the
 * ob-venue-candidates entry in core-data-merge-registry.js) are not followed;
 * composite-action staging is not read. a script is matched to a workflow by basename; writes made
 * by a child script or a lib constant are not followed. Documented false
 * positives go in EXEMPT with a reason.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { findOrphanedWrites } = require('./lib/orphaned-audit-writes');
const { hasHelpFlag } = require('./lib/cli-help.js');

// "script|data/audit/file": reason. BRO-5316 reviewed the live source and
// workflow for each exemption. Retained gaps and evidence are documented in
// scripts/orphaned-audit-writes-triage.md. Do not exempt an unstaged durable write.
const EXEMPT = {
  "scripts/send-expense-report.js|data/audit/provider-spend-daily.jsonl":
    "read-only: the owner cost email reads the provider usage ledger that data-health-check.yml writes and commits (BRO-9749); it writes nothing",
  "scripts/build-ceo-dashboard.js|data/audit/provider-spend-daily.jsonl":
    "read-only: the owner dashboard reads the same usage ledger as the cost email (BRO-9749); its only output is the page file named by --out",
  "scripts/send-expense-report.js|data/audit/claude-session-cost.jsonl":
    "read-only: the monthly cost email reads the session cost log for context (BRO-9749); it writes nothing",
  "scripts/settle-unnamed-show-reviews.js|data/audit/fulltext-mentions-show-lifetime.json":
    "read-only: takes the lifetime sweep's open rows as its work list; audit-fulltext-mentions-show-lifetime.js in data-health-check.yml writes and stages the file",
  "scripts/uk-show-gaps-weekly.js|data/audit/uk-tour-dispositions.json":
    "read-only: the weekly single-theatre step only reads the same recorded dispositions (BRO-10515); it writes nothing unless --out is passed, which the workflow does not",
  "scripts/uk-tour-gaps-weekly.js|data/audit/uk-tour-dispositions.json":
    "read-only: the weekly tour step only reads the dispositions a person or board worker records (BRO-10023); it writes nothing unless --out is passed, which the workflow does not",
  "scripts/catalog-gap-weekly.js|data/audit/catalog-gap-dispositions.json":
    "read-only: the weekly gap step only reads the dispositions a person or board worker records (BRO-9644); its own write is _catalog-gap-weekly.json, which the census commit step stages",
  "scripts/discover-new-shows.js|data/audit/london-listing-rows.json":
    "per-run handoff (gitignored on purpose, BRO-9524): discovery writes the London listing rows and the next step of the same job (check-off-broadway-source-coverage.js) reads them; it skips a file older than 6h, so a committed copy would only go stale",
  "scripts/check-off-broadway-source-coverage.js|data/audit/london-listing-rows.json":
    "read-only: reads the same-job London listing rows discover-new-shows.js wrote (BRO-9524); its own writes go to off-broadway-source-coverage-state.json, which the workflow stages",
  "scripts/discover-collection-lists.js|data/audit/url-mismatch-suspects.json":
    "read-only: movedTo reads the scraper's mismatch audit to follow a moved roundup page (BRO-9357); the script writes only collections.json and collection-discovery-state.json",
  "scripts/recurrence-detector.js|data/audit/opening-grades.json":
    "read-only: first-pass miss input (BRO-7375); grade-openings.js is the single writer, staged by opening-night-checklist.yml",
  "scripts/recurrence-detector.js|data/audit/landings.jsonl":
    "read-only: ownCommitsForCard/sample read the land.yml landing ledger; the detector writes only recurrence-classes.json (staged by data-health-check.yml)",
  "scripts/recurrence-detector.js|data/audit/recurrence-backtest.json":
    "manual: only the local --backtest mode writes it, never a workflow; the BRO-7103 session commits it by hand as the backtest record",
  "scripts/draft-reddit-opening-posts.js|data/audit/show-review-gap.json":
    "read-only: gapByShow loads the gap audit for the aggregator-gap hold; the script writes only reddit-post-drafts.json",
  "scripts/produce-press-night-digest-snapshot.js|data/audit/reddit-post-drafts.json":
    "read-only: loadInputs reads the Reddit drafts to grade them; the producer writes only press-night-digest-snapshot.json, staged by opening-night-checklist.yml's telemetry commit",
  "scripts/audit-coverage-holes.js|data/audit/coverage-holes-decisions.json":
    "read-only: LEDGER is the human decisions input; data-health-check.yml passes --counts=data/audit/coverage-holes.json, not the decisions path",
  "scripts/audit-critic-coverage-bucket.js|data/audit/critic-coverage-audit.json":
    "read-only: readFileSync loads the audit produced by audit-critic-coverage.js; bucket output uses separate paths",
  "scripts/audit-critic-coverage-bucket.js|data/audit/critic-coverage-buckets.json":
    "staged: audit-critic-coverage.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/audit-critic-coverage-bucket.js|data/audit/critic-coverage-buckets.md":
    "ephemeral: .gitignore excludes audit Markdown; audit-critic-coverage.yml explicitly skips buckets.md and prints it in the run summary",
  "scripts/audit-critic-coverage.js|data/audit/outlet-heartbeat-state.json":
    "staged: audit-critic-coverage.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/audit-critic-coverage.js|data/audit/outlet-heartbeat.json":
    "staged: audit-critic-coverage.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/audit-deployed-coverage.js|data/audit/deployed-coverage-diff.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-notion-schedule-coupling.js|data/audit/dispatch-ledger.jsonl":
    "not a write: path occurs inside a NOTION_COUPLING_ALLOWLIST explanation; this script writes notion-schedule-coupling.json",
  "scripts/audit-opening-night-coverage.js|data/audit/t1-coverage-digest-state.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-opening-night-coverage.js|data/audit/t1-coverage-ledger.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-opening-night-coverage.js|data/audit/t1-coverage-signals.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-card-verifiability.js|data/audit/card-verifiability.json":
    "retired Notion leg (BRO-5146): card-verifiability-audit.yml runs only --source linear and stages card-verifiability-linear.json; the Notion report is untracked and gitignored",
  "scripts/enrich-card-acceptance.js|data/audit/card-verifiability.json":
    "retired Notion leg (BRO-5146): the workflow enriches only --source linear; --from-report on the untracked Notion report is a manual mode",
  "scripts/audit-opening-night-coverage.js|data/audit/t1-coverage-stats.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-outlet-ground-truth.js|data/audit/outlet-ground-truth.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/codex-trust-ladder.js|data/audit/codex-trust-ladder-owner.json":
    "human-only file: the ladder script only reads it (BRO-6263); the bot never writes or stages it, so a bot commit cannot erase an owner edit",
  "scripts/audit-stale-announced-shows.js|data/audit/stale-announced-shows-ack.json":
    "manual mode only: the ack file is rewritten only by --prune-orphan-acks (BRO-5263); data-health-check.yml runs the audit without that flag, and a human commits the pruned file",
  "scripts/audit-score-vs-models.js|data/audit/score-vs-models-baseline.json":
    "manual mode only: baseline writes require --write-baseline or --renew-baseline; weekly-integrity.yml invokes neither",
  "scripts/audit-show-review-gap.js|data/audit/gap-audit-checkpoint.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-show-review-gap.js|data/audit/show-review-gap.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-show-review-gap.js|data/audit/unknown-aggregator-outlets.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-show-review-gap.js|data/audit/we-gate-proving.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-t1-silent-gaps.js|data/audit/autoclear-shadow.jsonl":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-t1-silent-gaps.js|data/audit/t1-recovery-state.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-t1-silent-gaps.js|data/audit/t1-silent-gap-alerts.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-t1-silent-gaps.js|data/audit/t1-silent-gaps.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-tour-pages.js|data/audit/tour-audit-last-codes.json":
    "staged: audit-tour-pages.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/audit-uncollected-live-reviews.js|data/audit/uncollected-live-reviews.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/audit-wrong-article.js|data/audit/wrong-article-verified.json":
    "manual mode only: --record-verified/--verify-file write VERIFIED_PATH; data-health-check.yml runs --adjudicate and the default check, which do not",
  "scripts/resolve-outlet-domain-moves.js|data/audit/unknown-aggregator-outlets.json":
    "read-only: the census is the resolver's input (BRO-7822); it writes only data/outlet-registry.json, staged by audit-aggregator-gap.yml's Commit audit JSON step",
  "scripts/check-opening-night-drift.js|data/audit/drift-detector-allowlist.json":
    "read-only: ALLOWLIST_FILE is an input; saveState writes the separate drift-state.json, already staged by check-opening-night-drift.yml",
  "scripts/check-provider-spend.js|data/audit/scraper-spend-ledger.jsonl":
    "not a write: this path is alert-description text for missing attribution; outputs are provider-spend-daily.jsonl, provider-spend-snapshot.json and scraper-spend-daily-agg.jsonl",
  "scripts/check-review-count-drift.js|data/audit/rebuild-exclusions-SHOWID.json":
    "not a write: SHOWID is a placeholder in an offender-summary hint; the exclusion report is produced by the rebuild",
  "scripts/check-review-count-drift.js|data/audit/review-suppression-baseline.json":
    "manual mode only: writeSuppressionBaseline runs only with --update-baseline; neither check-review-count-drift.yml nor opening-night-broadcast.yml passes it",
  "scripts/check-score-integrity.js|data/audit/score-integrity.json":
    "ephemeral: .gitignore explicitly excludes this regenerated report; weekly-integrity.yml reads its totalIssues in the same step",
  "scripts/close-stuck-verified-cards.js|data/audit/landings.jsonl":
    "read-only: LANDINGS supplies landing evidence; the writer output is stuck-card-closer.json, already staged by data-health-check.yml",
  "scripts/coverage-adversarial-probe.js|data/audit/coverage-adversarial-probe-status.json":
    "staged: coverage-adversarial-probe.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/coverage-adversarial-probe.js|data/audit/coverage-adversarial-probe-trend.jsonl":
    "staged: coverage-adversarial-probe.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/coverage-adversarial-probe.js|data/audit/coverage-adversarial-probe.json":
    "staged: coverage-adversarial-probe.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/detect-show-changes.js|data/audit/show-changes-digest.json":
    "staged: send-follow-notifications.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/disposition-misroute.js|data/audit/slug-misroute-dispositioned.json":
    "manual mode only: cmdAdd writes DISP; audit-cross-production-weekly.yml calls report --email, which only reads dispositions",
  "scripts/health-check.js|data/audit/session-retro.jsonl":
    "read-only: checkSkepticReview counts the [VE:SKEPTIC] gate hits in the committed session-retro rows (BRO-7843); session-retro.js writes it and it rides the session's own land push",
  "scripts/health-check.js|data/audit/autofix-canary-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/backlog-drain-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/backlog-drain-metric.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/bww-roundup-miss-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/card-verifiability-linear.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/census-recall-status.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/cloud-memory-drift.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/commercial-data-history.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/corpus-drift.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/coverage-adversarial-probe-status.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/coverage-adversarial-probe.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/cwv-results.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/digest-autofix-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/digest-invariant-fail-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/dispatch-ledger.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/dispatch-outcome-digest-state.json":
    "local mode only: checkDispatchOutcomes returns before the state write when gitignored per-machine dispatch-ledger.jsonl is absent, as on a fresh data-health-check.yml runner",
  "scripts/health-check.js|data/audit/dmarc-summary.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/exclusion-summary-yesterday.json":
    "local cache: ignored exclusion-log counts; buildExclusionSummaryHtml returns from its committed daily-totals fallback in CI before this write when local exclusions JSONL is absent",
  "scripts/health-check.js|data/audit/infra-review-gate.jsonl":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/mezzanine-coverage.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/ob-aggregator-rejections.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/ob-closing-candidates.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/ob-venue-candidates.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/opening-night-history.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/progress-watch-state.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/reverse-discovery-candidates.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/reverse-discovery-state.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/seo-health.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/star-score-mismatch-baseline.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/t1-silent-gaps.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/tour-autocreate.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/tour-dates.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/uncollected-live-reviews.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/unknown-aggregator-outlets.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/validation-baseline.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/health-check.js|data/audit/waltz-model-fit.json":
    "read-only: health-check consumes this detector report/ledger or mentions it in a hint; its own write targets are history, digest, triage, workflow coverage and the two local caches documented separately",
  "scripts/newsletter/generate.mjs|data/audit/score-public-since.json":
    "read-only: newTourScoresSection reads score stamps; generate writes newsletter HTML and newsletter-state.json, not score stamps",
  "scripts/newsletter/pre-send-check.mjs|data/audit/gap-audit-checkpoint.json":
    "read-only: coverage freshness inputs; pre-send-check rewrites only the newsletter HTML",
  "scripts/newsletter/pre-send-check.mjs|data/audit/show-review-gap.json":
    "read-only: coverage freshness inputs; pre-send-check rewrites only the newsletter HTML",
  "scripts/opening-night-checklist.js|data/audit/drift-state.json":
    "read-only: loadDriftState supplies checklist input; drift state is written by check-opening-night-drift.js",
  "scripts/outlet-feed-reconcile.js|data/audit/outlet-feed-reconcile.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/outlet-feed-reconcile.js|data/audit/outlet-poller-rejected-urls.json":
    "read-only: REJECTED_PATH is the poller cache input; reconciliation writes OUT_PATH (outlet-feed-reconcile.json)",
  "scripts/process-feedback.js|data/audit/feedback-run-report.json":
    "private ephemeral: report contains reader names, emails and messages; .gitignore forbids publishing it; process-feedback.yml enriches it and notify-feedback-outcomes.js consumes it in the same run",
  "scripts/produce-coverage-digest-snapshot.js|data/audit/coverage-digest-snapshot.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/produce-coverage-digest-snapshot.js|data/audit/outlet-feed-reconcile.json":
    "read-only: GAP_AUDIT_PATH and FEED_RECONCILE_PATH are inputs; the only output is coverage-digest-snapshot.json",
  "scripts/produce-coverage-digest-snapshot.js|data/audit/show-review-gap.json":
    "read-only: GAP_AUDIT_PATH and FEED_RECONCILE_PATH are inputs; the only output is coverage-digest-snapshot.json",
  "scripts/detect-show-changes.js|data/audit/follow-send-checkpoint.json":
    "read-only: CHECKPOINT_PATH is an input to sendGate; the only output is show-changes-digest.json",
  "scripts/promote-owe-venue-candidates.js|data/audit/reverse-discovery-candidates.json":
    "read-only: stageGuardianRows reads reverseDiscoveryPath and writes candidates to the separate owe-venue-candidates staging file",
  "scripts/record-arm-yield.js|data/audit/arm-yield-ledger.jsonl":
    "staged: check-arm-yield.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/scrape-tony-nominees.js|data/audit/tony-coverage-gaps.json":
    "not invoked: update-tony-awards.yml mentions this command only inside the quoted ISSUE_EOF issue-body heredoc; its executable scraper is scrape-tony-awards.js",
  "scripts/send-follow-notifications.js|data/audit/follow-send-checkpoint.json":
    "staged: send-follow-notifications.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/send-follow-notifications.js|data/audit/show-changes-digest.json":
    "staged: send-follow-notifications.yml lists this file in its for-f loop and git adds \"$f\"",
  "scripts/shadow-autoclear-report.js|data/audit/autoclear-shadow-report.json":
    "staged: audit-aggregator-gap.yml lists this file in its audit-state for-f loop and git adds \"$f\"",
  "scripts/shadow-autoclear-report.js|data/audit/autoclear-shadow.jsonl":
    "read-only: SHADOW_LOG is the input appended by audit-t1-silent-gaps.js; this script writes autoclear-shadow-report.json",
  "scripts/sweep-open-backlog-acceptance.js|data/audit/landings.jsonl":
    "read-only: BRO-3034 reads land.yml's landing ledger to report shipped-but-open cards; never writes it",
  "scripts/time-to-publish-sla.js|data/audit/stage-latency.jsonl":
    "read-only: DEFAULT_LOG is the stage-event input; this script writes time-to-publish-sla.json, already staged by data-health-check.yml",
  "scripts/update-cron-health-state.js|data/audit/cron-health-state.json":
    "staged: check-cron-health.yml lists this file in its for-f loop and git adds \"$f\"",
  // BRO-10310 (the last baselined pairs that are not committed, with reasons):
  "scripts/classify-non-reviews.js|data/audit/non-review-classification.json":
    "per-run summary, deliberately not committed: its reasoning text can quote a review and this repo is public; verdicts are stamped on the private review files",
  "scripts/classify-wrong-production.js|data/audit/wrong-production-classified.json":
    "per-run summary, deliberately not committed: its reasoning text can quote a review and this repo is public; verdicts are stamped on the private review files",
  "scripts/classify-wrong-show.js|data/audit/wrong-show-classified.json":
    "per-run summary, deliberately not committed: its reasoning text can quote a review and this repo is public; verdicts are stamped on the private review files",
  "scripts/classify-non-reviews.js|data/audit/non-review-reclassify-audit.json":
    "written only under --reclassify-flagged, a manual mode no workflow passes",
  "scripts/classify-wrong-production.js|data/audit/pre2005-wrong-production.json":
    "read-only input: audit-pre2005-reviews.js is its writer",
  "scripts/classify-wrong-production.js|data/audit/.classify-wp-checkpoint.json":
    "gitignored crash-recovery scratch for --resume",
  "scripts/classify-wrong-show.js|data/audit/.classify-ws-checkpoint.json":
    "gitignored crash-recovery scratch for --resume",
  "scripts/opening-night-checklist.js|data/audit/score-history.jsonl":
    "committed by opening-night-checklist.yml only (one writer; a union merge is refused for this file). opening-night-broadcast.yml's QA-gate copy is discarded on purpose; tests/unit/orphaned-audit-writes-empty.test.mjs pins the committing step",
};

// Reviewed persistence gaps; empty since BRO-10310. --check fails on NEW
// orphans; --update-baseline must remove resolved gaps in the same change.
const { computeStaleBaselineKeys, runStaleModes } = require('./lib/stale-baseline');
const BASELINE_PATH = path.join(__dirname, '.orphaned-audit-writes-baseline.json');
const keyOf = (o) => `${o.script}|${o.file}`;

function loadBaseline() {
  try { return new Set(JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))); } catch { return new Set(); }
}

function readTree(dir, exts, rootRel) {
  const out = {};
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (name === 'node_modules') continue;
      Object.assign(out, readTree(full, exts, `${rootRel}/${name}`));
    } else if (exts.some((e) => name.endsWith(e))) {
      out[`${rootRel}/${name}`] = fs.readFileSync(full, 'utf8');
    }
  }
  return out;
}

function run(root = path.join(__dirname, '..')) {
  const all = readTree(path.join(root, 'scripts'), ['.js', '.mjs', '.ts'], 'scripts');
  const scripts = {};
  for (const [k, v] of Object.entries(all)) if (!/\/(lib|codex)\//.test(k) && !/\.test\./.test(k)) scripts[k] = v;
  const workflows = readTree(path.join(root, '.github/workflows'), ['.yml', '.yaml'], '.github/workflows');
  const actions = {};
  const actionsDir = path.join(root, '.github/actions');
  for (const name of fs.existsSync(actionsDir) ? fs.readdirSync(actionsDir) : []) {
    for (const f of ['action.yml', 'action.yaml']) {
      const p = path.join(actionsDir, name, f);
      if (fs.existsSync(p)) actions[name] = fs.readFileSync(p, 'utf8');
    }
  }
  return findOrphanedWrites(scripts, workflows, EXEMPT, undefined, actions);
}

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('usage: node scripts/audit-orphaned-audit-writes.js [--json] [--check] [--strict] [--update-baseline] [--check-stale] [--prune-stale]');
    process.exit(0);
  }
  const orphans = run();
  const base = loadBaseline();
  runStaleModes(process.argv, {
    stale: computeStaleBaselineKeys(base, orphans.map(keyOf)),
    label: 'orphaned-audit-writes',
    updateCmd: 'node scripts/audit-orphaned-audit-writes.js --prune-stale',
    prune: (stale) => fs.writeFileSync(BASELINE_PATH, JSON.stringify([...base].filter((k) => !stale.includes(k)), null, 2) + '\n'),
  });
  if (process.argv.includes('--json')) console.log(JSON.stringify(orphans, null, 2));
  else {
    console.log(`[audit-orphaned-audit-writes] ${orphans.length} orphaned audit write(s)`);
    for (const o of orphans) console.log(`  ${o.script} writes ${o.file}; never staged by ${o.workflows.join(', ')}`);
  }
  if (process.argv.includes('--update-baseline')) {
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(orphans.map(keyOf), null, 2) + '\n');
    console.log(`baseline written: ${orphans.length} entries`);
  }
  if (process.argv.includes('--check')) {
    const fresh = orphans.filter((o) => !base.has(keyOf(o)));
    for (const o of fresh) console.error(`NEW orphan: ${o.script} writes ${o.file} but ${o.workflows.join(', ')} never git-adds it`);
    if (fresh.length) process.exit(1);
  }
  if (process.argv.includes('--strict') && orphans.length) process.exit(1);
}

module.exports = { run, EXEMPT, keyOf, loadBaseline };
