# BRO-8710 publication-date backfill, 2026-12-07

647 source-field edits are prepared in 26 pending plans, `bro-8710-recovery.json` through `bro-8710-recovery-z.json`. The first 25 plans have 25 actions each; the last has 22. No private source data was written. Apply the plans through the existing executor, rebuild reviews, then recount. This is a partial backfill, not a completed card.

## Scope and measured effect

Counts use rebuilt, scored reviews joined to canonical show categories `regional` and `tour`. All 89 earlier edits in `bro-8710`, `-b`, `-c`, and `-d` are marked applied and match the current source fields. The earlier 816 estimate included Broadway and Off-Broadway Talkin' Broadway reviews; the current local baseline is 741.

| Outlet | Before | Prepared edits | Projected remainder |
| --- | ---: | ---: | ---: |
| Around the Town Chicago | 572 | 563 | 9 |
| Talkin' Broadway | 84 | 0 | 84 |
| Chicago Theatre Review | 48 | 48 | 0 |
| Buzznews | 37 | 36 | 1 |
| Total | 741 | 647 | 94 |

Projection calls the real `verifyOutletDates()` function before and after overlaying the plans in memory: exactly 647 aggregate rows change, zero source old-value mismatches, no other market or outlet changes. The guarded executor preflight independently reports 647/647 applied cleanly. Three additional candidates were removed because preflight also changed production flags. Six more were withheld because the publisher date falls outside the production year.

Examples: `annie-regional-2025/around-the-town-chicago--alan-bresloff.json`: null to 2025-12-19; `jersey-boys-regional-2024/chicago-theatre-review--colin-douglas.json`: null to 2024-03-31; `legally-blonde-the-musical-regional-2024/buzznews--cj-burroughs.json`: null to 2024-12-24.

## Evidence and cost

A five-file WordPress probe returned five uniquely matching post links with publication dates. Around the Town Chicago dates come from WordPress `date`, never `modified`. Article URLs are used only to look up and match posts, never to infer a date. Each plan action cites its matching link and WordPress post ID/date. Chicago Theatre Review and Buzznews dates use the existing `extractPublishDate()` on direct-fetched article HTML.

The run used `fetchJSON()` (direct-first) and `fetchPage({directOnly:true})`, with `parseWpPostsResults()` from `free-first-fetch.js`. Research made 572 WordPress queries and 96 direct article requests, including the probes and two additional Buzznews URL variants. Provider counters: Bright Data 0, ScrapingBee 0, Scrapingdog 0, Playwright 0; LLM calls 0. The new acceptance mode makes no network calls and has no cron. No recurring fetch path was added.

Five Talkin' Broadway URLs returned HTTP 403 to direct fetch. A restricted paid-chain probe on the same five returned `All scraping methods failed`; provider counters stayed zero, so no paid probe actually ran. This environment has no usable configured paid tier for those probes. Do not characterize the remaining pages as inherently undatable.

Probe show IDs: `1619-the-journey-of-a-people-regional-2024`, `female-ashkenazi-with-a-sewing-machine-regional-2025`, `midnight-in-the-garden-of-good-and-evil-regional-2024`, `the-color-purple-regional-2025`, `you-will-get-sick-regional-2025`.

## Remainder by outlet

- Around the Town Chicago: nine production-identity checks below. Dates were found, but changing these records safely needs review of which production the article belongs to.
- Talkin' Broadway: 83 require a functioning fetch tier or archived article metadata; five direct probes failed with HTTP 403. One additional record has an index URL and an old text dateline, listed below. A scan of stored text found no other publication header dates and no accessible saved HTML archives.
- Chicago Theatre Review: no remainder after the 48 prepared edits apply.
- Buzznews: one current URL returns HTTP 404, including retries without `www` and over HTTP; locate the original article or an archive before editing.

