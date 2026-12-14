# Annual Tony nominees (May 6)

Read by the "Tony nominees" scheduled task. The task prompt is only "read docs/cloud-routines/annual-tony-nominees.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. The board is Linear (team BRO); never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md. Never write into the private data clones and never hand-edit `data/awards.json` or `data/precursors/*.json`: they are written by the scrapers and `scripts/enrich-awards-with-precursors.js`.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors), then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Set `YEAR=$(date -u +%Y)`. Open a card for this run: `node scripts/linear-brain.js create "Tony nominees $YEAR" --self --notes "Annual check, see docs/cloud-routines/annual-tony-nominees.md\n\n## Acceptance criteria\nThis year Tony nominees are in data/awards.json and node scripts/validate-tony-nominations.js passes."`.

## 1. When this runs

Yearly on May 6. Tony nominations are announced late April or early May.

If the source has not published yet, comment that on the card, pause it with `node scripts/linear-session.js report --issue=<id> --status=paused --summary="not announced yet. RECHECK-AFTER: <date a week out>"`, and stop. Never guess results.

## 2. Steps

1. Check whether the automation already has the data: `git log origin/main --since='30 days ago' --oneline -- data/awards.json data/tony-nominations.json | head`, and read `data/awards.json` for this season's Tony entries. `update-tony-awards.yml` runs daily April to June and commits to main itself.
2. If the nominees are in, go to Verify.
3. If not, check the ceremony state at https://www.tonyawards.com/ (or the Tony Awards page on Wikipedia). Not published: pause as above.
4. Published but missing: `node scripts/cloud-dispatch.js update-tony-awards.yml --wait --timeout=40` (add `-f year=$YEAR` only to limit the scrape), then `git fetch origin main && git checkout -f -B annual-base origin/main` and repeat step 1.
5. Person-level nominations come from IBDB (Cloudflare-protected, Playwright). If `node scripts/validate-tony-nominations.js` flags gaps after the workflow ran, run `node scripts/scrape-tony-nominees.js --year=$((YEAR-1)) --missing`: the scraper matches the START year of the season (the 2027 ceremony is season 2026-27). If it cannot reach IBDB, file a technical card as in the precursor docs and pause behind it.

## 3. Verify

`node scripts/validate-tony-nominations.js | tail -15` passes and every nominated Broadway show of the season has nominations in `data/tony-nominations.json`.

## 4. Close

Nothing to land: the workflow already committed the data, and no worktree was made.
Comment the Outcome (what you checked, the output) and set the card Done with `node scripts/linear-brain.js update <id> --state Done --comment "<Outcome + PR-EVIDENCE: merged deployed checked (<commit url>)>\n\nFOLLOW-UPS: none"` (or `FOLLOW-UPS: BRO-123` naming the card you filed for each leftover)`. 
## 5. Reply

One line: `WORKER RESULT: annual annual-tony-nominees <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`. That file's hand-edit steps are the pre-automation path; the scrapers replaced them.
