# BRO-10258: Kiln cinema retirement evidence

Checked Kiln's page content on 2026-12-30. These are film screenings, including a
recorded stage production, not live Off-West End runs. The descriptions below
summarize the pages; no classification was inferred from a URL.

All IDs below take the suffix `-off-west-end-2026`.

| ID prefix | Kiln evidence URL | Evidence from page content |
| --- | --- | --- |
| a-hard-days-night | [A Hard Day's Night](https://kilntheatre.com/whats-on/a-hard-days-night/) | Richard Lester film, 88 minutes; screening introduced by Tom Wright. |
| prick-up-your-ears | [Prick Up Your Ears](https://kilntheatre.com/whats-on/prick-up-your-ears/) | Stephen Frears film, 111 minutes; screening introduction. |
| michael | [Michael](https://kilntheatre.com/whats-on/michael/) | Antoine Fuqua film starring Jaafar Jackson, 127 minutes. |
| rockers | [Rockers](https://kilntheatre.com/whats-on/rockers/) | Film directed by Thedorous Bafaloukos, 100 minutes; restored cinema screening and discussion. |
| everybody-to-kenmure-street | [Everybody to Kenmure Street](https://kilntheatre.com/whats-on/everybody-to-kenmure-street/) | Felipe Bustos Sierra documentary, 99 minutes; screening followed by workshop. |
| the-last-vikings | [The Last Viking](https://kilntheatre.com/whats-on/the-last-vikings/) | Anders Thomas Jensen film starring Mads Mikkelsen, 116 minutes. |
| ish | [Ish](https://kilntheatre.com/whats-on/ish/) | Imran Perretta film, 89 minutes; discussion following screening. |
| babymother-3 | [Babymother](https://kilntheatre.com/whats-on/babymother-3/) | Julian Henriques film, 82 minutes; screening followed by actor discussion. |
| giant-the-play | [Giant](https://kilntheatre.com/whats-on/giant-the-play/) | Recorded West End production, 136 minutes; broadcast followed by playwright discussion. |
| the-invite | [The Invite](https://kilntheatre.com/whats-on/the-invite/) | Olivia Wilde film, 108 minutes; page describes shooting on 35mm. |
| the-odyssey | [The Odyssey](https://kilntheatre.com/whats-on/the-odyssey/) | Christopher Nolan film, 172 minutes; page describes IMAX filming. |
| babylon | [Babylon](https://kilntheatre.com/whats-on/babylon/) | Damien Chazelle feature film, 189 minutes. |

## State when first written (applied 2026-12-31 by pending-fix plan bro-10258)

The supplied catalog contains all 12 rows, each announced with no opening date.
The unattended worker cannot create or execute `retire-show` plans, or move or
delete private review files. No data was changed and no executable plan was added.

An authorized worker must use `retire-show` with `nonProduction: true`, the exact
current `expectTitle`, and each evidence URL above. Check reviews before applying:
the supplied snapshot has three collected review files under Michael, one under
Giant The Play and one under The Odyssey, although none has a scored review row.
The retirement writer counts collected files too. Investigate and resolve those
five files through approved operations first; do not bypass its zero-review guard.

A read-only rehearsal called the real `applyRetireShow` and `remainingReviewCount`
functions with the supplied catalog and an in-memory retirement callback. Nine
retirements succeeded in memory; Michael, Giant The Play and The Odyssey were
refused for their remaining reviews. Unrelated rows were unchanged. The catalog
on disk was checked byte-for-byte afterward and still contains all 12 rows.

The producer path is `scripts/discover-new-shows.js` into
`scripts/promote-owe-venue-candidates.js`. Existing protections are Kiln's
`attribute_Type: Theatre` filter in `scripts/lib/venue-listing-discover.js` and
the promoter's refusal of undated candidates from venues with dated readers.
Those protections prevent new promotion but do not remove existing rows.
Earlier applied plans `bro-4398` and `bro-4505` retired other Kiln films.

The new `tests/unit/kiln-cinema-rows-retired.test.mjs` checks actual catalog absence
for the exact 12 IDs, regardless of status. It belongs to the existing live-data
lane because core data changes independently of code. Run after retirement:

```sh
node --test tests/unit/kiln-cinema-rows-retired.test.mjs
```

It must not be treated as passing until the real catalog contains none of these
IDs. A pending plan alone is not evidence of retirement.

## Landing check correction

The runner reproduced a new blocking failure: all 12 rows still exist, and
`LIVE-DATA-LANE` alone excludes this check only from main's blocking batch.
Land's `all` batch still collected it. The collector now explicitly quarantines
this private-data acceptance check, while the existing `check-corpus-drift.yml`
live-data step continues to collect it. The acceptance command and its assertions
are unchanged and still fail until the retirements actually happen.

`tests/unit/kiln-cinema-lane.test.mjs` exercises the real collector on temporary
fixtures. It verifies exclusion from Land, inclusion in the live-data lane, and
unchanged routing for ordinary unit tests and unrelated live-data tests. Before
the quarantine entry it reported 2 passes and 1 failure; with the entry all 3 pass.
This routing guard does not prove the catalog has been corrected.

Verification for the routing correction:

```sh
node --test --test-timeout 300000 --test-concurrency=2 tests/unit/kiln-cinema-lane.test.mjs tests/unit/glob-based-manifest.test.mjs tests/unit/live-data-lane.test.mjs tests/unit/test-file-locations.test.mjs tests/unit/test-manifest-integrity.test.mjs tests/unit/check-corpus-drift.test.mjs tests/unit/ci-manifest-no-dated-probes.test.mjs tests/unit/git-race-fix.test.mjs tests/unit/land-preflight.test.mjs scripts/account-retention-health-check.test.mjs scripts/audit-test-file-extensions.test.mjs scripts/lib/autonomous-checks.test.mjs scripts/lib/colocated-test-ci-coverage.test.mjs scripts/lib/stranded-commit-tests.test.mjs scripts/lib/test-yml-manifest-paths.test.mjs scripts/audit-orphan-tests.test.mjs
node --test tests/unit/tmp-git-repo-teardown-retries.test.mjs tests/unit/ci-config-hygiene.test.mjs
node scripts/audit-test-yml-manifest-paths.js
node scripts/audit-orphan-tests.js
node scripts/live-data-lane.js --verify-changed --refuse-undeclared --files=tests/unit/kiln-cinema-lane.test.mjs
```

Results: 260 related tests passed; 27 hygiene tests passed; no registration gaps;
3,699 tests registered; the new guard traced clean with no live-data reads.
Tracing the unchanged acceptance check alongside it still returned a failed-test
warning because the catalog still contains all 12 IDs, with zero undeclared reads
or stale markers. No TypeScript files changed.

Comparing main's collector and this collector on the same actual checkout removed
only `tests/unit/kiln-cinema-rows-retired.test.mjs` from `all` (1 to 0).
Its `live` membership stayed 1; `blocking` stayed 0. The entire live and blocking
lists were identical. Examples checked: `glob-based-manifest.test.mjs` and
`live-data-lane.test.mjs` remain blocking; `tour-runtime-coverage.test.mjs`
remains live-only. The private catalog remains unchanged at 12 target rows.
The existing workflow collects the live lane at
`.github/workflows/check-corpus-drift.yml:773` and executes it at line 783.
No new runtime API, LLM, or paid fetch calls, or cron schedules, were added.

`GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`
finished with `lint-workflows=1`. Its final failure list contained only missing
tools: `actionlint` (command not found, exit 127) and
`gitleaks-code-paths scanner-missing`. The runner must perform those scans with
the tools installed. The full log was read before temporary output was removed.

The routing change was then temporarily reverted: the new guard returned
2 passes / 1 failure, and the following count returned 1. Restoring it gave
3 passes / 0 failures and count 0:

```sh
node --test tests/unit/kiln-cinema-lane.test.mjs
node scripts/lib/unit-test-collection.js --lane=all | grep -c kiln-cinema-rows-retired
node scripts/lib/unit-test-collection.js --lane=live | grep -c kiln-cinema-rows-retired
```

The final live-lane count was 1. The original retirement acceptance command was
also rerun and still failed with 12 remaining rows. `git cat-file -e
origin/main:tests/unit/kiln-cinema-rows-retired.test.mjs` confirmed that acceptance
file is absent on main. History search found its addition in `ad2dba0c8e2`;
older history was unavailable from this partial clone without a forbidden write
to the shared git object store. No retirement, commit, push, or workflow edit was
performed for this correction.