| Show | Outlet | Reason |
| --- | --- | --- |
| a-christmas-story-the-musical-tour-2026 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/a-christmas-story-the-musical) |
| book-of-mormon-tour-2022 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/the-book-of-mormon-2/) |
| dr-seuss-how-the-grinch-stole-christmas-tour-2026 | around-the-town-chicago | Write-guard preflight would also change wrongProduction and wrongProductionNote; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/dr-seuss-how-the-grinch-stole-christmas-the-musical-reviewed-by-amy-menzel-milwaukee/) |
| god-of-carnage-regional-2021 | buzznews | Direct fetch failed: 404; [source](https://www.buzznews.net/theatre/theatre-reviews/item/4933-dark-humor-brings-big-laughs-in-yasmina-resa-s-god-of-carnage.html) |
| its-a-wonderful-life-a-live-radio-play-regional-2025 | talkinbroadway | Stored source points to the /page/world/ index and its text header is dated 2021-11-23; production identity must be resolved before a date edit; [source](https://www.talkinbroadway.com/page/world/) |
| its-a-wonderful-life-live-in-chicago-regional-2023 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/its-a-wonderful-life-live-in-chicago-reviewed-by-julia-w-rath-3/) |
| the-snow-queen-regional-2026 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/the-snow-queen/) |
| the-war-of-the-worlds-regional-2026 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/a-war-of-the-worlds-reviewed-by-julia-w-rath/) |
| the-wiz-tour-2026 | around-the-town-chicago | Write-guard preflight would also change wrongProduction and wrongProductionNote; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/the-wiz-touring-milwaukee-reviewed-by-amy-menzel/) |
| theater-of-the-mind-regional-2026 | around-the-town-chicago | Write-guard preflight would also change wrongProduction and wrongProductionNote; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/theater-of-the-mind-reviewed-by-paul-lisnek/) |
| twihard-a-twilight-musical-parody-regional-2024 | around-the-town-chicago | Publication date outside production year; needs production-identity investigation; [source](https://aroundthetownchicago.com/theatre-reviews/twihard-a-twilight-musical-parody/) |

## Acceptance and validation

The old command remains invalid because `--show` requires show IDs. The new explicit outlet mode is wired through the existing CLI and safe-command registry:

```sh
node scripts/lib/verify-data-backfill.js --outlet=around-the-town-chicago,talkinbroadway,chicago-theatre-review,buzznews --publish-dates --category=regional,tour
```

It currently exits 1 and reports the baseline above. After these plans apply it will still correctly fail for 94 unresolved records. Update the card's acceptance command to this command; do not weaken it to a review-count test or mark unprobed records unfixable.

- `node scripts/lib/verify-data-backfill.js --show=around-the-town-chicago,talkinbroadway,chicago-theatre-review,buzznews --reviews=1`: reproduced exit 2 before and after, outlet is not a show.
- `node --test --test-timeout 300000 tests/unit/outlet-publish-date-backfill.test.mjs`: 0/2 before the fix, 2/2 after. Exercises the real CLI, safe-form registration, scope, absent/invalid dates, empty outlets, and read-only behavior.
- `node --test --test-timeout 300000 tests/unit/outlet-publish-date-backfill.test.mjs scripts/lib/verify-data-backfill.test.mjs scripts/lib/check-paths.test.mjs scripts/lib/check-paths-property.test.mjs`: 31/31 pass.
- `node --test tests/unit/pending-fix-plans.test.mjs`: 12/12 pass.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`: final run completed in 168 seconds; its only failure was `actionlint: command not found` (the worker instructions allow ignoring that missing tool). The initial run also flagged the new test's temporary fixture path; splitting it with `path.join(root, 'data', 'reviews.json')` fixed that false live-data classification. `node scripts/audit-tests-vs-derived-data.js` then passed for all 2,392 test files.
- All 19 dependent test files found with `grep -rlE "verify-data-backfill|check-paths" tests scripts --include="*.test.*"`: 372 pass, one fails because `public/images/shows/kaiju-regional-2026/poster.webp` is absent. Replaying `tests/unit/verify-data-backfill.test.mjs` against the original HEAD implementations reproduces the identical missing-fixture failure (7 pass, 1 fail).
- `node scripts/new-fix-plan.js --id=bro-8710-recovery --summary="Backfill local publication dates from matching WordPress posts and article metadata (BRO-8710)" --actions=<647-action input> --after-lane --force`: 647/647 preflight pass. Its final `git add -f` failed with a read-only `index.lock`; the plans remain unstaged and are included through the scoped `.gitignore` exception. `--after-lane` keeps lane-held work deferred by the executor.
- `git log -S "outlet, not a show" --oneline -5 -- scripts/lib/verify-data-backfill.js`: historical lookup could not complete because fetching missing promisor objects tries to write to the read-only Git object store. The supplied fresh-main check and the local original implementation both fail the old acceptance command.
- `git rev-parse HEAD origin/main`: both are `35937a533acdd206eac323a7c4e3aa1864046d01`, confirming that the original-implementation replay used the current main code. `git diff --check` passed.

Writer trace: `scripts/ingest-urls.js:260` extracts the HTML date and line 374 saves it. Around the Town Chicago lacks an extractable HTML date. These plans repair the source review fields through `scripts/execute-approved-fix.js:698`, not derived `reviews.json`. The verifier is invoked by its existing CLI; `scripts/lib/check-paths.js` accepts the new exact read-only form.

RULE21 COUSINS: `grep -rn "verify-data-backfill.js --show=around-the-town-chicago,talkinbroadway,chicago-theatre-review,buzznews" src/ scripts/ data/ tests/ .github/` found no repository copy of the malformed command. A broader selector-error search found only the verifier and its intentional regression assertions. The real-data sweep covered all 741 missing dates across all four local outlets, not just the first sample.

CLASS-GUARD: tests/unit/outlet-publish-date-backfill.test.mjs
REMAINING: Apply 26 plans and rebuild/recount; resolve 94 source records as listed above; replace the Linear acceptance command.
