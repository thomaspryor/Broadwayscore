# BRO-9588: Big Feelings production continuity

Checked 2026-12-19. The September opening is correct. The missing data is the
earlier engagement of the same artistic production, not a wrong-production review.

## Production evidence

- [Producer's return ticket page](https://www.tickettailor.com/events/bigfeelingstheplay/2361498)
  gives September 13 to October 9, 2026 at the Cell Gallery Space, 338 W 23rd St.
- [TDF](https://www.tdf.org/shows/23323/big-feelings/) independently gives
  September 13 opening, October 9 closing and the same venue/address.
- [Producer's summer ticket page](https://www.tickettailor.com/events/bigfeelingstheplay/2224748)
  gives June 29 to July 23 and links to the return engagement.
- [July 8 extension announcement](https://www.broadwayworld.com/off-broadway/article/BIG-FEELINGS-by-Ryan-Drake-to-Adds-Performances-at-the-Cell-20260708)
  specifies June 29 previews, July 2 opening and the added July 24 final performance.
- [Theatrely's July 2 review](https://www.theatrely.com/post/a-wild-big-feelings-brings-us-back-to-first-grade-review)
  independently reports that the show opened that night at the Cell Gallery Space.
- [TheaterMania's return announcement](https://www.theatermania.com/news/immersive-solo-show-big-feelings-announces-return-engagement_1849972/)
  identifies the returning Ryan Drake play, Sammy Zeisel direction and Julia Greer
  performance after its summer run. Both producer pages name the same team.

The plan appends one bounded `priorRuns` entry, July 2 through July 24, to
`big-feelings-off-broadway-2026`. It preserves the return opening, previews,
closing, venue and opening-date provenance. No review flags or scores are edited.
The current catalog has no separate summer Big Feelings row and no review files
under this show ID.

## Review leads

Three leads could be recovered from committed outlet-census reports:

| Outlet | Recorded publication | URL | Disposition |
| --- | --- | --- | --- |
| TheaterMania | 2026-07-02 | https://www.theatermania.com/news/review-big-feelings-delivers-a-chilling-day-of-elementary-school_1844390/ | Page confirms summer production; eligible after plan |
| Theatrely | 2026-07-02 | https://www.theatrely.com/post/a-wild-big-feelings-brings-us-back-to-first-grade-review | Page confirms summer production; eligible after plan |
| Lighting & Sound America | 2026-07-06 | http://www.lightingandsoundamerica.com/news/story.asp?ID=-IMGC5P | Census listing identifies Big Feelings at Cell Gallery Space; live article fetch failed, so content still needs verification |

The fourth original lead was not present in the saved reports. Do not substitute
another search result and claim it was one of the card's four URLs.

Both commands below returned exit 3 and exactly:
`UNAVAILABLE: the look-up helper is not running in this run. Report the live step as REMAINING.`

```sh
node scripts/codex/lookup.js linear comments BRO-9575
node scripts/codex/lookup.js linear comments BRO-9588
```

REMAINING: Recover the fourth original URL from BRO-9575/BRO-9588 once the lookup
service is available, then ingest the four verified leads through the private-data
pipeline after the plan applies. Fetch and verify the LSA article before ingesting
it. No ingestion, private repository writes or wrongProduction flags were performed.

## Root cause, scope and verification

The stored row was created with `discoverySource: manual-user-request` and describes
the fall engagement only. The applied `bro-6493-3.json` plan already verified its
opening-date provenance. The data correction belongs on this row's `priorRuns`,
through `new-fix-plan.js`, rather than changing the valid return opening.

The census writer is `scripts/outlet-census.js`, which calls
`census.bucketItem`. Both ordinary matching and title-variant matching use
`scripts/lib/outlet-census.js`'s `inRunWindow`. That predicate ignored `priorRuns`.
It now calls the existing `isWithinPriorRun` helper, preserving bounded windows,
the seven-day post-close grace and `inheritReviews: false`. Current-stage
same-title selection remains unchanged. Existing held-prior-run attribution is
preserved as well.

Real-data replay used `data/shows.json` and all saved outlet-census reports:

- 172 out-of-window show/URL pairs had declared prior runs or were Big Feelings.
- 59 pairs become date-eligible: the three Big Feelings leads plus 56 cousins
  already covered by existing catalog declarations. These are candidate decisions,
  not 59 ingested or modified review records.
- Big Feelings TheaterMania July 2, Theatrely July 2 and LSA July 6 each change
  from `out-of-window` to `gap` in the real `bucketItem` function when the plan is
  applied in memory. All three also change from flagged to accepted in the real
  `evaluateDateGuard` function. The underlying private files were not written.
- Other date-eligibility changes: Mexodus 12, Well I'll Let You Go 4, Sexual
  Misconduct of the Middle Classes 8, The Dead 1904 3, Rheology 3, Bedlam Othello 8,
  Dad Don't Read This 1, Music City 5, Specimen 3, The Porch on Windy Hill 4,
  Teeth 3, Illinoise 1 and Purple Rain 1. Each lies in its existing declared run.
- Proposed private-data changes: one show row; zero review records changed.

CLASS-GUARD: `tests/unit/outlet-census-prior-runs.test.mjs`

`node --test --test-timeout 300000 tests/unit/outlet-census-prior-runs.test.mjs`
failed before the census fix (2 passed, 2 failed) and passed afterward (4 passed).
The test imports the real census and date-guard functions and the actual plan.
It covers the three July dates, opt-outs, bounds, invalid dates, current-run
coverage, undated reviews and separately catalogued first-run routing.

`node --test --test-timeout 300000 tests/unit/pending-fix-plans.test.mjs`:
12 passed, 0 failed.

The following command passed 124 tests with 0 failures:

```sh
node --test --test-timeout 300000 \
  scripts/lib/outlet-census.test.mjs \
  scripts/lib/outlet-census-london.test.mjs \
  scripts/lib/outlet-census-composite-flag.test.mjs \
  scripts/lib/outlet-census-timeout-london.test.mjs \
  scripts/outlet-listing-census-bulk-lastmod.test.mjs \
  scripts/outlet-listing-poller-artsdesk.test.mjs \
  scripts/audit-london-census-coverage.test.mjs \
  tests/unit/outlet-census-held-excluded.test.mjs \
  tests/unit/outlet-census-prior-runs.test.mjs \
  tests/unit/census-meta-cache.test.mjs
```

The plan generator's in-memory preflight reported `bro-9588: 1/1 applied cleanly`.
Its final staging step failed because the Git index is read-only; the generated
pending plan exists and has a specific `.gitignore` exception for runner collection.
No `.ts`, UI, scoring-logic or content-quality regex files changed.

`GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`
finished in 196 seconds with gate exit 1. Reading `lint-workflows.log` showed only
two failed gates: `actionlint` (command not found, exit 127) and
`gitleaks-code-paths scanner-missing` (gitleaks is not installed). All other gates
passed, including top-level test path coverage. No workflow edits were made.

Final combined check:
`node --test --test-timeout 300000 tests/unit/pending-fix-plans.test.mjs tests/unit/outlet-census-prior-runs.test.mjs`
passed all 16 tests. `git diff --check` passed.

Independent agent review found the ignored plan; the `.gitignore` exception fixes
that finding. No further code findings were reported. Full external review was
unavailable: `node scripts/gemini/review.js --caller=ship-check --base=HEAD` reported
`MISSING: GEMINI_API_KEY is not set`; `node scripts/lib/skeptic-review-stop.mjs --ship-check`
reported that the session transcript was not found. Neither counts as a review.
The mandatory claim attempt, `node scripts/linear-session.js claim --issue=BRO-9588`,
failed with `LINEAR_API_KEY not set in .env or environment`; no Linear mutation
succeeded. Git's read-only index prevents staging, committing or landing here.

## Required checklist

- **a. Real data:** the counts and three before/after examples above use the real
  show row, saved leads and production functions. No broad date threshold changed.
- **b. Writer/caller:** `rg -n 'inRunWindow|bucketItem|isWithinPriorRun'
  scripts/lib/outlet-census.js scripts/outlet-census.js` locates both matching
  callers and the census writer. `data/pending-fixes/bro-6493-3.json` preserves the
  prior verified opening-date correction.
- **c. Main:** `git rev-parse HEAD origin/main` printed
  `02eefd6028ee5030ebe89b201f7697c830c7f0cf` twice. The failing baseline therefore
  ran on the available main checkout. The card supplied no automatic check.
  `git log -S 'big-feelings-off-broadway-2026' --oneline -5` failed because missing
  promisor objects cannot be fetched into the read-only Git object store.
  `GIT_NO_LAZY_FETCH=1 git log -S 'isWithinPriorRun' --oneline -5 -- scripts/lib/outlet-census.js`
  also failed on a missing promisor object. Neither is evidence of a prior fix.
- **d. Wiring:** existing `bucketItem` and `variantMatches` callers use the fixed
  predicate; the existing approved-fix executor applies the pending plan. No new
  standalone script, flag or unused production function was added.
- **e. Cost:** zero new paid fetches, LLM calls or API calls per census run. The
  census is already scheduled Mondays at 11:40 UTC in `audit-census-recall.yml`.
  More eligible candidates do not themselves ingest or fetch review pages.

COUSINS: The whole-repo search below found 1,986 matches. Both census matching
paths are fixed centrally. The review census already honors prior runs. The
listing helper's opening-only confidence window and current-stage disambiguation
serve different purposes. UK regional hub matching is venue-specific; all 328
real UK hub shows lack priorRuns, so no affected instance was demonstrated there.

```sh
grep -rnE 'big-feelings-off-broadway-2026|Big Feelings|inRunWindow|isWithinPriorRun|priorRuns' \
  src/ scripts/ data/ tests/ .github/ \
  --exclude-dir=review-texts --exclude-dir=node_modules --exclude-dir=.git \
  --include='*.js' --include='*.ts' --include='*.mjs' --include='*.json' \
  --include='*.yml' --include='*.md'
```
