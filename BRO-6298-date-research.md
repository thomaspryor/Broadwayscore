# West End 2015-16: date research

Research for BRO-6298, 2026-12-08. These are leads for the historical promotion pipeline, not additions to shows.json. Check the production, venue, eligibility and actual final performance before promotion. A scheduled end date alone does not prove a run was not extended or cut short. No dates below were inferred from the last A-Z listing.

Update 2026-12-09: the season audit passes, but its completeness report still identifies nine missing reference productions. The promotion dry run rejects all nine for the reasons below. The archive records distinguish actual closing nights from advance booking dates; no closing dates have been written to show records.

| Production and venue | Source evidence | Follow-up |
| --- | --- | --- |
| People, Places and Things, Dorfman Theatre | The [National Theatre archive](https://catalogue.nationaltheatre.org.uk/CalmView/Record.aspx?id=PERF9976&src=CalmView.Performance) records first performance 25 August, press night 1 September and closing night 4 November 2015. | The 2016 Wyndham's transfer is already on the site. Resolve the distinct earlier run and validate the venue before promotion. |
| Here We Go, Lyttelton Theatre | The [National Theatre archive](https://catalogue.nationaltheatre.org.uk/CalmView/Record.aspx?id=PERF10038&src=CalmView.Performance) records first performance 25 November, press night 27 November and closing night 19 December 2015. | The season reference's 1 December date differs from the archive. Validate the venue and resolve that discrepancy before promotion. |
| The Secret Garden, Ambassadors Theatre | [London Theatre](https://www.londontheatre.co.uk/theatre-news/news/the-secret-garden-musical-at-ambassadors-theatre) announced 27 July to 31 August 2016, with opening night 3 August. | Confirm the actual final performance and eligibility of this child-cast production. |
| The Rocky Horror Show, Playhouse Theatre | [WhatsOnStage](https://www.whatsonstage.com/news/rocky-horror-show-extends-west-end-run_38599/) announced an extension to 26 September 2015; [Dress Circle](https://www.dresscircle.co.uk/shows/rocky-horror-show/playhouse-theatre-london) retrospectively lists 11 to 26 September. | Validate the venue and review eligibility. The original [Official London Theatre announcement](https://officiallondontheatre.com/news/richard-obrien-leads-london-rocky-horror-302544/) gives the superseded 19 September date. |
| All On Her Own, Garrick Theatre | [British Theatre Guide](https://www.britishtheatreguide.info/reviews/harlequinade-al-garrick-12247) lists the double bill from 17 October 2015 to 16 January 2016, while [London Theatre Direct](https://www.londontheatredirect.com/play/harlequinade-all-on-her-own-tickets) lists 24 October to 13 January. | Resolve the conflicting dates and whether a separate entry is appropriate for the double bill; the site already has Harlequinade. |
| Derren Brown: Miracle, Palace Theatre | [London Theatre](https://www.londontheatre.co.uk/theatre-news/news/derren-brown-brings-miracle-to-the-palace-theatre) announced 11 November 2015 to 16 January 2016. | Actual closing remains unverified; the approvals file rejects this magic solo show as out of scope. |
| The Illusionists: Witness The Impossible, Shaftesbury Theatre | [The Upcoming](https://www.theupcoming.co.uk/2015/11/20/the-illusionists-witness-the-impossible-at-the-shaftesbury-theatre-theatre-review/) lists a scheduled end of 3 January 2016. | Actual closing remains unverified; the approvals file rejects this touring magic show as out of scope. |
| Nina Conti: In Your Face, Criterion Theatre | The [Criterion Theatre archive](https://www.criterion-theatre.co.uk/documentdownload.axd?documentresourceid=106) records 25 February to 12 March 2016. | Validate the venue and review eligibility; the promotion dry run reports no qualifying review signal. |
| Impossible, Noël Coward Theatre | [Theatrecrafts' venue chronology](https://theatrecrafts.com/pages/home/venues/noel-coward-theatre/) lists 8 July to 27 August 2016, attributing the chronology to the theatre. | Check the distinct 2016 run against the existing 2015 record and validate venue and eligibility. |

The current A-Z artifact reports zero entries for issues 159, 160 and 163. The checked-in parser fixtures cover one page each of 159 and 163, not the complete issues. Rebuild from the full Theatre Record dumps before treating enumeration as complete. Other unresolved titles still require individual sources; leave missing closing dates blank.

## Further source checks, 2026-12-17

- **The Secret Garden:** [Musical Theatre Review](https://musicaltheatrereview.com/the-secret-garden-ambassadors-theatre/) reviewed the Ambassadors production on 4 August and gives 31 August as its scheduled end. It describes the British Theatre Academy's rotating cast of young people under 23. This adds an independent review and eligibility evidence, but does not establish the actual final performance; do not enter a closing date on this evidence alone.
- **The Rocky Horror Show:** the [production's own announcement](https://rockyhorror.co.uk/news/extra-week-of-london-shows-added) confirms that eight extra Playhouse performances were scheduled for 21 to 26 September 2015. This supports the extension already noted above, but is an advance announcement rather than a record of the final performance.
- **Evening at the Talk House, Dorfman Theatre:** the [National Theatre archive](https://catalogue.nationaltheatre.org.uk/CalmView/Record.aspx?id=PERF10034&src=CalmView.Performance) records a first performance on 17 November 2015 and 66 performances, but its closing field says 30 March **2015**, before the opening. [Playbill](https://playbill.com/article/wallace-shawns-evening-at-the-talk-house-makes-world-premiere-at-londons-national-tonight-com-372950) confirms the 24 November 2015 press opening. A [theatre chronology](https://histoiredumusical.be/theatres/national-theatre-dorfman-theatre/) lists 30 March 2016 as the final performance, but the archive's inconsistent year needs independent verification before using it. This production is currently in the season reference's uncorroborated list, so it is not a promotion candidate.

## Verified evidence wired into promotion, 2026-12-14

The National Theatre archive records above were rechecked. Their first-performance, press-night and actual closing dates now live in `data/audit/we-season-reference/run-date-evidence.json`, separate from the regenerated reference lists. `referenceCandidates()` uses them only when title, venue, original reference start and production URL all match. `promote-historical-we.js` preserves the archive attribution and evidence URL in its output. No private show or review records were edited.

| Candidate | Before: first / press / closing | After: first / press / closing |
| --- | --- | --- |
| People, Places and Things, Dorfman | 2015-09-01 / 2015-09-01 / unknown | 2015-08-25 / 2015-09-01 / 2015-11-04 |
| Here We Go, Lyttelton | 2015-12-01 / 2015-12-01 / unknown | 2015-11-25 / 2015-11-27 / 2015-12-19 |

All On Her Own's date conflict is resolved: the [company's repertory schedule](https://fairypoweredproductions.com/zoe-wanamaker-and-john-dagleish-join-the-kenneth-branagh-theatre-company/) distinguishes the Rattigan double bill (24 October 2015 to 13 January 2016, press performance 7 November) from The Winter's Tale (17 October to 16 January). A [later London Theatre casting report](https://www.londontheatre.co.uk/theatre-news/news/full-cast-announced-for-elegy-at-the-donmar-warehouse) explicitly confirms that Harlequinade / All On Her Own ended on 13 January 2016. The existing `harlequinade-west-end-2015` row has those dates. A sourced `same-production` entry in `gap-justifications.json` now prevents a duplicate promotion.

Real-data comparison across seven reference seasons changed exactly three candidate records: the two archive-dated runs and the double-bill mapping. Other seasons were unchanged. The 2015-16 promotion dry run increased from three to five promotable rows, with the two National Theatre productions added. This is a planning result, not an executed promotion. The season audit was already `SEASON PASS`; its advisory reference coverage changes from 51/60 to 52/60 in scope.

The RULE21 cousin search also found two parsers inventing closing days from month-only source text: Theatricalia and Show Score substituted month-end. Those branches now return unknown closing dates. The historical reference builder's existing month-only start anchors remain unchanged; removing them would drop entries from season enumeration before archive evidence can repair their dates. The existing Theatricalia cache discarded raw date text, so a month-end in that cache alone cannot establish whether a closing date was estimated. No cached or private dates were bulk-cleared on that assumption.

Remaining work: rebuild the full A-Z issues, validate venues before adding the two newly dated candidates, apply additions through the authorized private-data pipeline, and run review/poster/metadata enrichment for those additions. Rocky Horror, The Secret Garden and the other unresolved entries retain the eligibility, distinct-run and final-performance checks above. The strict data validator still reports the unrelated shouted title `THE FULL MONTY` on `the-full-monty-regional-2027`, as it did before this change.

## Verification, 2026-12-14

- `node scripts/validate-data.js --strict`: failed before and after with the same one title error above. The validator also could not write its refusal sentinel outside this checkout (`EROFS`).
- `node scripts/audit-we-historical-season.js --season=2015-2016`: `SEASON PASS` before and after. Existing reviews and the 22-row fact-check sample were already passing; no new enrichment was executed.
- `node scripts/promote-historical-we.js --season=2015-2016 --verbose`: passed; `Will promote: 3` before, `Will promote: 5` after.
- `node --test --test-timeout 300000 tests/unit/we-historical-sourced-dates.test.mjs`: six passed. Loading the original HEAD sources and original gap justifications in an isolated test process produced four failures and two passes. No working files were changed for that reverted-code check.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`: completed all substantive checks; the final failure list contains only missing `actionlint`, permitted by this worker's instructions. Both test dependency/trigger audits passed. Another worker removed the shared temporary directory near completion, causing report-bookkeeping `ENOENT` errors; this run's separate captured log retained the full check output.
- Real archived Show Score pages: Club NVRLND's `Ends Mar 2027` changes from `2027-03-31` to null. The day-specific `Ends Nov 29` for MsBLACKforPresident, year-boundary `Ends Jan 03` for A Homo Alone 2, and `Closed` for The Children remain unchanged. One of four sampled status records changes; no stored show records were written.
- Main check: HEAD and origin/main both resolved to `69898805d470cbb04de1ca95087cc4e91e716e54` before edits. `git log -S 'BRO-6298' --oneline -5` could not fetch missing partial-clone history because the common Git object directory is read-only. The baseline commands above ran on that unchanged main tree.
- Wiring: `build-we-season-reference.js` calls `parseTheatricaliaList`; `promote-historical-we.js` calls `referenceCandidates` and `historicalDateProvenance`; `extractStatusFromHtml` and `discover-new-shows.js` call `parseShortDate`.
- Cost: zero added paid fetches, LLM calls or API calls per run. The existing Show Score refresh runs weekly on Wednesday at 06:00 UTC; its schedule is unchanged. No workflows were edited.

The targeted test commands below passed 52, 192 and 39 tests respectively. After narrowing the start-date change to preserve enumeration, the reference and new regression suites were rerun: 20 passed.

```sh
node --test --test-timeout 300000 tests/unit/we-historical-sourced-dates.test.mjs scripts/lib/we-season-reference.test.mjs scripts/lib/we-historical-dates.test.mjs scripts/lib/show-score-status.test.mjs tests/unit/we-historical-season-completeness.test.mjs
node --test --test-timeout 300000 tests/unit/we-historical-off-west-end-houses.test.mjs tests/unit/review-write-guard.test.mjs tests/unit/we-historical-prior-run-dedup.test.mjs tests/unit/promote-historical-auto.test.mjs scripts/lib/venue-title-dedup-pool.test.mjs scripts/lib/we-historical-pipeline.test.mjs scripts/lib/add-show-action.test.mjs
node --test --test-timeout 300000 scripts/tests/tr-az-parse.test.mjs scripts/tests/we-az-lookups.test.mjs scripts/lib/we-review-led-candidates.test.mjs
```

RULE21 cousin search, before and after the fix:

```sh
grep -rnE --exclude-dir=review-texts --exclude-dir=video-reviews-transcripts 'b\.day \|\| lastDay|year is the number, use last day' src/ scripts/ data/ tests/ .github/
```

It found the Theatricalia and Show Score closing-date branches before the fix and zero matches afterwards. Start-date anchors were reviewed separately and retained to avoid dropping undated productions from enumeration. Source evidence, exact run matching, invalid dates, empty citations, duplicate evidence and unchanged legacy provenance are covered by `tests/unit/we-historical-sourced-dates.test.mjs`.
