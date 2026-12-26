# User star ratings and Audience Grades (BRO-9518)

Recommendation: keep member ratings out of `combinedScore`. The December 17
sample is small per show, concentrated among a few members and potentially
overlaps with the external sources already counted. No production data or
Audience Grades are changed by this analysis.

## Recorded live findings, December 17, 2026

Source: BRO-9518's 2026-12-17 15:21 comment, supplied with this task. These are
the prior session's read-only Supabase findings, not a fresh query by this
worker. The original query and raw snapshot were not present on main.

| Measure | Recorded result |
| --- | ---: |
| Member star ratings (`rating > 0`) | 2,874 |
| Distinct raters | 214 |
| Shows rated | 1,266 |
| Mean stars | 3.90 / 5 |
| Added in preceding 30 days / 7 days | 1,146 / 234 |
| Excluded owner / internal / test ratings | 134 / 268 / 1 |
| Open or previews ratings / shows | 964 / 140 |
| Outside the open/previews total, by subtraction | 1,910 |
| Confirmed closed-show ratings | Not recoverable from the comment |

The 1,910 remainder may include unmatched IDs, announced or upcoming shows.
It must not be reported as a verified closed-show count. The new analysis
reports open/previews, closed, other known statuses and unknown IDs separately,
including diary-only shows and preferring the main catalog on duplicate IDs.

The recorded open-market breakdown was Broadway 657 ratings / 37 shows,
West End 142 / 34, Off-Broadway 94 / 26, tours 43 / 25 and Off-West End 25 / 16.
Those sum to 961 ratings / 138 shows, leaving 3 ratings / 2 shows unexplained
against the headline. A fresh run is needed to reconcile them.

Recorded open-show sample sizes: 40 shows with one rating, 48 with 2-4,
24 with 5-9, 11 with 10-19 and 17 with 20+. Thus 88 of 140 shows (63%) had
fewer than five ratings. These buckets sum to 140 shows.

The prior session also reported:

- Estimated median volume weight 0.13%, maximum 3%.
- 1,578 ratings (55%) in bursts of at least five per member per minute.
- The top ten raters supplied 54% of ratings.
- Across 102 shows with at least five member ratings and an Audience Grade,
  member ratings averaged 6.7 points lower, with correlation 0.35.

These last measures cannot be reproduced from the comment alone. Burst timing
is a warning about possible imports, not proof of import provenance. The import
writer in `src/app/my-shows/ImportShows.tsx` saves stars into `reviews` without
the source. Manual ratings use the same table. The schema also permits repeat
viewings, so a rating count is not a count of independent member/show votes.
The old score comparison did not preserve its star-to-score conversion; it
should not drive a calibration change.

## Read-only rerun

With the existing Supabase service credentials and the private owner-address
exclusion list configured, run:

```sh
node scripts/account-metrics.js --user-ratings
node --test scripts/count-user-ratings.test.mjs
```

`--user-ratings` returns before the normal dashboard, PostHog and alert paths.
It writes aggregate JSON only to stdout. It reads `data/shows.json` and
`data/diary-shows.json`, then uses GET requests for auth accounts and
`reviews?select=id,user_id,show_id,rating,created_at&rating=gt.0&order=id`.
It fetches to an empty page, including when the server caps page sizes, and
refuses malformed or repeated pages. No review text, dates seen, seats,
account identifiers or email addresses appear in the output. Credentials and
raw Supabase responses must never be committed.

Account filtering reuses `classifyAccount` from `scripts/lib/account-metrics.js`
and additionally excludes every `@broadwayscorecard.com` address. An owner
exclusion list is required; accounts missing from the auth result are counted
as excluded, never assumed to be members. Apple accounts without email remain
eligible. The normal account dashboard retains its existing cohort rules.

Output includes totals, means, star distributions, distinct raters/shows,
7/30-day creation counts, repeat-viewing counts, and status, market and show
breakdowns. It counts rows, including repeat viewings, without claiming they
are independent votes or hand-entered ratings. Recency means row creation,
not performance date. Status comes from the local catalog at analysis time.
Paginated REST reads are not a transactionally consistent snapshot during
concurrent inserts/deletes. No inference is made from URLs.

Cost: one GET per auth page and review page, plus one empty terminal page for
each. At requested page sizes, this is `ceil(accounts/200) + ceil(ratedRows/1000)
+ 2` requests; server caps can increase it. No LLM or paid scraping calls.
The flag is manual only and adds no requests to the existing cron. The
dashboard's cousin fix selects the rating in its existing request and adds
no requests.

