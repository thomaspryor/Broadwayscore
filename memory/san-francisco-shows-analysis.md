# San Francisco shows a reader had seen were not recognised (BRO-10189)

Investigated 2026-12-29. Written up 2027-01-01 from the card comments, the applied fix plans and the move log. No reader details here.

## Cause, per show

| Show | What the reader saw | Cause |
|---|---|---|
| Harry Potter and the Cursed Child (Curran, 2022) | Diary entry with no page | Entry was correct. The site had no page for that run. |
| Kim's Convenience (A.C.T., 2025) | Matched to the London (Riverside, 2024) production | The San Francisco run was missing from the diary catalogue. |
| Hershey Felder: The Piano and Me | Sat on a diary duplicate although a scored page existed | Venue matching stripped "theatre"/"theater" but not "theaters", so two spellings of 59E59 did not match. |
| Moulin Rouge (SF Orpheum, 2022) | Matched to a Minneapolis entry | Tour stops were not used in matching, although the tour page covered this one. |

Common causes: pages added after a visit was logged never took over the diary entry; entries without a closing date were not ranked down by date; tour stop lists were not used in matching.

## How many others (measured 2026-12-29, 4,124 diary entries, 259 readers)

- 465 diary-only entries (22 readers) opened a page saying the show was outside our coverage.
- 314 of them (19 readers) were titles with a page somewhere.
- About 75 (17 readers) looked like the same production as a scored page (loose venue match, needed a per-row check).
- 40 (11 readers) had a date that did not fit the stored run while a same-title page was running; about 25 of those were plainly the Broadway or London run.
- US regional: 119 entries, 12 readers.
- About 100 US regional runs with 10+ diary ratings had no page.
- Bay Area hub (starts May 2026): 52 opened pages, 10 with 3 or more reviews.

## Options and cost

The card records the cost of the chosen option only. Options A and B are summarised here for the record; no cost estimate for them was written down.

- A. Leave as is. No spend. Entries keep opening the outside-coverage page.
- B. Fix diary links only, including existing entries. Code change, no new pages. Runs with no page stay unmatched.
- C. B plus pages for about 100 popular US runs and the reader's two. About $40 once.

## Recommendation and decision

C: fixing links alone leaves the most-logged US runs with nowhere to go. The owner picked C on 2026-12-29. On 2026-12-30 the owner also approved older US tour pages for 22 more titles.

## What shipped

- 100 US run pages (fix plans `bro-10189-a` to `-e`), including Kim's Convenience and the two Curran runs of Harry Potter.
- Matching: tour stops, date fit and "theaters" (`scripts/lib/diary-page-map.js`), and a nightly move of older entries onto new pages (`scripts/refile-diary-entries.js`, run by `update-mezzanine.yml`). Every move is logged and can be undone.
- Move log on 2027-01-01: 217 entries moved (171 visits, 46 want-to-see), 14 of them under BRO-10230. Includes the Kim's Convenience, Hershey Felder and Moulin Rouge cases.
- Older tours and second companies, including Hamilton 2017 to 2024 and Dear Evan Hansen 2018 to 2023, then hiding wrong finds on those pages (`bro-10189-tours*`, `-weed*`).
- Guard: `scripts/lib/popular-us-coverage-live.test.mjs` fails when a US run with 10+ diary ratings has no page.

## Later report: "Image coming soon" in the iPhone app (2026-12-31 UTC)

Four tour visits (Moulin Rouge 2022, Hamilton 2017 twice, Dear Evan Hansen) showed the placeholder although the web pages had posters. The app took pictures from its own show list, which leaves out tour pages with no scored review. Fixed in the app by BRO-10396 (`lib/entry-show.ts`), published over the air 2026-12-31 11:59 UTC, after the report. Checked 2027-01-01: the app's lookup returns a working poster for all three tour pages. The lookup is by show id, so the visit date does not affect it. An installed app applies an update on its second launch.
