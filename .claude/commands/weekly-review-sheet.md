Run the weekly volunteer review sheet (BRO-9222). Used by the Monday scheduled task; owner can run it by hand as `/weekly-review-sheet`.

# Weekly volunteer review sheet (BRO-9222)

A volunteer checks show data from a shared Google Sheet.
One tab per run, newest first. Sheet id: `1GGzHoAMALPVOF1bM_SZIf9zq0gOhqFNwaE7jyJ8ay7I`
("Broadway Scorecard: shows to check"). She has edit access. A Monday scheduled task runs this
runbook. The owner reviews and sends the email: the task only drafts it.

## Pieces

- `scripts/lib/weekly-review-sheet.js`: pure diff of two `shows.json` snapshots (tested in
  `scripts/weekly-review-sheet.test.mjs`). Broadway and Off-Broadway only, new shows plus
  cast / creative team / opening date / closing date / theater changes on shows that are
  open, in previews, upcoming or announced. Reordering a cast list is not a change.
- `scripts/weekly-review-sheet.js --since=YYYY-MM-DD --out=FILE`: reads `data/shows.json` now and
  `shows.json` as of 00:00 UTC on `--since` from the private core-data repo history
  (needs `GH_TOKEN` or `REVIEW_TEXTS_TOKEN`). Stateless, no snapshot file. Output: `rows`
  (columns A-H of the sheet) and `counts` (`updatedOverflow` > 0 means updates were capped at 80).

## Monday run

1. Core data present: `npm run data:check`, else `./scripts/setup-local-data.sh`.
2. Sheets connector: list the tabs. The newest tab (index 0) is named `Mon D (since Mon D)`.
   The first date in that name is when it was generated: that is `--since` for this run
   (pick the year so the date is not in the future). Read the newest tab, columns A-L.
3. `node scripts/weekly-review-sheet.js --since=<date> --out=<scratchpad>/rows.json`.
4. Drop rows whose page URL and "What changed" pair already appear in the newest tab
   (a run overlaps the previous one by up to a day).
5. Add the tab: `duplicateSheet` the newest tab to index 0 named `<today Mon D> (since <since Mon D>)`,
   clear `A2:L1000`, write the rows to `A2:H`, `copyPaste` PASTE_FORMAT from row 2 down to the last row,
   and `setDataValidation` BOOLEAN on column H. Zero rows: skip the tab and the email, say so in the report.
6. Her answers on earlier tabs: for every row with "Your correction" (I) filled and "Status" (K) empty,
   check the correction against the source in J and one independent source. Verified: make the fix
   through the normal show-data path (CLAUDE.md section 3, run `validate-data.js`), then set K to
   `Fixed, live on the site` once it is live. Not verifiable: K = `Working on it`, L asks for a source.
   Ticked "Looks right" with no correction: K = `Looks right, no change`. Rows she appends at the bottom
   (casting news) are corrections too. Never copy an unverified claim into show data.
7. Draft, never send, a Gmail message to the volunteer (the non-owner editor in the sheet's sharing list): subject `Shows to check: <Mon D>`, the sheet link, how many
   rows, what got fixed from her last round. Read `~/.claude/anti-slop-rules.md` first (no em dashes, plain
   prose, first-name sign-off). The owner sends it.
8. Report: rows added, corrections fixed, corrections still open, draft link.
