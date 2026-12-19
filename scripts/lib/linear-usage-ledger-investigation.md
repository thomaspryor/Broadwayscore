# BRO-8857: Linear allowance investigation

## Attributed (2026-12-07, from the Mac's `.linear-usage-ledger.jsonl`)

`node scripts/linear-usage-report.js --file=.linear-usage-ledger.jsonl --hours=10` on the Mac main checkout:

| Caller | Requests/hour | Share | 429s |
| --- | ---: | ---: | ---: |
| bsc-reconcile.js (launchd, 5-min tick) | 1188 | 78.5% | 291 |
| dispatch-watchdog.js | 208 | 13.8% | 59 |
| reconcile-dead-completions.js (6h) | 101 | 6.7% | 5 |
| everything else | <15 | <1% | 2 |

Every ~40 min from 18:14Z to 01:39Z, one bsc-reconcile run made 1,304-1,327 requests (`query issue` = 1,299-1,322) over 28-46 minutes, about 35/min. Runs in between made 7.

Cause: `sweepLinearStartedZombies` called `getIssue` once for each of 1,250 job-done ledger candidates; only 5 were still started. Its 6h interval and carried `cycleDone` live in `data/audit/linear-zombie-sweep-state.json`, which was git-tracked and frozen at the 2026-10-22 commit. Each `reset --hard origin/main` of the Mac main checkout restored that copy, so every tick after a reset started a full sweep.

Fix: one paginated listing of started issues gates the per-card reads (1,300 → 1 + about 5 per sweep). A failed listing ends the tick with no fallback. Both sweep state files are now gitignored. `tests/unit/linear-request-accounting.test.mjs` pins the sweep's request count through the real client and shared ledger. The dispatch-watchdog share was cut separately on `land/bro-8857-linear-refresh-gate`.

## Earlier notes (before attribution)

The sustained drain is **not yet attributed**. The evidence below identifies some callers and rules out specific runs, but does not establish the caller spending roughly 40 requests/minute. No speculative throttling or alert suppression was added.

## Observed requests

