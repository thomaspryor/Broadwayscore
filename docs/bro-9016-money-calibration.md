# BRO-9016 verification

## Retry: remove the three new land-check failures

The first attempt made queue and merge helpers depend on the Gemini execution module just to inspect lifecycle triggers. That pulled the usage ledger's writes and Gemini credentials into read-only audits and unrelated scheduled queue steps. The cost-reader inventory also rejected the new raw pending-row writer.

The retry extracts the unchanged date, selection and completion functions to `scripts/lib/commercial-lifecycle.js`. The queue, merge, sweep and research callers now import those functions from that pure module. Only the research executor imports `commercial-lifecycle-research.js`. The cost-reader inventory registers that module under its existing raw-writer exception: it validates and stores cited dollar amounts in held pending rows, and performs no cost-model calculations. No cost math, selection rules, budgets, workflows or private data changed in this retry.

Checklist evidence:

- **a. Real data before/after:** compared the committed selector and extracted selector over all 6,344 shows and 483 commercial records, on December 8 and each valid opening date plus 89, 90, 104 and 105 days. All 29,764 comparisons were identical. The current queue still has 14 lifecycle candidates. Stranger Things selects its January 3 closing milestone; Hamilton selects nothing because it is recouped; Paranormal Activity selects its closing milestone today and day 90 when its closing milestone is marked complete. Zero commercial records changed.
- **b. Root callers:** `commercial-queue.js` and `merge-commercial-data.js` imported the Gemini module for `isLifecycleTrigger`. Both read-only audit failures followed the merge registry into that module. `queue-commercial-research.js` and `sweep-pending-commercial.js` were the other pure callers; all four now use the extracted module.
- **c. Main comparison:** `origin/main` and `HEAD^` are `1cb6a215715c4e298ba86c511cf2ad32d21831f0`. Temporarily replaying its script implementations made all 34 reported-failure checks pass. The committed attempt had 31 passes and three failures. `git log -S 'researchLifecycle' --oneline -5` found `6ea2505adbd`; older partial-clone history could not be fetched because the shared git object store is read-only. Original source-precedence work and the Gatsby plan remain necessary and unchanged.
- **d. Wiring:** `rg -n 'commercial-lifecycle' scripts tests/unit/commercial-lifecycle-research.test.mjs` finds the new module at all five production callers and in the research parser's date validation. The existing daily queue and weekly research schedules remain the callers.
- **e. Cost:** this retry adds zero paid fetches, LLM requests or API calls per run. Lifecycle research still makes one grounded Gemini generation per selected milestone, bounded by existing run and weekly budgets. No live paid request was made during this retry.

Verification commands:

```sh
node --test --test-timeout 300000 tests/unit/cost-for-week.test.mjs tests/unit/workflow-secret-gaps-budget.test.mjs scripts/lib/safe-form-allowlist.test.mjs tests/unit/commercial-lifecycle-research.test.mjs
```

With retry production files and the inventory change reverted: **39 passed, four failed** (the three reported blockers plus the new graph guard). With the fix restored: **43 passed, zero failed**. Secret gaps returned from **160 to 153** without raising the budget or adding secret exemptions. The safe-form allowlist and its baseline were not relaxed.

```sh
grep -rlE 'commercial-lifecycle|commercial-queue|merge-commercial-data|workflow-secret-scan|deep-research-commercial|queue-commercial-research|sweep-pending-commercial|weekly-running-cost-readers' tests scripts --include='*.test.*' > /tmp/bro9016-test-list.txt
node --test --test-timeout 300000 $(cat /tmp/bro9016-test-list.txt) tests/unit/money-monthly.test.mjs tests/unit/pending-fix-plans.test.mjs tests/unit/commercial-cost-precedence.test.mjs tests/unit/workflow-secret-gaps-budget.test.mjs scripts/lib/safe-form-allowlist.test.mjs tests/unit/llm-usage-install-coverage.test.mjs
node --test --test-timeout 300000 tests/unit/money-monthly.test.mjs tests/unit/pending-fix-plans.test.mjs
node scripts/queue-commercial-research.js --closing --dry-run
git diff --check
```

Results: **420 passed, zero failed** across the dependent suite; the separate acceptance/plan run passed **30/30**; queue dry-run passed with the same 14 candidates; diff check passed. The npm acceptance wrapper ignores filenames and launches every unit batch, as established in the initial attempt below, so the named-file test was run directly. No TypeScript files were changed.

`GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet` completed in 256 seconds. Inspection of `/tmp/gauntlet/lint-workflows.log` found only the permitted missing tool failure: `actionlint: command not found` (exit 127). All other gates passed. The temporary gauntlet directory was removed after inspection. Final `git status --short` contained only the ten intended retry files, including this report; no generated data needed restoring.