## Decision and remaining evidence

Leave Audience Grades unchanged. A separate member rating could be considered
after recording import provenance, deduplicating member/show votes, and
reviewing privacy expectations for ratings currently private by default.
Ten independently entered member ratings is a possible display threshold,
not an approved rule or evidence that the sample is representative.

This worker tried `node scripts/codex/lookup.js linear comments BRO-9518` and
`node scripts/codex/lookup.js supabase reviews`; both returned `UNAVAILABLE:
the look-up helper is not running in this run`. The helper's advertised verbs
also contain no Supabase query. Live Supabase credentials are absent here.
The rerun, actual closed count, market reconciliation and full real-row
before/after comparison therefore remain outstanding. Local catalog checks
and fixture tests do not substitute for those live counts.

## Verification in this checkout

The initial `node --test scripts/count-user-ratings.test.mjs` failed with
`Could not find 'scripts/count-user-ratings.test.mjs'`. The same path and the
analysis module were absent from `git ls-tree -r --name-only origin/main`.
A path-scoped `git log -S 'count-user-ratings' --oneline -5 --
scripts/count-user-ratings.js scripts/count-user-ratings.test.mjs` returned
no matches. The unrestricted history search could not fetch an older object
into the read-only shared `.git` directory.

Final focused checks:

```sh
node --test scripts/count-user-ratings.test.mjs
# 7 passed, 0 failed
node --test --test-timeout 300000 scripts/lib/account-metrics.test.mjs
# 38 passed, 0 failed
node --import tsx --test --test-timeout 300000 tests/unit/google-one-tap.test.ts
# 13 passed, 0 failed
node scripts/audit-toplevel-script-test-yml-coverage.js
node scripts/audit-test-yml-lib-deps.js
# Both: no gaps found
```

The related test run below passed all 175 tests before the final dashboard
transport test was added. Both touched suites were rerun afterwards, above.

```sh
node --test --test-timeout 300000 scripts/count-user-ratings.test.mjs scripts/lib/account-metrics.test.mjs tests/unit/account-capture-housekeeping.test.mjs tests/unit/sentry-7835186801.test.mjs scripts/lib/linear-done-gate.test.mjs scripts/lib/outside-setting.test.mjs scripts/lib/alert-ledger-commit-check.test.mjs scripts/lib/session-retro.test.mjs
```

RULE21: the analysis test failed with the implementation absent (one failing
test file), then passed after it was added. The cousin guard
`node --test --test-timeout 300000 --test-name-pattern='zero-star reviews'
scripts/lib/account-metrics.test.mjs` failed against the original main
implementation (`2 !== 1`) and passed after restoring the fix. The fixture
retains both activated members while reducing two reported ratings to one.

Whole-repo cousin search:

```sh
grep -rnIl -E 'count-user-ratings|fetchUserIds\(.reviews.|ratings:.*reviews|user star ratings' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts --exclude-dir=node_modules
```

It found the account dashboard's row-counting path, historical audit archives
and an unrelated theatre-review audit, but no prior member analysis. The
dashboard now requests `user_id,rating` in its existing review query and
counts zero-star rows as seen activity. The new analysis is called by the
existing `scripts/account-metrics.js` CLI; the acceptance test is picked up
by `scripts/lib/unit-test-collection.js` without a manifest edit.

Real catalog validation ran `classifyShow` on all 39,737 entries: the main
catalog had 385 open/previews, 5,585 closed and 567 other entries; the diary
catalog had 33,200 closed entries. Three spot checks were
`the-lost-boys-2026` (open to open), `dolly-an-original-musical-2026`
(previews to open) and `joe-turners-come-and-gone-2026` (closed to closed).
The input files were byte-identical afterwards. Zero production records
were written. This checks status classification, not live rating totals.

Running `node scripts/account-metrics.js --user-ratings` here failed closed
with `User-rating analysis requires OWNER_EMAIL or a private OWNER_EMAILS_FILE
exclusion list`. Supabase credentials are also absent.

`GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`
completed in 431 seconds. Its `lint-workflows` gate exited 1 with exactly two
failures: missing `actionlint` (127) and `gitleaks-code-paths scanner-missing`.
All other gates in that audit passed. The task permits ignoring the absent
actionlint binary; the runner still needs to run the secret scan with gitleaks
installed. `git show origin/main:scripts/lib/gitleaks-code-paths.sh | bash`
also exited 2 with `gitleaks is not installed; secret scan of code paths
skipped`, confirming the same environment failure on main. No workflow or
gate implementation was changed.
