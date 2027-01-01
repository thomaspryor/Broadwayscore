# BRO-10333: held verdict review, 2026-12-31

## Final decision, 2027-01-01: restore none

This supersedes the "partial" status and the per-file "Hold" rows below.

The manifest was rebuilt against a blob-less clone with full history, so every held path now has its source (and superseding) blob in `heldSources`. 86 files are held (the other 4 of the original 90 no longer exist, so there is nothing to restore into). All 86 historical verdicts were read next to the current record.

* **61 are not in reviews.json.** Their exclusion already comes from the record itself, not from the stripped verdict. Putting the reasoning back changes nothing a reader sees.
* **25 are published in reviews.json.** Their historical verdicts accuse the review (wrong production, invalid, non-review). Restoring any of them could drop a live review. Where the current text was sampled, it is a review of the listed production and the old verdict was wrong (venue naming such as Young Vic or Royal Court, a declared prior run, or a scrape that has since been replaced).

No private record was changed and no paid verifier was run. Manifest `entries` stays empty, so an apply run of `repair-bare-cv-verdicts.js` restores nothing.

Status: **partial, keep the card open**. No private files were changed and no historical verdict was restored. This report is a frozen triage of every path in BRO-9746's held list, not a claim that all 90 files have been resolved.

The manifest contains 90 held paths. The supplied private checkout at `31c1fc9fc` contains 86 of them, all still bare: 60 have a `fullText` field and 26 do not. Four paths are absent. I inspected the records, available text evidence, existing exclusions, manual clears, settlements and show windows. Where the evidence is partial, the decision remains held. No metadata was inferred from URLs. These notes paraphrase observations and contain no review text.

The historical full verdicts could not be inspected: `git -C data/review-texts rev-parse --is-shallow-repository` returned `true`, and `node scripts/repair-bare-cv-verdicts.js --build-manifest=/dev/null` refused with `is shallow; pass --history-repo=<full or blob-less clone>`. The old manifest records only filenames for held records, with neither source nor superseding revision. A paid verifier run was neither requested nor started. The 335 no-matching-history cases remain outside this repair.

Decisions: 4 missing file; 35 hold: exclusion supported; 13 do not restore accusation; 26 hold: no full body; 12 hold: inspect source. An exclusion supported by current evidence is only a candidate for eventual context restoration: first retrieve its actual source, check any newer verdict and compare the body and manual overrides. A manual clear or current matching review is a reason not to revive an older accusation, not permission to manufacture a clean verdict.

The manifest writer now retains `heldSources` containing source blob/commit, a hold reason, and a superseding blob/commit where applicable. The old `held` array and apply-only `entries` stay compatible. The new fixture-only acceptance test protects that evidence and separation. **A green test does not prove this private-data backfill is complete.**

## Per-file decisions

