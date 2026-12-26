# BRO-6751 cadence recheck, 2026-11-28

The existing throughput fixes are present. The current overdue check passes,
but the card still names a nonexistent test. There is also a code defect:
the shared verification allowlist rejects the replacement command that the
November 16 report specifies. This change admits that exact read-only check:

```sh
node scripts/slow-market-grade.js --last-year --max-overdue-pct=5
```

The population and threshold are fixed in the safe form. No scheduler,
freshness, scoring, workflow or private data changes are needed for this fix.
`SAFE_CHECK_DESCRIPTION` documents the command for existing callers.

## Real data and main

The local audit was generated at `2026-11-28T21:44:55.920Z`. Before and after
this change, the command reports `35/1386 = 2.5%`, below the strict 5% ceiling.
Comparing all 1,386 records found zero grade changes and zero overdue changes.
Three examples, unchanged before/after:

| Show | Market | Overdue |
| --- | --- | --- |
| messy-millie-off-broadway-2026 | Off-Broadway | true |
| the-lost-boys-2026 | Broadway | false |
| oh-mary-west-end-2025 | West End | false |

`git diff origin/main -- scripts/slow-market-grade.js` was empty. The current
check already passes on main's identical grader. `git log -S 'max-overdue-pct'
--oneline -5 -- scripts/slow-market-grade.js` could not finish: the partial
clone needs an older object, but its shared `.git/objects/pack` is read-only.
The command reported `fatal: index-pack failed`. No claim about a newly fixed
scheduler is based on that failed history lookup.

## Seven complete UTC days

`gh run list --repo thomaspryor/Broadwayscore --workflow audit-aggregator-gap.yml
--created '2026-11-21..2026-11-27' --limit 1000` could not run without `GH_TOKEN`.
The equivalent public REST workflow-runs endpoint returned 127 records across
two pages. Counts below use `run_started_at`, not run completion date.

| UTC date | Started | Successful | Logged show audits in successful runs |
| --- | ---: | ---: | ---: |
| 2026-11-21 | 24 | 24 | at least 510 |
| 2026-11-22 | 18 | 17 | 352 |
| 2026-11-23 | 18 | 16 | 366 |
| 2026-11-24 | 17 | 17 | 376 |
| 2026-11-25 | 17 | 17 | 418 |
| 2026-11-26 | 16 | 16 | 405 |
| 2026-11-27 | 17 | 17 | 497 |

Source: [workflow runs for the seven-day window](https://api.github.com/repos/thomaspryor/Broadwayscore/actions/workflows/audit-aggregator-gap.yml/runs?created=2026-11-21..2026-11-27&per_page=100).
The GitHub connector retrieved each run's audit-job log. Counts use the last
`Wrote audit: ... (N audited this run, ...)` line, and exclude failed runs.
123 of the 124 successful runs had this count. The
[remaining successful run](https://github.com/thomaspryor/Broadwayscore/actions/runs/44930163785)
had no parseable final count and contributes zero to the lower bound.
One failed run's logs were unavailable; two failed runs had no audit job.

Thus successful runs logged at least 2,924 show audits over seven days,
at least 23.6 per successful run (2,924 / 124), and at least 417.7 per day.
Even the lowest day, 352, exceeds the card's approximate demand of 76 + 34
audits/day by 242. These are audit events, including repeat and targeted
audits, not distinct shows or proof of every market's freshness promise.
The current overdue check measures that separate scheduler outcome.

For example, [run 46082844319](https://github.com/thomaspryor/Broadwayscore/actions/runs/46082844319)
stopped at the 24-minute budget after 19 shows and wrote that final count.
The latest local report records 29 shows audited in one run.

## Correct the card after landing

The November 16 report has VERIFY inside a paragraph, where the parser does
not treat it as an instruction. A captured test command also outranks a
later script command. Preserve both existing safeguards. Post these as two
separate, ordered comments, with the replacement on its own line:

First comment:

```text
VERIFY: retracted
```

Second comment:

```text
RECHECK-AFTER: 2026-11-28
VERIFY: node scripts/slow-market-grade.js --last-year --max-overdue-pct=5
```

The new regression test executes the real nightly selector with both no
dispatch snapshot and the old phantom snapshot. Retraction and replacement
in one comment would remain retracted. These comments are left for the runner
after landing. The required local CLI claim failed with
`LINEAR_API_KEY not set in .env or environment`; no card change was made.
The current snapshot does not establish three consecutive days below 5%.
Keep that historical criterion open. STALE is a 24-hour display measure and
is expected for weekly tiers; OVERDUE measures the scheduler's promises.
The local checkpoint keeps only the latest entry per show. Daily history is
listed in git, but `GIT_NO_LAZY_FETCH=1 git show
652cf20f027:data/audit/gap-audit-checkpoint.json` fails with `fatal: bad object`.
The November 26 (`e33a3292c13`) and November 27 (`f8ce1a92dc3`) blobs also
fail, as do their gap-report blobs. Historical `shows.json` is private and
not in those commits. Applying today's show metadata to old checkpoints
would not establish the exact historical population or scheduler promises.

## Verification and prevention

- `node --test scripts/verify-bro-6751-cadence.test.mjs`: failed before the
  change with `Could not find 'scripts/verify-bro-6751-cadence.test.mjs'`.
  No placeholder test was added.
- `node --test --test-timeout 300000 scripts/lib/check-paths.test.mjs`:
  9 passed. Removing only the new safe-form entry in the test process gives
  7 passed, 2 failed; restoring it gives 9 passed.
- The 277-test targeted run includes `check-paths`, `verify-gate`,
  `autonomous-recheck-core`, `autonomous-verify-cmd`, `acceptance-check-core`,
  `slow-market-grade`, and every test referencing `check-paths`: all passed.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`:
  finished in 677 seconds. The gate exited 1 solely because `actionlint`
  was not installed (`command not found`, exit 127). All available audits,
  including test-path and dependency coverage, passed. The harness is
  identical to origin/main, so this missing executable is not introduced
  by the change.
