# Annual Pulitzer, Drama League and NYDCC precursors (May 8)

Read by the "DL/Pulitzer/NYDCCC precursors" scheduled task. The task prompt is only "read docs/cloud-routines/annual-pulitzer-dl-nydccc.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. The board is Linear (team BRO); never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md. Never write into the private data clones and never hand-edit `data/awards.json` or `data/precursors/*.json`: they are written by the scrapers and `scripts/enrich-awards-with-precursors.js`.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors), then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Set `YEAR=$(date -u +%Y)`. Open a card for this run: `node scripts/linear-brain.js create "Pulitzer, Drama League, NYDCC precursors $YEAR" --self --notes "Annual check, see docs/cloud-routines/annual-pulitzer-dl-nydccc.md\n\n## Acceptance criteria\nPulitzer, Drama League and NYDCC entries for this year are in data/precursors and enrichment passes."`.

## 1. When this runs

Yearly on May 8. Pulitzer Drama is announced mid to late April, Drama League nominees early to mid April (winners mid May), NYDCC winners the first week of May. `update-precursor-awards.yml` runs daily April to May and every Monday.

If the source has not published yet, comment that on the card, pause it with `node scripts/linear-session.js report --issue=<id> --status=paused --summary="not announced yet. RECHECK-AFTER: <date a week out>"`, and stop. Never guess results.

## 2. Steps

1. Check whether the automation already has the Pulitzer, Drama League and NYDCC entries for `$YEAR`: `grep -c '"year": *'$YEAR data/precursors/pulitzer.json data/precursors/drama-league.json data/precursors/nydcc.json` (a count above 0 means it is in; run it per file). Then `git log origin/main --since='30 days ago' --oneline -- data/awards.json data/precursors | head`.
2. If it is in, go to Verify.
3. If not, check the source (https://www.pulitzer.org/prize-winners-by-year/$YEAR, the Drama League Awards and NYDCC Wikipedia pages) to see whether the result is published. Not published: pause as above.
4. Published but missing: run `node scripts/cloud-dispatch.js update-precursor-awards.yml -f ceremony=all --wait --timeout=40` (the workflow scrapes, re-enriches `data/awards.json` and commits to main itself), then `git fetch origin main && git checkout -f -B annual-base origin/main` and repeat step 1.
5. Still missing after the workflow ran: the scraper's parser needs a fix. File a technical card naming the failing page and scraper: `node scripts/linear-brain.js create "<scraper> misses $YEAR entry" --dispatch --notes "<what the page shows, what the scraper returned>\n\n## Acceptance criteria\nVERIFY: grep -c '\"year\": *'$YEAR data/precursors/pulitzer.json"`, then `node scripts/linear-next.js --id BRO-N` and report `DISPATCHED:`. Pause this card behind it.

## 3. Verify

`node scripts/enrich-awards-with-precursors.js --dry-run | tail -15` (writes nothing) shows no errors and the new year's winners matched, then `npx tsx scripts/audit-award-scores.ts | tail -20` shows them with sensible non-zero scores. Unmatched Off-Broadway entries are normal.

## 4. Close

Nothing to land: the workflow already committed the data, and no worktree was made.
Comment the Outcome (what you checked, the output) and set the card Done with `node scripts/linear-brain.js update <id> --state Done --comment "<Outcome + PR-EVIDENCE: merged deployed checked (<commit url>)>\n\nFOLLOW-UPS: none"` (or `FOLLOW-UPS: BRO-123` naming the card you filed for each leftover)`. 
## 5. Reply

One line: `WORKER RESULT: annual annual-pulitzer-dl-nydccc <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`. That file's hand-edit steps are the pre-automation path; the scrapers replaced them.
