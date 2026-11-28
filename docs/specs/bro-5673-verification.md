# BRO-5673 verification

VERIFY: `node --test scripts/batch-session-optimization.test.mjs`

`node --test scripts/batch-session-optimization.test.mjs` replaces the stale
throughput command as BRO-5673's check. It verifies offline behavior only;
current live throughput and completion of the full card require separate evidence.

The acceptance suite imports existing tests of production helpers and callers:

* `scripts/lib/cloud-worker-pick.test.mjs`: leave suitable cards to Codex up to
  its capacity; keep urgent, START-NOW, resumed and unsuitable cards available
  to the Claude lane; reclaim paused and machine-parked cards safely.
* `tests/unit/session-model.test.mjs`: use Sonnet for mixed batches rather than
  spending an entire Opus session on one retry; preserve explicit model policy.
* `tests/unit/codex-runner-stop-context.test.mjs`: bound cloud and GitHub card
  runs, validate time flags, and preserve landing time for explicit PR runs.
* `tests/unit/block-prompting-remote-tools.test.mjs`: run the actual session hook
  to require a valid BUDGET line. This is a prompt contract, not a process kill
  timer for remote Claude sessions.
* `tests/unit/land-retry-cancelled-schedule.test.mjs`: pin the 20-minute sweep and
  the hourly schedule strings used by the stranded and reclaim jobs.
* `scripts/lib/filer-close-rates.test.mjs`: attribute filings from explicit
  footers, require verified landings, preserve unknown evidence, and bound reads.

## Review and scope

The card records a six-reviewer plan review and owner approval on 2026-10-19.
Its revised plan preserves the real landed-card closers, the stranded-ref
resumer, main-infra-rerun, and digest-autofix. The land fail-fast decision was
split into BRO-5719. No watcher deletion or filer shutdown is authorized by
the earlier estimate of 84 cards alone.

Acceptance is already runnable on main. CI runs all imported suites individually.
The batch entry point is an
acceptance shim, exempt from duplicate CI execution in
`scripts/audit-orphan-tests.js`. The batch entry point is also excluded by
`scripts/lib/unit-test-collection.js`, following its existing shim convention.

## Operational evidence still required

Local historical snapshots cannot establish current per-source rates.
Do not disable any filer from a
historical snapshot or infer that zero candidates exist today.

Re-measure the approved 14-day per-filer close-by-land-commit rates with current
attributed cards. A source may switch to digest-only only below 25%, after its
digest row is confirmed to still queue the work. Digest-autofix stays enabled.
The 2026-10-19 zero-candidate cleanup result is historical evidence only.
Current throughput, the conditional filer decision, and the runner's landing
evidence remain necessary before closing the full card.

This acceptance command makes no paid fetches, LLM calls or service API calls.

## Read-only filer measurement (2026-11-28)

Run `node scripts/board-report.js --filer-rates` in a credentialed environment.
This opt-in JSON report is not a VERIFY command for closing the full card.
It reads all states, including archived cards, created in the last 14 days.
This is a rolling filing cohort, not an age-adjusted success estimate: younger
cards have had less time to land. Inspect age and sample size before acting.

The writer of source attribution is `scripts/lib/linear-issue-create.js`, which
stamps `card-dedupe.sourceFooter()`. The report consumes that same footer parser.
Title-based inference remains appropriate for the existing descriptive inflow
report, but cannot support a filer shutdown. Missing attribution is counted
separately. Done cards count as landed only when the shared Done evidence
verifier confirms main ancestry and issue attribution. Unknown state, missing
proof, capped comments, or a failed lookup suppress the source's rate. Missing
pages, repeated cursors and malformed connections fail with exit 3.

The report changes no cards, filers, schedules or private records. Digest-autofix
is marked protected. Below 25% is a measurement, not authorization to switch off
a filer: its digest row must still queue the work. Current live throughput and
the original BRO-5668 watcher inventory remain separate unfinished work.

Cost: no paid fetches or LLM calls. Per invocation, at most 30 Linear pages
(60 HTTP attempts with retries), plus 200 distinct GitHub evidence reads.
Evidence is cached across cards. Exhausting the cap yields unknown evidence.
This flag is not called by a cron; ordinary board reporting makes no new reads.

Plan review was performed in-session using the six checklist lenses, not by an
independent model panel. The resulting constraints were explicit attribution,
verified landings, incomplete-data handling, bounded shared reads, and an opt-in
report without automatic shutdown. The existing owner-approved scope remains.

## Current worker evidence (2026-11-28)

Before editing, HEAD and origin/main both resolved to `25475dde8af` and the batch
acceptance passed 123 tests. The retired throughput command failed with
`Could not find`. `git log -S 'verify-bro-5384-codex-throughput.test.mjs'
--oneline -5` could not inspect missing historical blobs: git reported
`Unable to create temporary file .../.git/objects/pack/tmp_pack_XXXXXX:
Read-only file system`, followed by `index-pack failed`. No inference of absent
implementation is made from that history failure.

Before this change, `node scripts/board-report.js --filer-rates` exited 2 with
`unknown argument: --filer-rates`. It now reaches the reporting path and exits 3
with `UNVERIFIABLE: LINEAR_API_KEY not set in .env or environment` here. Live
measurements have not been obtained and no source has been disabled.

