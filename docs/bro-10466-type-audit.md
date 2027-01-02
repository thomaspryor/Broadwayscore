# BRO-10466: production type source audit

Read on 2027-01-01. Ten of the 24 flagged productions are musicals; fourteen should remain plays under the existing classification (pantomimes and plays with incidental songs count as plays). These are source checks by this worker, not a completed multi-model vote. The live model command was attempted and refused to settle anything because the required model keys are unavailable.

The pending plan corrects ten types, distinguishes nine play adaptations by workKey, repairs the Riverside Alice synopsis, and replaces the Middlemarch news-graphic poster reference with its existing clean thumbnail. Five correctly keyed plays need no edit. No private data file is changed directly.

| Production | Decision | Evidence |
| --- | --- | --- |
| company-off-west-end-2027 | musical | [Source](https://www.whatsonstage.com/news/jay-miller-discusses-the-yards-first-musical-and-why-it-had-to-be-sondheim_1737324/): Yard director identifies its first musical as Sondheim and Furth Company. |
| she-loves-me-regional-2026 | musical | [Source](https://www.broadwayworld.com/los-angeles/regional/She-Loves-Me): Westchester listing identifies the Bock, Harnick and Masteroff musical. |
| hedwig-and-the-angry-inch-new-regional-2026 | musical | [Source](https://www.broadwayworld.com/san-francisco/article/HEDWIG-THE-ANGRY-INCH-Will-Come-to-New-Conservatory-Theatre-Center-With-Alternating-Hedwigs-20260327): NCTC production of Mitchell and Trask rock musical. |
| godspell-regional-2025 | musical | [Source](https://www.musictheaterworks.com/2025-season/godspell/): Producer describes its 2025 Skokie production as a musical fable. |
| la-cage-aux-folles-regional-2026 | musical | [Source](https://www.theatreeddys.com/2026/05/la-cage-aux-folles-3.html): Review identifies the Theatre Rhinoceros production of the Herman and Fierstein musical. |
| mel-brooks-young-frankenstein-hope-mill-regional-2025 | musical | [Source](https://www.whatsonstage.com/news/young-frankenstein-musical-at-hope-mill-theatre-review_1698487/): Hope Mill production explicitly reviewed as the Mel Brooks musical. |
| peter-pan-off-west-end-2026 | musical | [Source](https://polkatheatre.com/event/peter-pan/): Polka describes this production as a family musical adventure with an original score. |
| ride-the-cyclone-off-west-end-2026 | musical | [Source](https://playbill.com/production/ride-the-cyclone-london-southwark-playhouse-elephant-2026): Playbill labels the 2026 Southwark production Musical. |
| ride-the-cyclone-regional-2026 | musical | [Source](https://cltc.org/event/cyclone/): City Lights identifies the Richmond and Maxwell musical, with story told through songs. |
| london-road-regional-2023 | musical | [Source](https://stageandcinema.com/2023/03/29/london-road-shattered-globe/): Theater Wit production of Blythe and Cork verbatim musical. |
| sylvia-2015 | retain play; set workKey | [Source](https://www.ibdb.com/broadway-production/sylvia-501241): Gurney play, distinct from the Pankhurst musical. |
| aladdin-off-west-end-2027 | retain play; set workKey | [Source](https://lyric.co.uk/our-2027-panto-is-aladdin/): Lyric announces Nathan Bryon pantomime, distinct from the Disney musical. |
| jekyll-and-hyde-royal-lyceum-edinburgh-regional-2024 | retain play; no edit (already keyed) | [Source](https://www.readingrep.com/stories/watch-jekyll-hyde-from-home-from-22-march/): Gary McNair one-person play with Forbes Masson. |
| the-little-mermaid-regional-2026 | retain play; set workKey | [Source](https://northcoastreptheatreschool.org/season-45/): Theatre School season describes a pantomime with Prince Finn and Octavia, not the Disney musical. |
| beauty-and-the-beast-off-broadway-2014 | retain play; set workKey | [Source](https://www.improbable.co.uk/past-projects/beauty-and-the-beast): Improbable identifies the Fraser and Muz adult fairytale transfer to Abrons in 2014. |
| the-secret-garden-off-west-end-2024 | retain play; set workKey | [Source](https://openairtheatre.com/production/the-secret-garden-2024): Holly Robinson and Anna Himali Howard adaptation, not the Simon and Norman musical. |
| the-wind-in-the-willows-off-west-end-2026 | retain play; set workKey | [Source](https://www.whatsonstage.com/news/the-wind-in-the-willows-at-rose-theatre-kingston-review_1738862/): Review explicitly says the Rose production is not a musical; Rob Evans adaptation with incidental songs by John Biddle. |
| the-full-monty-uk-tour-regional-2023 | retain play; set workKey | [Source](https://www.whatsonstage.com/news/new-tour-of-the-full-monty-to-open-this-autumn_58558/): Simon Beaufoy play opening in Cheltenham in September 2023. |
| alice-in-wonderland-off-west-end-2026 | retain play; set workKey | [Source](https://officiallondontheatre.com/show/alice-wonderland-111448221/): Riverside credits Penny Farrow and Nate Bertone, not Wildhorn or Poltergeist. |
| alice-in-wonderland-off-west-end-2025 | retain play; set workKey | [Source](https://www.whatsonstage.com/news/alice-in-wonderland-at-marylebone-theatre-review_1687554/): Penny Farrow adaptation at Marylebone, returning at Riverside in 2026. |
| frozen-2004 | retain play; no edit | [Source](https://www.ibdb.com/broadway-production/frozen-379664): Bryony Lavery play; existing workKey already separates it. |
| passion-1983 | retain play; no edit | [Source](https://www.ibdb.com/broadway-production/passion-4228): Peter Nichols play; existing workKey already separates it. |
| the-full-monty-west-end-2014 | retain play; no edit | [Source](https://www.concordtheatricals.co.uk/p/25490/the-full-monty): Simon Beaufoy play; existing workKey already separates it. |
| baby-off-west-end-2026 | retain play; no edit | [Source](https://brixtonhouse.co.uk/shows/baby/): Brixton House describes a play by Gurpreet Kaur Bhatti; existing workKey already separates it. |

The Middlemarch poster was visually inspected at public/images/shows/middlemarch-rsc-regional-2026/poster.jpg. Its red NEWS panel is part of the image. The thumbnail was inspected separately and has no news panel. The plan uses the existing clean thumbnail for the poster as well. A null poster would be reattached from the on-disk news graphic by pre-deploy checks; the non-null clean reference avoids that. No image file is edited.

The source-backed sibling settler is wired into the existing Enrich West End Dates workflow, which runs Monday and Thursday. A daily schedule needs a change to .github/workflows/ outside this worker's allowed scope. No workflow was edited.

Verification and limits:

- The acceptance command on the starting checkout failed because `tests/unit/sibling-type-mismatch.test.mjs` was absent. `git ls-tree origin/main tests/unit/sibling-type-mismatch.test.mjs` returned no entry. `git log -S 'sibling-type-mismatch' --oneline -5` could not hydrate the partial clone because the shared Git object directory is read-only; a 15-second retry with `GIT_NO_LAZY_FETCH=1` timed out. No history-based claim is made.
- `node --test tests/unit/sibling-type-mismatch.test.mjs`: 35 pass, 0 fail. Temporarily restoring `scripts/lib/show-type-settlement.js` from HEAD gives 12 pass, 23 fail; restoring the fix gives 35 pass, 0 fail. All 24 card cases are replayed with fixture model answers. This is not evidence of live model votes.
- `node --test tests/unit/sibling-type-mismatch.test.mjs tests/unit/show-type-settlement.test.mjs`: 41 pass, 0 fail.
- `node --test tests/unit/pending-fix-plans.test.mjs`: 14 pass, 0 fail. The generator's preflight reports `bro-10466: 22/22 applied cleanly`. The generator then fails to stage the plan because the shared Git index is read-only. The valid pending plan remains in this checkout and is explicitly unignored for the runner.
- `node scripts/live-data-lane.js --verify-changed --refuse-undeclared --files=tests/unit/sibling-type-mismatch.test.mjs`: 0 undeclared live tests, 0 stale markers.
- `node --test tests/unit/tmp-git-repo-teardown-retries.test.mjs tests/unit/ci-config-hygiene.test.mjs`: 27 pass, 0 fail.
- `node scripts/audit-orphan-tests.js`: all 3,791 unit test files registered. `node scripts/audit-test-yml-manifest-paths.js`: no gaps and no orphans.
- `node scripts/settle-show-types.js --show=mel-brooks-young-frankenstein-hope-mill-regional-2025,ride-the-cyclone-off-west-end-2026,ride-the-cyclone-regional-2026 --limit=3 --max-usd=1 --time-budget-min=3`: selects all three; exits 1 with `a show type needs two model keys, one of them OpenAI for the web check. Nothing settled.` The old eligibility rule selected none of those three.
- `node scripts/codex/lookup.js linear comments BRO-10466`: two comments, the locked acceptance command and the runner's claim. No newer instruction changes the card.

RULE21 cousins search (35 matches, including tests and comments):

```sh
grep -rnE --include='*.js' --include='*.mjs' --include='*.ts' --include='*.tsx' --include='*.json' --include='*.yml' "type.*\|\|.*'play'|typeForTitle\(|mapShowType\(|!show.typeCheck" src/ scripts/ data/ tests/ .github/
```

The writers include city-finder-stage.js (typeForTitle), lib/tic-stage.js (mapShowType), discover-new-shows.js, promote-ob-historical.js, promote-historical-we.js and approved-fix execution. All reach shows-write-guard, so comparison there covers these importers without changing display readers or copying a musical majority into legitimate plays. Existing render-only play fallbacks are not import decisions. The corpus comparison finds 51 suspects before the plan and 32 after. Those 32 additional, unadjudicated suspects remain for the source-backed model runner; they are not automatically corrected.

Wiring: `scripts/settle-show-types.js` calls `selectTypeCandidates`, `buildSiblingWebPrompt`, `parseSiblingWebReply`, `buildSiblingVotePrompt`, `settleSiblingType` and `unresolvedSiblingType`. `scripts/lib/shows-write-guard.js` calls `newSiblingTypeMismatches`. `.github/workflows/enrich-west-end-dates.yml:169` already invokes the settler; `.github/workflows/test.yml:46` already covers that top-level script. No new command or flag needs a workflow change. Unresolved attempts rotate behind unread candidates on the next bounded run; only a conclusive cited vote suppresses a mismatch until evidence changes. The cached kind must also equal the stored type, so a later importer reverting musical to play cannot reuse the earlier musical verdict to evade the next check.

Cost: zero new Bright Data, ScrapingBee or Browserbase requests. A pending mismatch uses one existing OpenAI web-search request and, when usable production evidence is returned, one call to each available voter (two or three). This is at most four LLM requests per attempted mismatch, using the existing per-run money, time and item limits. The existing workflow runs Monday and Thursday with a $4 budget; this change adds no cron. No paid model requests completed in this worker because the required keys were absent.

Real-data effect replay, without writing shows.json (run from the repository root):

```sh
node <<'NODE'
const fs = require('fs');
const { applyDataEdit } = require('./scripts/lib/data-edit-action');
const S = require('./scripts/lib/sibling-type-mismatch');
const { healShows } = require('./scripts/lib/heal-shows');
const before = require('./data/shows.json');
const after = structuredClone(before);
const actions = require('./data/pending-fixes/bro-10466.json').plan.actions;
for (const action of actions) {
  const result = applyDataEdit(after, action, { root: process.cwd(), today: '2027-01-01' });
  if (!result.ok) throw Error(result.reason);
}
const byId = new Map(before.shows.map(s => [s.id, s]));
const changed = after.shows.filter(s => JSON.stringify(s) !== JSON.stringify(byId.get(s.id)));
const allowed = new Set(actions.map(a => a.showId));
const moved = changed.filter(s => s.type !== byId.get(s.id).type);
const unexpected = changed.filter(s => !allowed.has(s.id));
console.log('Records:', before.shows.length, 'changed:', changed.length, 'types:', moved.length, 'unexpected:', unexpected.length);
console.log('Sibling mismatches:', S.findSiblingTypeMismatches(before.shows).length, '->', S.findSiblingTypeMismatches(after.shows).length);
for (const id of ['mel-brooks-young-frankenstein-hope-mill-regional-2025', 'ride-the-cyclone-off-west-end-2026', 'ride-the-cyclone-regional-2026', 'frozen-2004', 'sylvia-2015', 'the-full-monty-west-end-2014']) {
  console.log(id, byId.get(id).type, '->', after.shows.find(s => s.id === id).type);
}
const middle = after.shows.find(s => s.id === 'middlemarch-rsc-regional-2026');
const poster = middle.images.poster;
healShows({ _meta: {}, shows: [middle] }, { today: '2027-01-01', imagesPresent: true,
  imageExists: p => fs.existsSync('public' + p), imageSources: {}, reviewCountByShow: {} });
console.log('Clean Middlemarch poster survives deploy heal:', middle.images.poster === poster);
if (unexpected.length || moved.length !== 10 || middle.images.poster !== poster) process.exitCode = 1;
NODE
```

Observed: 7,805 records, 21 changed, 10 type changes, 0 unexpected. Young Frankenstein and both Ride the Cyclone rows change from play to musical; Frozen 2004, Sylvia 2015 and The Full Monty 2014 stay play. The poster reference survives the real deploy healer. Comparing all 24 table decisions with the replayed data gives 24/24 expected types and none still flagged as a sibling mismatch. Production data has not been changed by this replay.

Related-test verification:

- File discovery: `grep -rlE '(shows-write-guard|show-type-settlement|sibling-type-mismatch|settle-show-types)' tests scripts --include='*.test.*'` returned 30 files. Running those paths with `node --test --test-timeout 300000` reported 452 passes and one cancelled file, `tests/unit/validate-data-dry-run.test.mjs`, after `test timed out after 300000ms`. There were no assertion failures.
- Baseline check: loaded the unchanged `origin/main:scripts/lib/shows-write-guard.js` with a temporary module preload, then ran `node --test --test-timeout 300000 tests/unit/validate-data-dry-run.test.mjs` against the same corpus. It also exited 1 with `test timed out after 300000ms`. The validator and this test are unmodified.
- `node --test --test-timeout 300000 --test-name-pattern='createShowsWriteGuard' tests/unit/validate-data-dry-run.test.mjs`: all four fixture cases pass. The new sibling test and the existing type-settlement test were rerun after the final cache changes: 41 pass, 0 fail.
- The first `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet` recorded two missing-tool failures: actionlint and gitleaks. Both binaries were already installed in `/tmp/bsc-lint.0ffa8a22019b912c0bd64673`; adding that directory to PATH fixes tool discovery. `PATH=/tmp/bsc-lint.0ffa8a22019b912c0bd64673:$PATH bash scripts/lib/gitleaks-code-paths.sh` passes with no leaks in scripts, src or .github. An exploratory bare `actionlint -color` reports pre-existing shellcheck warnings; the gauntlet uses its own configured actionlint invocation.
- Final workflow audit: `PATH=/tmp/bsc-lint.0ffa8a22019b912c0bd64673:$PATH GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet` completed with `lint-workflows: all gates green`, `gate lint-workflows: exit 0`, in 396 seconds. Read the complete gate log; no remaining failed gate.

Remaining for delivery: run the live multi-model settlement with service keys, including the 32 other corpus suspects; add a daily caller or schedule in the protected workflow layer (the existing caller runs Monday and Thursday); apply the pending private-data plan after landing and verify production. Nothing in this report claims those live steps happened. Owner action: none for reviewing this worker's diff.
