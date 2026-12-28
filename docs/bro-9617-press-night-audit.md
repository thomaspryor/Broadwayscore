# BRO-9617: December 18 press-night audit

Rechecked December 22, 2026. Both nights remain UNKNOWN. Neither is recorded as clean.

The Guardian review does not need restoration. Taylor Mac's committed record contains a live Brian Logan row and an earlier dropped unknown-byline row for The Guardian. Its file snapshot marks `guardian--brian-logan.json` as includable and `inCoreAtEnd: true`. The supplied core-data copy also contains that named review. The existing stability check already says `PASS: 1 drop(s), all restored or still live under a corrected byline`. No review fields were changed.

Both shows' +2h references, captured just after 23:00 UTC on December 18, contain `count: 0`, `coverage: null`, and `censusNote: "archive only"`. Their end references have the same problem. File inclusion and a live review count do not establish an independent census denominator.

The archive checkout is absent in this worker. Previously `buildPressNightCensus()` silently returned `no-census-yet` and `archive only` in that situation. It now uses the existing archive preflight, validating only the directories for the selected market before building the census. A failed reference rebuild exits before writing; capture-reference records an error; the watchdog retains its previous census. A complete checkout with no roundup for a particular show still returns `no-census-yet`.

This guard fixes a demonstrated diagnostic failure. It does not prove that a missing checkout caused the historical references: the probe workflow already checks out the archive before both captures. Off-West End routing also already selects the London sources. No speculative routing change was made.

Available later audits cannot establish the missing historical denominator. `data/audit/aggregator-coverage.json`, generated December 21, reports no usable rows in its monitored sources for either show. That report monitors NYC sources, so it cannot establish the absence of London roundups. The December 21 `serp-census-recall.json` reports scoped/naive/on-disk counts of 3/2/8 for Taylor Mac and 0/0/30 for Private Jones. Those later URL sets include non-reviews and cannot be substituted for a +2h census.

Checklist evidence:

- **a. Real inputs:** called the real `buildPressNightCensus({showId, show, market: show.category, noFetch: true})` before and after on Taylor Mac, Private Jones, and Fly, You Fools! Previously all three returned count 0, `no-census-yet`, `archive only`. All three now reject with `Aggregator archive directory unavailable: <checkout>/data/aggregator-archive`. Three diagnostic results changed; zero historical records or review records changed. Actual `--rebuild-reference --no-fetch` CLI runs against scratch copies of all three records exited 1 and left their bytes unchanged.
- **b. Writer:** `scripts/press-night-record.js` calls `buildPressNightCensus()` for both capture-reference and rebuild-reference. The fix is in that shared builder, before reference construction, rather than in verdict grading.
- **c. Main:** the runner's fresh-main acceptance result is UNKNOWN, and this checkout reproduces it. Guardian stability already passes and was left unchanged. `git log -S 'no-census-yet' --oneline -5` could not finish because the partial clone tried to fetch missing objects into the read-only shared `.git`. Retrying with `GIT_NO_LAZY_FETCH=1` and a file filter also failed with `could not fetch ... from promisor remote`. No claim is made about the historical fixing commit.
- **d. Wiring:** `rg -n 'buildPressNightCensus' scripts/press-night-record.js scripts/lane-watchdog.js` finds the existing callers at lines 209-210 and 65-67. The probe workflow already invokes capture-reference at +2h and end. No new executable or workflow was added.
- **e. Cost:** zero new paid fetches, LLM calls, or API calls per run. The guard adds filesystem checks inside existing probe/watchdog runs, with no new cron.

Verification commands and results:

```sh
node scripts/press-night-record.js --show=taylor-mac-holiday-sauce-off-west-end-2026 --night=2026-12-18 --check
node scripts/press-night-record.js --show=private-jones-off-west-end-2026 --night=2026-12-18 --check
```

Both exit 1 before and after: first-live PASS; coverage-2h UNKNOWN; same-night-completeness UNKNOWN; stability PASS; optional coverage-end UNKNOWN.

```sh
node --test --test-timeout 300000 tests/unit/press-night-census-archive.test.mjs
```

With only the preflight call reverted, 2 pass and 2 fail. With it restored, 4 pass and 0 fail. Cases cover absent checkout, missing source directory, a file in place of a source directory, legitimate absence of a show's roundup, London/NYC market-specific requirements, and preserving a genuinely missing outlet in an available census.

```sh
node --test --test-timeout 300000 tests/unit/press-night-census-archive.test.mjs tests/unit/t1-archive-preflight.test.mjs scripts/lib/review-census.test.mjs scripts/lib/press-night-record.test.mjs scripts/press-night-record.test.mjs tests/unit/lane-watchdog-census-inbox.test.mjs
node --test --test-timeout 300000 tests/unit/lane-auto-fallback.test.mjs
```

These runs passed 260/260 and 30/30 tests respectively.

The remaining 28 test files found by `rg -l 'press-night-record' tests scripts --glob '*.test.*'`, excluding the three already run above, were run with:

```sh
xargs node --test --test-timeout 300000 < .tmp-bro-9617/remaining-tests.txt
```

All 337 tests passed, for 627 passing tests across the related files. Scratch files were removed after verification.

```sh
GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet
```

Read `/tmp/gauntlet/lint-workflows.log`. The gate reports exit 1 only for absent scanners: `actionlint: command not found` (exit 127) and `gitleaks-code-paths scanner-missing` (exit 1). Every other gate passed, including new test collection and dependency/path coverage. No TypeScript files changed. `git diff --check` passed.

Live lookups attempted:

```sh
node scripts/codex/lookup.js linear comments BRO-9617 --limit 10
node scripts/codex/lookup.js gh runs --workflow press-night-probe.yml --limit 10
```

Both answered `UNAVAILABLE: the look-up helper is not running in this run. Report the live step as REMAINING.` Historical workflow logs and any newer card corrections could not be checked through the supplied live interface.

RULE21: the shared builder now exposes an unavailable archive instead of silently recording an ordinary absent census. Historical evidence and UNKNOWN grading are preserved.

CLASS-GUARD: tests/unit/press-night-census-archive.test.mjs

COUSINS: `grep -rnlE "sourceExtractors|buildPressNightCensus|buildCensusFromArchives|censusMarket" src/ scripts/ data/ tests/ .github/ --exclude='*.jsonl' --exclude-dir=review-texts --exclude-dir=aggregator-archive` found the same builder in the probe and lane watchdog; both receive the fix. The T1 ledger already validates the archive. Generic archive readers retain their existing permissive API. The CLI header was corrected to describe the new failure behavior.

REMAINING: recover independent census evidence for both December 18 nights from the private archive or historical capture artifacts, rebuild their references, and rerun both acceptance checks. Neither census can be inferred from the reviews already ingested or from today's listings alone. The worker has no archive checkout or live lookup service.

REMAINING: retry the two unavailable live lookups above to inspect historical probe failures and newer card comments.
