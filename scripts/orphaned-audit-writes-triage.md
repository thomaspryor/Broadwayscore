# BRO-5316: orphaned audit writes

Reviewed on 2026-10-17 against the scripts and workflow YAML in this checkout.
The card described 99 baseline entries; current main had 102. The existing
seven unit tests passed because all 102 findings were already baselined.

The file-level detector treats every audit-path literal as an output whenever
the script contains any write call. It also misses `for f in ...; git add "$f"`
staging and matches commands inside quoted heredocs. The 91 false positives or
deliberately local outputs have individual reasons in `EXEMPT` in
`audit-orphaned-audit-writes.js`. The existing landing-ledger exemption remains.
No detector algorithm, writer, workflow, private data or production record was
changed. Removing these findings does not repair the remaining persistence gaps.

## The 11 retained pairs (closed by BRO-10310)

All are resolved and the baseline is empty. Reports are committed by their own
best-effort step, last in the writing workflow (the poller cache rides the pollers' ledger commit). `sweep-we-aggregators.js` no
longer writes `needs-human-review.json` (it would have replaced the scoring
audit's queue) and `validate-restaurant-names.js` no longer writes a report.
Pairs that are not committed (the three classifier summaries, whose reasoning can
quote a review, among them) are in `EXEMPT` with reasons.

## Boundaries checked

- `health-check.js`: 34 paths are detector inputs or explanatory hints. Its two
  other flagged paths are local caches. `checkDispatchOutcomes` returns before
  its state write without the ignored per-machine dispatch ledger (lines
  3326-3336). `buildExclusionSummaryHtml` returns its committed-daily-totals
  fallback before writing yesterday's local exclusion counts (lines 5010-5031).
- `audit-aggregator-gap.yml` already stages its listed audit outputs through
  the `for f` loop at lines 531-533. The critic-coverage, tour-audit, probe,
  follower-notification, arm-yield and cron-health workflows use the same
  explicit-list staging pattern. Their pair-specific exemptions name the
  actual workflow, rather than treating every audit file as covered.
- `audit-critic-coverage-bucket.js` reads the critic audit; newsletter scripts
  read the score stamps and gap reports; reconciliation reads the rejected URL
  cache; the digest snapshot reads the gap/reconciliation reports; Guardian
  staging reads reverse-discovery candidates. These are not their write targets.
- Manual-only baseline, verification and disposition writes are not reached by
  the flags their workflows pass. The Tony nominee command is inside a quoted
  issue-body heredoc, not executed by the awards workflow.
- Ignored bucket Markdown and score-integrity reports are consumed in the same
  run. The feedback run report is intentionally ignored and contains reader
  details; publishing it would violate the private-data rule.
- `push-core-data` copies its fixed core-file list, not arbitrary audit paths.
  The spend-ledger composite action stages only its telemetry ledgers. Neither
  action provides missing staging for the retained rows above.

The audit remains wired through `tests/unit/audit-orphaned-audit-writes.test.mjs`.
It reads repository sources only: zero new paid fetches, LLM calls or API calls
per invocation, including existing CI invocations. No schedules were changed.

## Verification

- `node scripts/audit-orphaned-audit-writes.js --json` before triage: 102 findings,
  all already baselined. After `--update-baseline`: 11 findings. Comparing the
  actual `run()` results confirmed 91 removed keys with reasons, zero added
  keys, and identical retained records (including workflow lists).
- Three real-source cases: `health-check.js` 36 to 0 (inputs/local caches),
  `audit-show-review-gap.js` 4 to 0 (already staged by the aggregator workflow's
  loop), `audit-closing-dates.js` 1 to 1 (real unstaged report, preserved).
- `node --test tests/unit/audit-orphaned-audit-writes.test.mjs`: 7 passed,
  0 failed before and after. The run with `--test-timeout 300000` also passed.
- `node scripts/audit-orphaned-audit-writes.js --check`: exit 0, 11 reviewed gaps.
- `git diff --stat origin/main HEAD -- scripts .github/workflows
  tests/unit/audit-orphaned-audit-writes.test.mjs`: empty. Starting main inputs
  match the pre-edit inputs that passed the card check. `git log -S
  'orphaned-audit' --oneline -5` also confirmed existing audit history; the
  passing test alone did not mean the baseline had been triaged.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`:
  completed in 180 seconds. All available checks passed. The sole failing gate
  was `actionlint` (exit 127, `actionlint: command not found`), the missing-tool
  exception allowed by the worker instructions. Its log was inspected.
- `git diff --check`: passed. No TypeScript files were touched.