An independent local diff review found no blocking issues. External model review was unavailable because `OPENAI_API_KEY` and `GEMINI_API_KEY` are missing. The skeptic command reported `session transcript not found`; it did not count as a review. Nothing was committed, pushed or deployed. The Linear claim attempt failed with `LINEAR_API_KEY not set in .env or environment`.

LENSES:
1. Pattern: the repository-wide import search found all four pure caller cousins; fixed.
2. Edges: the 89/90/104/105-day real-data replay found zero changed selections; no additional issue.
3. User impact: the queue CLI comparison was identical except `updatedAt`; held pending rows remain the output.
4. Data/infra: the secret audit returned to 153; existing missing research workflow wiring remains recorded below.
5. Prevention: the real dependency scanner catches the reverted fix; no extra memory or backlog item is needed.

RULE21 cousin search:

```sh
grep -rnE 'commercial-lifecycle-research|llm-usage-install' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts --exclude-dir=node_modules
```

149 matches after the fix. The four pure caller cousins were fixed; the remaining execution-module import belongs to the paid research consumer. The new graph guard calls the real transitive dependency scanner and reports only the forbidden dependency name, never the scanned source contents.

CLASS-GUARD: tests/unit/commercial-lifecycle-research.test.mjs

The existing December 8 Waltz measurement remains **38% across 93 rows and 10 shows**, as of December 1. This retry does not alter the fit model. The original remaining workflow wiring, Gatsby plan application and Linear posting items listed below still apply.

## Finding and change

The Waltz scraper already refused a record labeled producer-confirmed or trade-reported. However, pending research could replace that cost and relabel it deep-research. The next Waltz run could then replace it. The pending application now preserves the reported amount, citation, methodology, basis and estimate flag when an incoming figure lacks reported evidence or is explicitly estimated.

New Reddit/Waltz figures go to `analystWeeklyCost`, `analystWeeklyCostSource` and `analystWeeklyCostAsOf`. The scraper, weekly updater and pending applier use that separate quantity. Dated historical anchors remain intact; the existing cost-for-week reader already prioritizes reported anchors over Reddit anchors.