Real-data replay used `data/audit/linear-issue-snapshot.json`, taken on
2026-08-26. Of 807 input cards, 617 fall within its historical 14-day window and
190 fall outside. Existing title heuristics would attribute 130 to digest-autofix,
13 to alert-router and 2 to ci-red; the new report correctly records all 617 as
unattributed because none carries a footer. Examples: BRO-2297, BRO-2421 and
BRO-2390. At today's date all 807 are outside the window. Zero records changed;
this snapshot cannot substitute for current live evidence.

RULE21: Reverting the explicit-footer safeguard to `inferCardSource(card)` made
the class guard fail (15 passed, 1 failed). Restoring it passed 16/16. The tests
also cover thresholds, partial reads, missing evidence, canceled/reopened cards,
real evidence verification, private-output exclusion and the request cap.

COUSINS search:
`grep -rnE 'verify-bro-5384-codex-throughput|close.by.land|close.rate|parseSourceFooter|summarizeInflowBySource' src/ scripts/ data/ tests/ .github/`.
It found the existing inflow summary, the shared attribution parser/writer, and
historical stale-command audit records. No other per-filer landing-rate report
exists. Historical records were preserved; the retired probe was not recreated.

The watcher scan found the existing event-triggered land retry with a 20-minute
backstop and hourly stranded pass, plus distinct acceptance/evidence and infra
rerun jobs. The original assessment's duplicate-watcher names were not available
locally and its linked artifact was inaccessible, so this does not establish
that duplicate watchers are gone. No workflows changed.

`node --test scripts/batch-session-optimization.test.mjs`: 139 tests passed.
`node --test --test-timeout 300000 scripts/lib/filer-close-rates.test.mjs`:
16 tests passed. Related regression command: 358 tests passed.

The existing board-report `main()` was also exercised with the real snapshot
through its injected GraphQL client: Backlog 550 input / 459 in-window,
In Progress 147 / 103, and In Review 91 / 36. All three returned exit 0,
counted every in-window card as unattributed, and emitted zero source-rate rows.
This tests the full command path offline, not the live Linear schema or service.

`GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`
completed in 199 seconds. Its log reported only missing `actionlint` (exit 127;
lint-workflows gate exit 1). All other blocking audits passed, including test
collection and top-level script dependency coverage. Actionlint was explicitly
allowed to be unavailable for this worker. `git diff --check` passed.

The skeptic command, `node scripts/lib/skeptic-review-stop.mjs --ship-check`,
reported `session transcript not found`; that is not a completed review.
Current service responses and operational measurements remain untested here.
An independent in-session code reviewer found no P0/P1 issues and reran the
filer and shared evidence suites: 48 passed. No independent multi-model review
or production verification is claimed.

```sh
node --test --test-timeout 300000 tests/unit/morning-digest-action.test.mjs tests/unit/done-evidence-verify.test.mjs tests/unit/linear-brain-done-gate.test.mjs tests/unit/linear-done-gate.test.mjs tests/unit/linear-session-done-gate.test.mjs scripts/batch-session-optimization.test.mjs scripts/lib/filer-close-rates.test.mjs scripts/lib/linear-cmd-execution.test.mjs scripts/lib/done-evidence-audit.test.mjs scripts/lib/board-categories.test.mjs
```

## Historical worker validation (2026-11-16)

The carried throughput alias passed 117 offline tests without measuring
throughput. It has been deleted along with its never-CI exemption. Running
`node --test scripts/verify-bro-5384-codex-throughput.test.mjs` now exits 1 with
`Could not find`. This prevents a misleading pass for BRO-5485, which also
names that file (`docs/audits/bro-7394-verify-path-triage.md:92`).

At that attempt, `git cat-file -e origin/main:<path>` reported both acceptance
filenames absent on main. `git log -S 'verify-bro-5384-codex-throughput.test.mjs'
--oneline -5 -- scripts/audit-orphan-tests.js
scripts/verify-bro-5384-codex-throughput.test.mjs` identifies the carried
BRO-5673 attempt as the alias's source. The existing batch suite exercises
production behavior; no routing, budget, filer or watcher logic changes here.

Running `node scripts/audit-orphan-tests.js --json` on the real repository
before and after this correction gives 2,641 versus 2,640 test files, with
2,592 registered in both and zero orphans. Exactly one exemption record is
removed, for the deleted alias. The batch shim and the live OAuth probe remain
exempt, and every other audit field is identical.

Commands and results:

* `node --test scripts/batch-session-optimization.test.mjs`: 117 passed.
* The related regression command below: 296 passed.
* `node scripts/audit-orphan-tests.js --json`: no orphans or manifest problems.
* `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`:
  exit 0, `lint-workflows: all gates green`; read `lint-workflows.log`.
  Actionlint is unavailable here and remains a CI check.
* `git diff --check`: passed.

```sh
node --test --test-timeout 300000 scripts/audit-orphan-tests.test.mjs scripts/lib/colocated-test-ci-coverage.test.mjs scripts/lib/autonomous-triage-core.test.mjs tests/unit/ci-manifest-no-dated-probes.test.mjs tests/unit/test-file-locations.test.mjs tests/unit/test-manifest-integrity.test.mjs tests/unit/land-preflight.test.mjs tests/unit/card-premises-auditor.test.mjs scripts/tests/trunk-status.test.mjs scripts/tests/enrich-card-acceptance-fallback.test.mjs tests/unit/autonomous-acceptance-recheck.test.mjs tests/unit/coverage-guard-wired.test.mjs tests/unit/owner-judgment-limbo-guard.test.mjs tests/unit/recheck-comment-rank.test.mjs tests/unit/glob-based-manifest.test.mjs scripts/lib/test-yml-manifest-paths.test.mjs
```
