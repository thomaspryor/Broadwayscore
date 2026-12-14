# BRO-9126 opening-date verification, 2026-12-14

Prepared 37 date corrections in two pending plans and recorded eight sourced
acknowledgements. Nine advisory findings remain unconfirmed. No private data
was written and neither plan has been applied to production.

The original 54-show description is stale. This checkout has 53 advisory
too-early findings plus one strict contradiction, Frozen at Marriott. The
earlier Cinderella review-contamination plan is already applied.

## Evidence and changes

Every corrected or retained date, its original value, source URL and decision
is recorded in
[`bro-9126-decisions.json`](../../tests/fixtures/opening-dates/bro-9126-decisions.json).
Dates come from source content, never URL parsing or review-cluster inference.
Sources distinguish preview starts, postponed press nights, opening parties,
repertory performances and tour launches. A review published the next day is
not itself the press-night date.

- `data/pending-fixes/bro-9126-dates.json`: 25 date edits.
- `data/pending-fixes/bro-9126-dates-b.json`: 12 date edits.
- `data/audit/opening-date-contradiction-ack.json`: eight added acknowledgements,
  scoped to the verified stored date and the too-early direction.
- `.gitignore`: explicitly includes both new plans and this source report so
  the runner captures them.
- `tests/unit/bro-9126-opening-dates.test.mjs`: sourced fixture coverage through
  the real executor, enrichment pin restoration and acknowledgement matcher.