| # | File | Decision | Evidence and next action |
| --- | --- | --- | --- |
| 1 | `a-strange-loop-2022/independent--isobel-lewis.json` | Missing file | File absent. Do not resurrect a deleted or renamed record without its history. |
| 2 | `antigone-1971/guardian--arifa-akbar.json` | Hold: exclusion supported | Body describes the modern Inua Ellams adaptation and Open Air Theatre in London; this entry closed in 1971. |
| 3 | `anything-goes-2011/daily-mail--patrick-marmion.json` | Missing file | File absent. Do not resurrect a deleted or renamed record without its history. |
| 4 | `becky-shaw-2026/nysr--frank-scheck.json` | Do not restore accusation | Current Frank Scheck review names the April 2026 Helen Hayes run; wrongProductionOverride is already true. Do not restore the accusing verdict. |
| 5 | `bedlams-othello-off-broadway-2026/front-row-center--sarah-downs.json` | Do not restore accusation | Body names Bedlam, Eric Tucker and the West End Theatre through May 31; production and article manual clears already exist. |
| 6 | `bill-bailey-vaudevillean-off-west-end-2026/standard--bruce-dessau.json` | Do not restore accusation | Current body critically evaluates Vaudevillean and gives the February 6 end date. A recorded three-vote live settlement accepts it as a review. |
| 7 | `blood-of-my-blood-west-end-2026/guardian--unknown.json` | Do not restore accusation | Body names Joy Nesbitt and the Royal Court run through November 7; an existing production manual clear protects it. |
| 8 | `cirque-berserk-west-end-2026/broadwayworld--franco-milazzo.json` | Hold: no full body | No fullText. Stored publication date is February 2023, before this October 2026 run; existing production exclusion should remain. |
| 9 | `dick-whittington-adults-only-off-west-end-2026/beyondthecurtain--unknown.json` | Hold: exclusion supported | Body explicitly describes Castle Theatre, Wellingborough, not the Kings Head adults-only production. Existing unanimous rejection agrees. |
| 10 | `fences-1987/nytimes--jesse-green.json` | Do not restore accusation | Archive body explicitly identifies April 1987 and the James Earl Jones/Mary Alice cast. Existing manual clear contradicts the later ensemble rejection. Do not restore that accusation. |
| 11 | `ghosts-1982/times-uk--clive-davis.json` | Hold: no full body | No fullText. Stored publication date is April 2025; this entry closed in October 1982. |
| 12 | `girls-off-west-end-2026/everything-theatre--sara-west.json` | Hold: inspect source | Current body names the Young Vic Maria Studio and reviews the Chibok drama; a recorded live settlement accepts it. The stripped source still needs inspection. |
| 13 | `girls-off-west-end-2026/london-theatre--anya-ryan.json` | Do not restore accusation | Body names the Young Vic run through November 21 and Maria Theatre in the booking information. Existing manual clear addresses the venue-name false positive. |
| 14 | `girls-off-west-end-2026/timeout-london--roisin-teeling.json` | Hold: inspect source | Body evaluates Theresa Ikoko, the three characters and the performances. Inspect the historical hold before adding any context to the clean flags. |
| 15 | `god-of-carnage-2009/guardian--susannah-clapp.json` | Hold: exclusion supported | A multi-show article discusses a London revival alongside Never Have I Ever; stored date is 2023, after this Broadway entry closed in 2010. |
| 16 | `god-of-carnage-2009/independent--alice-saville.json` | Missing file | File absent. Do not resurrect a deleted or renamed record without its history. |
| 17 | `good-1982/independent--anya-ryan.json` | Hold: no full body | No fullText. Stored publication date is October 2022; this entry closed in 1983. |
| 18 | `hamilton-tour-2024/broadstreetreview--unknown.json` | Hold: exclusion supported | Body and unanimous rejection identify American Moor at Lantern Theater, not Hamilton. Preserve the wrong-show exclusion. |
| 19 | `harry-potter-and-the-cursed-child-one-part-west-end-2026/amny--matt-windman.json` | Hold: exclusion supported | Body is a Broadway news roundup on closures and runtime changes, dated October 2024, not a review of the 2026 London run. |
| 20 | `heathers-the-musical-off-west-end-2026/times-uk--ann-treneman.json` | Hold: exclusion supported | Only a 206-character stub naming Theatre Royal Haymarket, dated 2018. The tracked run is Marble Arch in 2026. Do not infer a valid review from clean bare flags. |
| 21 | `iceboy-regional-2026/around-the-town-chicago--alan-bresloff.json` | Do not restore accusation | Body evaluates the Goodman Albert Theatre production and its cast. An existing production manual clear protects this matching review. |
| 22 | `inter-alia-west-end-2026/telegraph--dominic-cavendish.json` | Hold: no full body | No fullText. Stored publication date is July 2025, before the March 2026 transfer. Inspect history and any applicable prior-run evidence before restoring. |
| 23 | `juno-and-the-paycock-1988/guardian--tim-adams.json` | Hold: exclusion supported | Body describes the centenary production; stored date is October 2024, not the Broadway run that closed in 1988. |
| 24 | `just-in-time-2025/amny--matt-windman.json` | Hold: exclusion supported | Body reports replacement casting for several Broadway shows. Existing not_a_review rejection is consistent with the news format. |
| 25 | `kelly-mccaughan-catholic-guilt-off-broadway-2026/uktw--uk-theatre-web.json` | Hold: exclusion supported | Only a 479-character excerpt, dated August 2024. Existing production rejection precedes the 2026 SoHo Playhouse run. Full source evidence is missing. |
| 26 | `king-lear-2019/independent--alice-saville.json` | Hold: no full body | No fullText. Stored date is November 2023 and existing ensemble rejection says wrong production for this 2019 entry. |
| 27 | `macbeth-2022/daily-mail--patrick-marmion.json` | Missing file | File absent. Do not resurrect a deleted or renamed record without its history. |
| 28 | `macbeth-2022/guardian--arifa-akbar.json` | Hold: exclusion supported | Body compares contemporary London Macbeth productions; stored date is October 2024, after the 2022 Broadway entry closed. |
| 29 | `macbeth-2022/independent--alice-saville.json` | Hold: no full body | No fullText. Stored date is October 2024; existing production exclusion concerns the 2022 Broadway entry. |
| 30 | `macbeth-2022/whatsonstage--sarah-crompton.json` | Hold: no full body | No fullText. Stored date is October 2024; top-level production exclusion remains despite clean bare flags. |
| 31 | `medea-2002/guardian--arifa-akbar.json` | Hold: exclusion supported | Body names Sophie Okonedo in a 2023 staging; the tracked Broadway production is from 2002. |
| 32 | `medea-2002/independent--alice-saville.json` | Hold: no full body | No fullText. Stored date is February 2023, after the 2002 production. |
| 33 | `mexodus-off-broadway-2026/nytimes--brittani-samuel.json` | Hold: inspect source | Body names Minetta Lane in September 2025, which shows.json explicitly declares as a prior run of the 2026 transfer. Do not assume the earlier date is wrong production. |
| 34 | `mrs-warrens-profession-2010/daily-mail--patrick-marmion.json` | Hold: no full body | No fullText. Stored date is May 2025; this Broadway entry is from 2010. |
| 35 | `mrs-warrens-profession-2010/guardian--arifa-akbar.json` | Hold: exclusion supported | Body discusses the modern mother-and-daughter revival; stored date is May 2025, not the 2010 Broadway production. |
| 36 | `mrs-warrens-profession-2010/independent--alice-saville.json` | Hold: no full body | No fullText. Stored date is May 2025; this Broadway entry is from 2010. |
| 37 | `mrs-warrens-profession-2010/times-uk--clive-davis.json` | Hold: no full body | No fullText. Stored date is May 2025; this Broadway entry is from 2010. |
| 38 | `much-ado-about-nothing-1984/guardian--arifa-akbar.json` | Hold: exclusion supported | Body describes Jamie Lloyds modern staging; stored date is February 2025, not the 1984 Broadway production. |
| 39 | `murder-cathedral-off-west-end-2026/plays-international--jeremy-malies.json` | Hold: inspect source | Body names Orange Tree at Saint John the Divine in Richmond, then a Bath transfer. The off-site venue is explicit; do not infer wrong production from venue wording alone. |
| 40 | `my-neighbour-totoro-west-end-2025/camdennewjournal--unknown.json` | Hold: exclusion supported | Body is a film review of the Studio Ghibli animation, dated August 2024. Preserve the film and wrong-production exclusions. |
| 41 | `my-neighbour-totoro-west-end-2025/islingtontribune--unknown.json` | Hold: exclusion supported | Body is the same film-review subject, dated August 2024. Preserve the film and wrong-production exclusions. |
| 42 | `nero-off-west-end-2026/theatre-weekly--greg-stewart.json` | Do not restore accusation | Body evaluates the UK premiere, Steven Sater, Lindsay Posner and Andrew Barth Feldman. Existing manual clear protects it. |
| 43 | `next-to-normal-2009/guardian--emma-john.json` | Hold: exclusion supported | Body describes the Donmar revival; stored date is June 2024, not the 2009 Broadway production. |
| 44 | `next-to-normal-2009/independent--alice-saville.json` | Hold: no full body | No fullText. Stored date is June 2024; existing exclusion concerns the 2009 Broadway entry. |
| 45 | `now-you-see-me-live-2026/boston-herald--marilyn-stasio.json` | Hold: exclusion supported | Body is a Mark Kennedy AP feature built around performer and producer quotes; record credits Marilyn Stasio. Existing not_a_review rejection is consistent. Do not fabricate a historical verdict. |
| 46 | `once-on-this-island-2017/guardian--susannah-clapp.json` | Hold: exclusion supported | Multi-show body includes The Second Woman; stored date is May 2023. Existing ensemble rejection identifies a different production from the 2017 Broadway run. |
| 47 | `parcel-from-america-off-broadway-2026/off-off-online--marc-miller.json` | Hold: inspect source | Body critically evaluates Parcel from America and names Theatre Row through November 22. Historical reason for holding the clean flags is unavailable. |
| 48 | `passing-strange-2008/guardian--susannah-clapp.json` | Hold: exclusion supported | Multi-show body is dated May 2024, long after the 2008 Broadway run. Preserve the existing production exclusion. |
| 49 | `peter-pan-off-west-end-2026/harry-theatre-life--harry-brogan.json` | Hold: exclusion supported | Body explicitly reviews Birmingham Rep, not the London entry. Preserve the production exclusion. |
| 50 | `peter-pan-off-west-end-2026/musical-theatre-review--rob-bartley.json` | Hold: exclusion supported | Body explicitly names Birmingham Repertory Theatre through January 2027. Preserve the production exclusion on the London entry. |
| 51 | `phyl-off-broadway-2026/theatermania--rachel-graham.json` | Hold: inspect source | Body reviews the Mint Theater production and Lily Ganser. Historical reason for holding the clean flags is unavailable. |
| 52 | `play-on-1997/guardian--arifa-akbar.json` | Hold: exclusion supported | Body and February 2025 date concern a later revival, not the 1997 Broadway run. |
| 53 | `play-on-1997/observer--susannah-clapp.json` | Hold: exclusion supported | Body and February 2025 date concern a later revival, not the 1997 Broadway run. Outlet correction to Observer must also remain intact. |
| 54 | `plaza-suite-2022/guardian--susannah-clapp.json` | Hold: exclusion supported | Multi-show article includes Till the Stars Come Down; stored date is January 2024, after the 2022 Broadway run closed. |
| 55 | `plaza-suite-2022/whatsonstage--sarah-crompton.json` | Hold: no full body | No fullText. Stored date is January 2024; top-level production exclusion remains despite clean bare flags. |
| 56 | `proof-2000/village-voice--michael-feingold.json` | Hold: exclusion supported | Only a 478-character excerpt, dated June 2000 before the declared Broadway window. Existing contamination remediation forbids treating it as the Broadway review without prior-run evidence. |
| 57 | `ragtime-2025/theatre-reviews-limited--joseph-verlezza.json` | Do not restore accusation | Body explicitly names the October 2025 Vivian Beaumont production. Existing production and article manual clears should not be overruled. |
| 58 | `richard-iii-west-end-2014/guardian--susannah-clapp.json` | Do not restore accusation | Body is a critical review of Martin Freeman and Jamie Lloyd at Trafalgar Studios in July 2014. The bare wrongArticle flag conflicts with the current text. |
| 59 | `rose-2000/guardian--kate-kellaway.json` | Hold: exclusion supported | Multi-show body includes Aspects of Love and is dated May 2023, not the Rose production that closed in 2000. |
| 60 | `shirley-valentine-1989/daily-mail--patrick-marmion.json` | Hold: no full body | No fullText. Stored date is March 2023; this entry closed in 1989. |
| 61 | `shirley-valentine-1989/independent--jessie-thompson.json` | Hold: no full body | No fullText. Stored date is March 2023; this entry closed in 1989. |
| 62 | `skeleton-crew-2022/guardian--arifa-akbar.json` | Hold: exclusion supported | Body and July 2024 date concern a later production, after the 2022 Broadway entry closed. |
| 63 | `stereophonic-2024/times-uk--dominic-maxwell.json` | Hold: no full body | No fullText. Stored date is June 2025, after the Broadway entry closed in January 2025. |
| 64 | `surinderella-off-west-end-2026/everything-theatre--bobby-tee.json` | Hold: inspect source | Body names the Stratford East stop of the UK tour through October 31. A tour reference alone is not evidence against the tracked stop. |
| 65 | `tango-after-dark-off-west-end-2026/firstnightmagazine--guillermo-nazara.json` | Hold: exclusion supported | Body is a question-and-answer interview with German Cornejo. Existing unanimous not_a_review rejection agrees. |
| 66 | `the-banality-of-evil-hannah-arendt-france-1940-off-west-end-2026/thestage--dave-fargnoli.json` | Hold: inspect source | Body evaluates the drama and explicitly discusses the Arcola set. Historical hold on the clean flags needs inspection. |
| 67 | `the-bridge-off-west-end-2026/london-theatre--cheryl-markosky.json` | Hold: inspect source | Body evaluates Alaa Shehada at the Bush through November 11. Historical hold on the clean flags needs inspection. |
| 68 | `the-bridge-off-west-end-2026/pinkprincetheatre--neill-kovacic-clarke.json` | Hold: inspect source | Body names the Bush main space and critically evaluates the performance and staging. Historical hold on the clean flags needs inspection. |
| 69 | `the-children-off-west-end-2026/huffpost--christian-lewis.json` | Hold: no full body | No fullText and no publication date. Existing wrong-show and production exclusions have legacy audit markers; do not invent supporting context. |
| 70 | `the-children-off-west-end-2026/stagebuddy--elyse-trevers.json` | Hold: exclusion supported | Body says the production has arrived from London and mentions the 2017 awards, inconsistent with the tracked 2026 Lyric Hammersmith staging. |
| 71 | `the-children-off-west-end-2026/theater-pizzazz--carol-rocamora.json` | Hold: no full body | No fullText and no publication date. Existing wrong-show and production exclusions have legacy audit markers; do not invent supporting context. |
| 72 | `the-children-off-west-end-2026/village-voice--michael-feingold.json` | Hold: no full body | No fullText and no publication date. Existing wrong-show and production exclusions have legacy audit markers; do not invent supporting context. |
| 73 | `the-conversation-off-broadway-2026/theconversation--henry-f-fradella.json` | Hold: exclusion supported | Body concerns AI-generated police reports and criminal justice. It is not theatre criticism; existing unanimous wrong-show rejection agrees. |
| 74 | `the-corn-is-green-1983/guardian--arifa-akbar.json` | Hold: exclusion supported | Body names Nicola Walker at the National Theatre in London; stored date is April 2022, not the 1983 Broadway production. |
| 75 | `the-curious-case-of-benjamin-button-off-broadway-2026/lighting-and-sound-america--david-barbour.json` | Hold: inspect source | Body evaluates Andrew Durand as Benjamin Button but also discusses another Public Theater work. Inspect the source articleType and full historical verdict before treating this as a single-review restoration. |
| 76 | `the-importance-of-being-earnest-2011/daily-mail--patrick-marmion.json` | Hold: no full body | No fullText. Stored date is October 2025; this Broadway entry closed in June 2011. |
| 77 | `the-importance-of-being-earnest-2011/times-uk--clive-davis.json` | Hold: no full body | No fullText. Stored date is October 2025; this Broadway entry closed in June 2011. |
| 78 | `the-importance-of-being-earnest-2011/whatsonstage--alex-wood.json` | Hold: no full body | No fullText. Stored date is October 2025; top-level production exclusion remains despite clean bare flags. |
| 79 | `the-kings-ransom-off-west-end-2026/plays-international--neil-dowden.json` | Do not restore accusation | Body explicitly reviews the Donmar production, cast and design. A recorded three-vote live settlement accepts it; do not restore an older wrong-production accusation. |
| 80 | `the-kings-ransom-off-west-end-2026/standard--nick-curtis.json` | Do not restore accusation | Body critically evaluates Stuart Slade, Matthew Dunster and Charlie Cox at the Donmar. Bare wrongArticle conflicts with the current text. |
| 81 | `the-lehman-trilogy-2021/daily-mail--patrick-marmion.json` | Hold: no full body | No fullText. Stored date is October 2024, after the Broadway entry closed in January 2022. |
| 82 | `the-lehman-trilogy-2021/guardian--arifa-akbar.json` | Hold: exclusion supported | Body explicitly names Gillian Lynne Theatre, London, not the Nederlander Broadway run. The stored date also falls after Broadway closed. |
| 83 | `the-lehman-trilogy-2021/observer--susannah-clapp.json` | Hold: exclusion supported | Multi-show body explicitly locates Lehman at Gillian Lynne Theatre. Preserve the exclusion and corrected Observer outlet. |
| 84 | `the-lehman-trilogy-2021/times-uk--dominic-cavendish.json` | Hold: no full body | No fullText. Existing ensemble rejection identifies Gillian Lynne, London, rather than Broadway. Stored date is October 2024. |
| 85 | `the-pillowman-2005/independent--jessie-thompson.json` | Hold: no full body | No fullText. Stored date is June 2023; this entry closed in September 2005. |
| 86 | `the-tempest-1995/guardian--arifa-akbar.json` | Hold: exclusion supported | Body describes Sigourney Weavers West End debut, not the 1995 Broadway production. Stored date is December 2024. |
| 87 | `the-tempest-1995/whatsonstage--sarah-crompton.json` | Hold: no full body | No fullText. Stored date is December 2024; this entry closed in 1995. |
| 88 | `to-kill-a-mockingbird-west-end-2026/telegraph--diane-snyder.json` | Hold: exclusion supported | Body is mostly subscription/navigation text with a Jeff Daniels cast caption and December 2018 date. It cannot validate the 2026 London run. |
| 89 | `tosca-english-national-opera-west-end-2026/theqr--unknown.json` | Hold: inspect source | Body evaluates the ENO staging and distinguishes it from the 2022/23 predecessor. Prior-production mentions alone cannot justify restoring an accusation. |
| 90 | `vanya-off-broadway-2025/thewrap--robert-hofler.json` | Do not restore accusation | Current body explicitly reviews Andrew Scott at Lucille Lortel in March 2025. Existing manual clear protects the matching review. |