- The exact acceptance command exits 0 and emits 333,423 bytes. The real
  `acceptance-check-core.runVerify()` executor returns
  `{"status":"pass","detail":null}`, without ENOBUFS.
- `node scripts/audit-stale-flag-after-url-correction.js`: exit 0,
  4,990 shows scanned, 460 matches. This unrelated audit does not prove
  cadence; no private review files were changed.

The real execution chain is `autonomous-acceptance-recheck.js` through
`autonomous-recheck-core.js` / `verify-gate.js` to `check-paths.js`, with
`acceptance-check-core.js` revalidating the command at execution time.
No new function, script or cron is introduced. The admitted command reads
local files: zero new paid fetches, LLM calls or API calls per recheck.

RULE21 / COUSINS search:

```sh
grep -rn -E 'verify-bro-6751-cadence|slow-market-grade.*max-(overdue|stale)-pct|preservesVerifyCoverage|VERIFY_LINE_RE' src/ scripts/ data/ tests/ .github/ --exclude-dir=node_modules --exclude-dir=review-texts
```

Before editing: 28 matching lines in 11 files. Phantom references were in
audit history and a historical fixture. No duplicate scheduler bug was found.
The dated-window slow-market check already has a safe form and remains armed;
the obsolete STALE command is deliberately not admitted for this cadence
criterion. The registry fix applies to every caller of the shared gate.

CLASS-GUARD: scripts/lib/check-paths.test.mjs

Targeted test command:

```sh
node --test --test-timeout 300000 scripts/lib/check-paths.test.mjs scripts/lib/verify-gate.test.mjs scripts/lib/autonomous-recheck-core.test.mjs scripts/lib/autonomous-verify-cmd.test.mjs scripts/lib/acceptance-check-core.test.mjs scripts/slow-market-grade.test.mjs $(rg -l 'check-paths' tests scripts --glob '*.test.*')
```

Independent review found no blockers. External API reviewers were unavailable
(no review API credentials); the skeptic tool found no session transcript.
The plan-verdict recorder could not write the shared checkout's read-only
`.claude/review-verdicts.jsonl`. These were not reported as completed reviews.
No TypeScript or UI files changed. Changes remain in the working tree for
the runner; the shared git directory is read-only in this environment.

LENSES:

1. Pattern recognition: the repo-wide search found one shared safe-form
   registry and immutable phantom-check history; the registry is fixed.
2. Edges: regression tests reject loose thresholds, extra flags and shell
   chaining; explicit snapshot retirement still works.
3. User impact: `runVerify()` now accepts and executes the intended probe;
   live card text still needs the documented correction.
4. Data/infra: 127 run records and job logs show the throughput increase;
   historical private show metadata and checkpoint blobs remain unavailable.
5. Compounding: the existing nightly selector uses the same registry and
   receives regression coverage; no new cron or duplicate grader is needed.

REMAINING: Post the two ordered card comments after this fix lands.
REMAINING: Establish three consecutive daily OVERDUE readings below 5% using
historical checkpoints and the matching show metadata before closing the card.