[Codex run 47690230789, job 146210793977](https://github.com/thomaspryor/Broadwayscore/actions/runs/47690230789/job/146210793977), fetched through GitHub's job-log API:

| UTC on 2026-12-06 | Caller | Requests | HTTP 429s | Remaining / limit |
| --- | --- | ---: | ---: | ---: |
| 19:18:06 | auth-store.js | 1 | 0 | 20 / 2500 |
| 19:21:19 | auth-store.js | 1 | 0 | 17 / 2500 |
| 19:21:28 | auth-store.js | 1 | 0 | 15 / 2500 |
| 19:23:14 | daily-runner.js | 29 | 2 | 2 / 2500 |

All four rows were already emitted by BRO-8845's `[linear-ledger]` logging, with workflow `Codex card runner#run`. The daily runner recorded `query issue=28,query issues=1`, including two retries at 19:18:50 and 19:19:50 with a 60-second delay. Total observed: **32 requests, 2 rate limits**. These counts do not explain the full drain, and this run predates the card's 23:19 observation window.

The job API showed all three evening lane runs' `night` jobs skipped:

- [47684156081](https://github.com/thomaspryor/Broadwayscore/actions/runs/47684156081)
- [47684104173](https://github.com/thomaspryor/Broadwayscore/actions/runs/47684104173)
- [47684007827](https://github.com/thomaspryor/Broadwayscore/actions/runs/47684007827)

The first run's `night-wait` log at 18:18:15 explicitly said `sleep-chain (lane starts in 432 min; chaining)`. A workflow showing as in progress was not evidence that its alert-producing night loop was running. The lane also deduplicates signals before notifying in `scripts/lib/opening-night-lane/lane-runner.js:613` and only calls the notifier when new signals exist at line 645.

[Cron-health run 47693254661](https://github.com/thomaspryor/Broadwayscore/actions/runs/47693254661) completed successfully. Its backup, stale-critical and chronic-stale escalation steps were skipped. Its job log contained no `[linear-ledger]` entries. This is not a count of all cron-health runs or all external callers.

The 23:38 Codex run was still active when inspected. Its [job 146296991684](https://github.com/thomaspryor/Broadwayscore/actions/runs/47717456033/job/146296991684) log download returned HTTP 404 `BlobNotFound`. No live Linear request was possible in this checkout: `LINEAR_API_KEY` was unavailable. Mac and other cloud-container process logs are not available here.

## Change and RULE21 evidence

The shared ledger already counts retries, network failures and GraphQL rate-limit bodies. Both `scripts/lib/linear-client.js:92` and `scripts/lib/linear.js:181` call its `trackedFetch`. However, it emitted its log and file row only at process exit. Long-running and killed processes therefore withheld their identity during an incident.

`scripts/lib/linear-usage-ledger.js` now emits a small `[linear-request]` JSON event as each attempt completes, also outside GitHub Actions. It contains the script/workflow/job caller, cumulative request count, operation label, status, remaining allowance and rate-limit count. A GraphQL-only rate-limit event updates the rate-limit count without counting another HTTP request. Request variables, headers, keys and comment bodies are excluded. Logging failures cannot change transport results. `LINEAR_USAGE_LEDGER_DISABLED=1` suppresses these logs as well as exit output.

The existing exit ledger remains unchanged. The request prefix is deliberately different: `linear-usage-report.js` aggregates exit rows and ignores live cumulative diagnostics, so totals are not doubled. This change adds **zero network, paid fetch or LLM calls**, including for cron callers. It does not claim a reduction in API usage.

The new `tests/unit/linear-request-accounting.test.mjs` requires the real library transports. It covers retries, both transports, network failures, GraphQL rate limits, local logging, opt-out, fail-open logging and sensitive-value exclusion. The existing unit collector returns `collected: true` for the new path.

Reproduction and verification:

- `node --test tests/unit/linear-request-accounting.test.mjs` initially failed because the file was absent. With the new test and original implementation, it failed `0 !== 3`: no events existed before exit. Repeating the reversion with the final four tests produced 3 failures and 1 pass. Restoring the implementation produced 4 passes.
- `node --test --test-timeout 300000 tests/unit/linear-request-accounting.test.mjs scripts/lib/linear-usage-ledger.test.mjs tests/unit/linear-client-backoff.test.mjs tests/unit/linear-graphql-rate-limit.test.mjs` passed all 42 tests.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet` completed in 219 seconds. The lint gate reported one failure: `actionlint: command not found` (exit 127). All other checks completed without a hard failure; existing advisory findings remained. Read `/tmp/gauntlet/lint-workflows.log` before removing the temporary directory.
- `git diff --check` passed. Final status contains only the ledger, its new acceptance test and this investigation.
- Real-input replay: fed the three successful auth-store quota observations above through the original and changed `recordRequest`, using the original source loaded from `git show HEAD:scripts/lib/linear-usage-ledger.js`. Both versions counted 3 requests and minimum remaining 15. Before-exit log lines changed from 0 to 3. This was an offline replay of recorded observations, not a live API test. **Private data records changed: 0.**
- Main already contains the accounting and load cuts from commits `7c6aaed8d57` and `a0b0ca6d995` (BRO-8845). `git show origin/main:scripts/lib/linear-usage-ledger.js` confirmed the exit-only implementation; `git ls-tree origin/main tests/unit/linear-request-accounting.test.mjs` returned no file. The requested `git log -S 'trackedFetch' --oneline -5 -- scripts/lib/linear-client.js` could not finish because a historical blob was missing from this partial checkout. Path history and the main source were readable.

Cousin search:

```sh
grep -rnE 'trackedFetch|recordRateLimitedBody|linear-ledger|api\.linear\.app' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts
```

It found both worker transports sharing the ledger, so the change covers both without duplicating instrumentation. It also found the separate web request handlers `src/lib/owner-decision-page.ts` and `src/app/api/autonomous-action/route.ts`, which do not use this Node process ledger. No evidence in the available logs attributes the drain to those handlers. They remain outside this patch's accounting coverage.

## Remaining

- Obtain request counts from the incident-window callers, especially long-running Mac/cloud workers, identify the sustained source, and make an evidence-based load reduction. The observed 32 requests do not meet this criterion.
- Verify fleet load stays well under 2,500/hour after that fix. Per-process telemetry is not a fleet budget or a global quota guard.
- Publish the evidence to BRO-8857 and land through the runner. No successful Linear write or landing occurred in this checkout.