The plan generator's preflight reported `25/25 applied cleanly` and `12/12
applied cleanly`. Its final `git add -f` failed with `index.lock: Read-only file
system`; files were successfully generated before that step. It also could
not refresh the read-only review-texts clone. The executor must recheck each
oldValue against current private data at application time.

## Mandatory checklist

**a. Real data before and after.** The initial normal and strict audits ran on
the supplied real data. The strict audit failed with `1 flagged, 1 acked`;
the advisory scan reported `53 too-early flagged (advisory), 0 acked`.
An in-memory replay used `applyDataEdit` on a structured clone of all 6,463
shows and the real review files with `findOpeningDateContradiction` and
`findOpeningDateTooEarly`. Exactly 37 show records changed. No other show,
preview date or review record changed. All 37 corrected shows cleared their
findings; eight retained shows became acknowledged. Expected post-application
result: zero strict findings and nine advisory findings.

| Case | Before | After replay | Result |
| --- | --- | --- | --- |
| Frozen, Marriott | 2026-12-02 | 2026-11-11 | Strict contradiction cleared; venue press-opening schedule |
| Hamnet, Garrick | 2023-10-12 | 2023-10-18 | Advisory cleared; later RSC announcement |
| Motown, Broadway return | 2016-07-12 | 2016-07-12 | Acknowledged; IBDB and Playbill confirm return without formal opening |

The final unmodified-data acceptance command still fails on Frozen because
pending plans do not rewrite shows.json. It now reports `1 flagged, 1 acked`
and `45 too-early flagged (advisory), 8 acked`. This is not a production pass.

**b. Real writers and callers.** `scripts/discover-historical-shows-we.js:132`
calls `scripts/lib/we-historical-dates.js` to copy WOS dates. Hamnet and Mean
Girls still carry those historical WOS source labels. The IBDB enrichment
writer is `scripts/enrich-ibdb-dates.js:475`; Motown and The Other Place carry
IBDB labels. Existing discovery and enrichment already distinguish many
preview and opening dates. No single new parser defect was established.
Correcting the source rows via plans is appropriate; changing the audit's
thresholds would hide unresolved evidence.

**c. Main.** `git rev-parse HEAD origin/main` returned the same commit,
`69898805d470cbb04de1ca95087cc4e91e716e54`. Thus the initial audit is also the
main check with real data. `GIT_NO_LAZY_FETCH=1 timeout 35 git log -S
'findOpeningDateTooEarly' --oneline -5` timed out with exit 124 after warning
that lazy fetching was disabled. Earlier unrestricted history retrieval
failed trying to create a pack in the read-only Git object directory.
History beyond available objects could not be established. Existing plans
for these shows were also scanned: no pending competing date corrections.

**d. Wiring.** `scripts/execute-approved-fix.js:89,276,575` loads pending plans
and calls `applyDataEdit`. That function stamps `humanCorrectedOpeningDate`;
`scripts/lib/shows-write-guard.js:200` restores the pin before saves.
`scripts/audit-opening-date-vs-reviews.js:86,100` already consumes the audit
helper and acknowledgements. `scripts/lib/unit-test-collection.js` collects
the new test from `tests/unit`. No new production function, flag or script.

**e. Cost.** Zero additional paid fetches, LLM calls or API calls per
production run. No cron or workflow changes. Source research used web search
only during this task; it adds no recurring work.

## RULE21

ROOT-CAUSE: Historical source dates conflated previews, opening celebrations
and press nights, or became stale after postponements. The advisory audit
correctly detected the discrepancies but could not decide which source date
was correct. The existing human-correction pin protects the sourced fixes.

COUSINS command:

```sh
grep -rnE 'openingDateSource|previewsStartDate|findOpeningDateTooEarly' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts
```

Result: 29,833 matching lines in 1,148 files, including core-data JSON. The
private review-texts symlink was excluded from the textual sweep; the audit
and replay read its relevant records. All 54 current findings were researched.
The same correction batch includes the newly flagged Frozen strict case.

CLASS-GUARD: `tests/unit/bro-9126-opening-dates.test.mjs`

RED-THEN-GREEN: Before adding the plans and acknowledgements, 0/3 tests passed.
With the completed fixes, 3/3 passed. Reverting every plan action's newValue
to its stored oldValue produced exit 1, with 1 pass and 2 failures. Restoring
the actual corrections returned 3 passes and 0 failures. The test imports
the production executor and guards; it does not duplicate their logic.

## Commands and results

```sh
node scripts/audit-opening-date-vs-reviews.js
node scripts/audit-opening-date-vs-reviews.js --json
node scripts/audit-opening-date-vs-reviews.js --strict
```

Normal/JSON modes completed; strict failed as described above. Each of the
eight retained shows was recorded using the existing command:

```sh
node scripts/audit-opening-date-vs-reviews.js --ack=<show-id> --ack-note='<BRO-9126 decision and source URL from fixture>'
```

All eight printed `acked <show-id> @ <verified date>`. A ninth acknowledgement
for Kathy and Stella was removed during review: its source establishes a
canceled press night, not a completed opening.

```sh
node scripts/new-fix-plan.js --id=bro-9126-dates --summary='BRO-9126: correct 37 independently sourced press nights; preserve preview dates and pin corrections against stale enrichment. Sources and retained dates are in tests/fixtures/opening-dates/bro-9126-decisions.json.' --actions=/tmp/bro-9126-actions.json
```

Preflight passed all 37 actions; staging failed on the read-only index.
The temporary actions file contained the 37 fixture corrections with source
URLs in action descriptions. The generated plans persist those exact actions.

```sh
node --test --test-timeout 300000 tests/unit/bro-9126-opening-dates.test.mjs tests/unit/pending-fix-plans.test.mjs scripts/lib/opening-date-contradiction.test.mjs
node --test --test-timeout 300000 scripts/lib/data-edit-action.test.mjs scripts/lib/press-night-later-embargo.test.mjs
git diff --check
```

Passed: 37/37 tests in the first command, 41/41 in the second, and no
whitespace errors. No TypeScript or UI files changed.

```sh
GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet
```

Completed in 377 seconds. The wrapper returned zero, but the gate returned
one solely because `actionlint` is unavailable (exit 127). Every other audit,
including test registration, test dependencies and write routing, passed.
Read the completed `lint-workflows.log`; the temporary directory was removed
after review. Final `git status --short` contained only the seven intended
files. No private data or unrelated generated output was left changed.

Session automation was unavailable: the Linear claim command reported
`LINEAR_API_KEY not set in .env or environment`, and plan staging reported
`index.lock: Read-only file system`. No commit, push, deployment or Linear
handoff was possible. The runner must apply and verify the pending plans.

## Remaining source verification

These records remain unchanged and unacknowledged. A missing press-night
source is not evidence that the first-performance fallback is correct.

| Show ID | Evidence found and unresolved point |
| --- | --- |
| `kinky-boots-the-musical-west-end-2026` | Venue confirms March 17 run start and [March 29 charity gala](https://londoncoliseum.org/plan-your-visit/kinky-boots-to-host-special-gala-night-in-support-of-water-aid/). Secondary listings claim March 25 press night, while reviews arrive March 31. Need reliable confirmation of press night distinct from the charity gala. |
| `kathy-and-stella-solve-a-murder-west-end-2024` | [The Standard](https://www.standard.co.uk/culture/musical-kathy-and-stella-solve-a-murder-cancels-shows-ambassadors-theatre-west-end-flood-b1162694.html) confirms the scheduled June 5 press night stopped at the interval because of flooding. Need evidence for the completed press performance before acknowledging or changing the stored date. |
| `the-car-man-off-west-end-2026` | [WhatsOnStage's August 2 review](https://www.whatsonstage.com/news/matthew-bournes-the-car-man-at-sadlers-wells-and-on-tour-review_1728457/) mentions attending press night but gives no attended date. It also predates the audit's first stored review. Need the London press performance, not a tour-leg date. |
| `grease-the-immersive-movie-musical-off-west-end-2026` | Searches conflate the 2025 Secret Cinema event, the 2026 return and Ancient Grease. Need dated producer evidence for the 2026 Evolution London press performance. |
| `reel-life-off-west-end-2026` | [London Box Office review](https://www.londonboxoffice.co.uk/news/post/review-reel-life-etcetera-theatre) is dated June 22 but does not establish the attended press date. Need producer or venue confirmation. |
| `chewing-gum-dreams-off-west-end-2026` | [Theatre503](https://theatre503.com/whats-on/chewing-gum-dreams/) calls September 10-11 previews. No exact press night established by retrieved sources. |
| `mischief-movie-night-west-end-2020` | December 15 reviews and December 9 start are documented; lockdown and the subsequent streamed production complicate the dates. Need the Vaudeville press-night record. |
| `still-no-idea-west-end-2018` | [WhatsOnStage review](https://www.whatsonstage.com/news/review-still-no-idea-royal-court_47942/) dated November 5 does not establish the attended date. Earlier applied plan explicitly used first-performance fallback. Need Royal Court press-night evidence. |
| `a-midsummer-nights-dream-regional-2026` | [Commonwealth Shakespeare's schedule](https://commshakes.org/production/dream26/) confirms July 22 first performance but does not label a press opening. Need confirmation before moving or acknowledging the date. |

REMAINING: Apply both pending plans through the authorized runner, then rerun
the strict acceptance command with real review texts. Complete the nine
source decisions above before closing the card's full advisory scope.
