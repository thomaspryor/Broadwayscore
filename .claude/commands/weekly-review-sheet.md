Run the weekly volunteer review sheet (BRO-9222). Used by the Monday scheduled task; owner can run it by hand as `/weekly-review-sheet`.

# Weekly volunteer review sheet (BRO-9222)

A volunteer checks show data from a shared Google Sheet.
Two evergreen tabs on the left (`Casting news`, `Thin listings`), then one tab per run, newest first. Sheet id: `1GGzHoAMALPVOF1bM_SZIf9zq0gOhqFNwaE7jyJ8ay7I`
("Broadway Scorecard: shows to check"). She has edit access. A Monday scheduled task runs this
runbook. The owner reviews and sends the email: the task only drafts it.

## Pieces

- `scripts/lib/weekly-review-sheet.js`: pure diff of two `shows.json` snapshots (tested in
  `scripts/weekly-review-sheet.test.mjs`). Broadway and Off-Broadway only, new shows plus
  cast / creative team / first preview date / opening date / closing date / theater changes on shows that
  are open, in previews, upcoming or announced. Reordering a cast list is not a change.
- `scripts/weekly-review-sheet.js --since=<UTC timestamp> --out=FILE`: reads `data/shows.json` now and
  `shows.json` as of `--since` from the private core-data repo history (needs `GH_TOKEN` or
  `REVIEW_TEXTS_TOKEN`). Stateless, no snapshot file. It refuses an empty or implausibly small baseline.
  Output: `rows` (columns A-H), `counts`, and `currentAsOf` (the `lastUpdated` of the data it read).
  `counts.updatedOverflow` > 0 means updates were capped at 120.
- `scripts/weekly-review-sheet.js --thin-listings --out=FILE`: lists open and previewing Broadway and
  Off-Broadway shows with fewer than 3 cast, no director, or fewer than 3 creative team members, in the same
  A-H row layout (capped at 150, `counts.overflow` says how many were left out). Reads `data/shows.json`
  only, no history fetch.

## Evergreen tabs

- `Thin listings` (columns A-L like a weekly tab, but C is "What looks thin"). Built once from
  `--thin-listings`, not rebuilt weekly: she works through it at her own pace, and a rebuild would wipe her
  answers. To refresh it later, add new shows at the bottom only and never touch rows she has answered.
- `Casting news` (columns: A Show, B Page on the site, C What happened, D Who and which role, E Link to the
  announcement, F Date it takes effect, G Status, H Note from Tom). She adds rows at the bottom with a link.
  Row 2 is a grey example and is ignored (its Status starts with `Example`).
- Both sit at index 0 and 1, so new weekly tabs are inserted at index 2.

## Tab names are the checkpoint

A finished tab is named `Mon D HHMMZ (since Mon D)`, where `Mon D HHMMZ` is the `currentAsOf` time of the
data it was built from (UTC), for example `Dec 11 1954Z (since Nov 24)`. The next run uses exactly that time
as `--since`, so nothing is listed twice and nothing falls in a gap. No de-duplication is needed.
A tab that does not match this pattern (a temporary or half-built one, `Casting news`, `Thin listings`) is
ignored when reading the checkpoint.

## Monday run

1. Core data present and current: `npm run data:check`; if the data is missing or old run
   `bash scripts/setup-local-data.sh --link-only` (or `./scripts/setup-local-data.sh`). Stop and report if
   `data/shows.json` is still missing: never build a sheet from nothing.
2. Sheets connector: list the tabs. Take the newest tab whose name matches the pattern above and build
   `--since` as an ISO UTC timestamp from its first part (pick the year so it is not in the future).
   Read that tab, columns A-L, for step 6.
3. `node scripts/weekly-review-sheet.js --since=<timestamp> --out=<scratchpad>/rows.json`. If it exits
   non-zero, stop and report its message (a refused baseline means the history fetch is wrong, not that
   nothing changed).
4. Zero rows: skip the tab and the email, say so in the report.
5. Build the tab so a failure never leaves a half tab as the checkpoint: `duplicateSheet` the newest
   finished weekly tab to index 2 (after the two evergreen tabs) named `TEMP build`, clear `A2:L1000`, write the rows to `A2:H`, `copyPaste`
   PASTE_FORMAT from row 2 down to the last row, `setDataValidation` BOOLEAN on column H. Only when all of
   that worked, rename it to `<currentAsOf as Mon D HHMMZ> (since <since as Mon D>)`. If any step failed,
   delete `TEMP build` before reporting, so the next run starts again from the same checkpoint.
6. Her answers. Read three places:
   - Every finished weekly tab and `Thin listings`: for every row where "Your correction" (I) is filled
     and "Status" (K) is empty or `Working on it`, check the correction against the source in J and one
     independent source. Verified: make the fix through the normal show-data path (CLAUDE.md section 3, run
     `validate-data.js`), then set K to `Fixed, live on the site` only after the fix is live on the site
     (`node scripts/check-prod-deploy.js HEAD`); until then K = `Working on it`. Not verifiable: K =
     `Working on it` and L asks for a source (re-check these next run when she adds one). Ticked "Looks
     right" with no correction: K = `Looks right, no change`.
   - `Casting news`: every row from row 3 down where E (link) is filled and G (Status) is empty or
     `Working on it`. Open the link and confirm it with one independent source (the show's own site, Playbill
     or the theater). Verified: update the show's cast through the normal path, same live-on-site rule, then
     set G. Not verifiable: G = `Working on it` and H asks for a better source. A row with no link is not
     checked: write in H that it needs one.
   Never copy an unverified claim into show data.
7. Draft, never send, a Gmail message to the volunteer (the non-owner editor in the sheet's sharing list):
   subject `Shows to check: <Mon D>`, the sheet link, how many rows, what got fixed from her last round. If the two evergreen tabs have rows she has not answered or
   new casting-news rows waiting, say so in one line.
   Plain prose, in the owner's voice, signed with the first name only. No em dashes, no "I'd love to",
   "Happy to", "Hope you're doing well", no bold-first bullets, no "not X, but Y" constructions.
   The owner sends it.
8. Report: rows added, `updatedOverflow` if above zero (those updates were not listed; tell the owner so he
   can decide whether to raise the cap for a catch-up pass), corrections fixed, corrections still open,
   the draft link.