`data/pending-fixes/bro-9016.json` restores Gatsby's producer-confirmed provenance. The amount is still $900,000. The public source is [Kwon Mee-yoo's April 30, 2024 Korea Times report](https://www.koreatimes.co.kr/lifestyle/arts-theater/20240430/shin-chun-soo-brings-fresh-vision-of-the-great-gatsby-to-broadway). The plan has four actions and passed preflight. Its generator could not stage it because the git index is read-only; the generated file remains in the working tree, explicitly included by `.gitignore`. No private input was changed.

The existing daily `queue-commercial-research.js --closing` call now also queues the first observed future closing date and days 90 through 104 after opening. This includes a one-time catch-up for existing announced end dates, including limited-run ends. A closing milestone takes priority over day 90. Completed milestones survive queue merges and pending-row releases. The existing research consumer uses Gemini with Google Search for these milestones and holds cited results in pending review. It records no financial result or research-attempt metadata on the commercial record. Invalid responses and missing credentials retain the queue; successful explicitly empty research is recorded as held no-data. Legacy queue producers cannot downgrade a pending milestone to ordinary research.

## Fresh fit measurement

`node scripts/scrape-boring-waltz-costs.js --dry-run` fetched 196 archive posts and printed:

```text
Model fit: 1103 usable rows (93 in the trailing window), overall 38% inside (to 2026-12-01) [dry run, not written]
Matched: 45
```

The trailing window contains 10 shows. The pre-change December 8 audit also reported 38% across 93 rows and 10 shows. This is profit-range fit at Waltz's own posted costs, not the percentage of shows whose estimated nut matches his estimate. The unchanged `waltz-model-fit.js` does not read `commercial.weeklyRunningCost`, so restoring Gatsby's citation cannot improve this metric. No fit/model constants were adjusted to manufacture an improvement.

## Required checklist

- **a. Real data:** replayed the original and changed writer against all 45 real records with posted Waltz anchors. Before: zero current nut updates because the latest estimates were already present. After: zero nut updates and 45 separate analyst values. Gatsby remains $900,000; Death Becomes Her remains $900,000; Buena Vista Social Club remains $700,000. All four current pending rows retain identical nut bundles. A lower-source overwrite replay against 39 actual reported-cost records now preserves their bundles; examples: Hamilton $643,000, Wicked $1,000,000, Chicago $600,000. That replay is a guard probe, not 39 private-data repairs.
- **a. Lifecycle data:** the original closing queue returned no recently closed TBD shows. The new selector identifies 14 existing open/previews shows with future end dates on December 8. Examples: Schmigadoon, Stranger Things, Operation Mincemeat. A replay of Paranormal Activity on its 90th day selects day 90 after the closing milestone is complete; it is outside that window at day 105.
- **b. Actual writers:** `scrape-boring-waltz-costs.js` calls `waltzCostPatch`; `update-commercial-data.js` calls `applyChanges`; `apply-commercial-pending.js` and batch research use `buildCommercialEntry`. Changes are at these writers, not display readers.
- **c. Main:** HEAD and origin/main both resolved to `1cb6a215715c4e298ba86c511cf2ad32d21831f0`. Running the new class guard with the original HEAD implementations restored produced three failures; restoring the fix produced three passes. `git log -S 'reddit-standard' --oneline -5 -- scripts/lib/waltz-cost-gap-fill.js` could not complete because lazy fetching requires a writable shared git object store (`Read-only file system`, `index-pack failed`). The executable comparison establishes that this checkout's main was not fixed.
- **d. Wired:** `rg -n 'lifecycleCandidates|researchLifecycle|lifecyclePendingRow|completeLifecycle|analystCostPatch|decideWaltzCostWrite|waltzCostPatch' scripts/queue-commercial-research.js scripts/deep-research-commercial.js scripts/scrape-boring-waltz-costs.js scripts/update-commercial-data.js scripts/lib/commercial-apply-gate.js` finds every new entry point at existing callers. `update-show-status.yml` already invokes the queue daily; `commercial-weekly.yml` consumes it. No workflow was edited.
- **e. Cost:** zero live paid research or scraper-provider calls in this session. The archive read is free. Each due milestone adds one Gemini grounded generation request, with no in-call retries. Failed milestones retry on a later scheduled run. The existing max-shows, run-dollar and weekly-dollar budgets bound the consumer. Grounding/token spend uses the existing usage ledger. No Bright Data, ScrapingBee or Browserbase calls were added.

## Verification commands and results

- `npm run -s test:unit -- tests/unit/money-monthly.test.mjs`: invoked, then interrupted (exit 130). `run-unit-tests.js` ignores filename arguments and starts the whole unit batch. The direct named-file command below verifies this card without running that entire batch.
- `node --test --test-timeout 300000 tests/unit/money-monthly.test.mjs tests/unit/pending-fix-plans.test.mjs`: 30 passed, zero failed.
- `node --test --test-timeout 300000 tests/unit/commercial-cost-precedence.test.mjs`: original HEAD files restored temporarily: zero passed, three failed, exit 1. Fix restored in a finally block: three passed, zero failed, exit 0.
- `node --test --test-timeout 300000 $(cat /tmp/bro9016-test-list.txt)`: 46 affected/dependent test files, 834 passed, zero failed. The list is the union of `grep -rl` results for `waltz-cost-gap-fill`, `commercial-apply-gate`, `commercial-queue`, `commercial-lifecycle-research`, `update-commercial-data`, `deep-research-commercial`, `queue-commercial-research`, `scrape-boring-waltz-costs`, `sweep-pending-commercial`, `merge-commercial-data`, plus the card and pending-fix tests. No full unit batch was completed.
- After the final retry-validation and completion-timestamp changes: `node --test --test-timeout 300000 tests/unit/commercial-lifecycle-research.test.mjs tests/unit/commercial-cost-precedence.test.mjs tests/unit/merge-commercial-data.test.mjs tests/unit/commercial-queue.test.mjs`: 107 passed, zero failed.
- `node scripts/queue-commercial-research.js --closing --dry-run`: passed; 14 lifecycle candidates, no writes.
- `node scripts/scrape-boring-waltz-costs.js --dry-run`: passed; fresh fit above, no writes.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`: the first pass found a venue-write false positive in prompt construction; corrected and `node scripts/audit-venue-write-guard.js` now reports zero new violations. Final pass has only the missing `actionlint` tool (exit 127), which this worker's instructions permit ignoring.
- `git diff --check`: passed. No TypeScript or UI files changed.

## RULE21

COUSINS search command:

```sh
grep -rnE 'weeklyRunningCost.*=|weeklyRunningCost:|reddit-standard|closing-announcement|day-90' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts --exclude-dir=node_modules
```

It returned 2,266 lines. Relevant writer cousins were the weekly updater and pending applier; both are fixed. Queue merge and low-confidence requeue paths also needed lifecycle-preservation fixes. Other matches were historical data, tests and readers.

CLASS-GUARD: tests/unit/commercial-cost-precedence.test.mjs

REMAINING: Wire GEMINI_API_KEY into the research steps in commercial-weekly.yml and deep-research-commercial.yml; workflow edits are outside this worker's scope. Live Gemini research was not attempted without this wiring.

REMAINING: The runner must apply the generated Gatsby pending-fix plan after landing.

REMAINING: Post the fresh 38% fit result to BRO-9016. Linear access is unavailable (`LINEAR_API_KEY not set in .env or environment`); this report preserves the result for the runner.