## Verification and limits

- Reproduction: `node --test tests/unit/bare-cv-held-resolved.test.mjs` initially failed because the path did not exist. `git ls-tree origin/main tests/unit/bare-cv-held-resolved.test.mjs` returned no entry.
- Main history: `git -c remote.origin.promisor=false log -S 'held.push(rel)' --oneline -5 -- scripts/repair-bare-cv-verdicts.js` found `4ac994e274e`, the BRO-9746 repair. The original writer already calls `restoreCvContext`; this change repairs the manifest evidence omission, not scoring logic.
- Cousins: `rg -n 'held\.push|heldSources|findSourceVerdict|restoreCvContext' src scripts data tests .github` located the single bare-verdict manifest writer and the already-fixed rebase writer. Other held lists belong to unrelated systems. True flags, invalid verdicts, wrong-show, non-review and superseded verdicts all use the same corrected manifest path.
- Wiring: `scripts/repair-bare-cv-verdicts.js` imports and calls `buildRepairManifest` inside its existing `--build-manifest` route. Existing `test.yml` already lists that top-level script. No workflow changed.
- Red/green: with only held-source retention reverted, the acceptance test failed 10/10. Restoring it passed 10/10. The old repair test plus the new test passed 24/24 under `node --test --test-timeout 300000 tests/unit/bare-cv-held-resolved.test.mjs tests/unit/bare-cv-repair.test.mjs`.
- `node scripts/live-data-lane.js --verify-changed --refuse-undeclared --files=tests/unit/bare-cv-held-resolved.test.mjs`: zero undeclared live reads and zero stale markers. The fixture test never reads this report or the private corpus.
- `node --test tests/unit/tmp-git-repo-teardown-retries.test.mjs tests/unit/ci-config-hygiene.test.mjs`: 27/27 passed. `node scripts/audit-test-yml-manifest-paths.js`: no gaps. `node scripts/audit-orphan-tests.js`: all 3744 unit test files registered.
- `node scripts/codex/lookup.js linear comments BRO-10333` returned two comments: the locked verification command and the runner claim. No newer instruction changed the scope.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`: completed in 256 seconds; the gate reported exit 1 only for missing `actionlint` and missing `gitleaks`. The log was read through its final failure list. The path-coverage, dependency, registration and write-routing audits passed. Scanner coverage must be supplied by the runner before landing.
- Cost: zero new paid fetches, LLM calls or API calls per manifest run. No cron was added. One read-only Linear comments lookup was made during this investigation.

The read-only real-data experiment used three current full verdicts as source snapshots and simulated stripping their context in memory. This is **not** recovery of the 90 historical sources. With the retention fix reverted, all three remained held but retained zero source references; with it restored, all three remained held and retained three source references. Restorable entries stayed zero and private writes stayed zero in both runs. The original list remained 86 bare and four absent.

| Real source used for stripping replay | Case | Retained references before / after |
| --- | --- | --- |
| `101-dalmatians-off-west-end-2022/empire--angie-errigo.json` | production flag | 0 / 1 |
| `101-dalmatians-off-west-end-2022/gay-times--chris-selman.json` | article flag | 0 / 1 |
| `101-dalmatians-off-west-end-2025/timeout-london--nina-culley.json` | invalid verdict | 0 / 1 |

Command run: `node .tmp-bro-10333/replay.cjs`. The temporary helper was removed after use. Its read-only experiment is reproducible with the following command from the checkout:

```sh
node <<'NODE'
const fs = require('fs');
const { execFileSync } = require('child_process');
const { buildRepairManifest } = require('./scripts/lib/bare-cv-repair');
const files = [
  '101-dalmatians-off-west-end-2022/empire--angie-errigo.json',
  '101-dalmatians-off-west-end-2022/gay-times--chris-selman.json',
  '101-dalmatians-off-west-end-2025/timeout-london--nina-culley.json',
];
const git = (...args) => execFileSync('git', ['-C', 'data/review-texts', ...args], { encoding: 'utf8' }).trim();
for (const file of files) {
  const source = JSON.parse(fs.readFileSync('data/review-texts/' + file));
  const flags = Object.fromEntries(Object.entries(source.contentVerification)
    .filter(([k]) => ['wrongProduction', 'wrongArticle', 'isFilmTv'].includes(k)));
  const ref = { blob: git('rev-parse', 'HEAD:' + file), commit: git('rev-parse', 'HEAD') };
  const result = buildRepairManifest([file], () => ({ ...source, contentVerification: flags }),
    new Map([[file, [ref]]]), new Map([[ref.blob, source]]));
  console.log({ file, held: result.held.length, retained: result.heldSources?.length || 0, restorable: result.entries.length });
}
NODE
```

## Remaining work

Obtain the full private review history and reconstruct the held-source references without running the paid content verifier. Compare each candidate source and any superseding verdict against the current body and clears using the table above. Investigate the four missing paths without recreating them blindly. For the 26 records without a full body, inspect available historical content before approving restoration. Only then prepare authorized private-data changes and verify score impact. No restoration plan has been fabricated from missing verdicts. The 335 no-history cases remain explicitly deferred; no paid re-run was started.
