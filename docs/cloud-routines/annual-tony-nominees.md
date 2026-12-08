# Annual Tony nominees (May 6)

Read by the "Tony nominees" scheduled task. The task prompt is only "read docs/cloud-routines/annual-tony-nominees.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. Notion is retired: the board is Linear (team BRO). Never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors). Then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Open a Linear card for the run: `node scripts/linear-brain.js create "Tony nominees update" --self --notes "<what you will do>\n\n## Acceptance criteria\nTony nominees are in data/awards.json and data/tony-nominations.json and the checks pass."`.

Make a worktree before the first edit: `git worktree add -b claude/annual-tony-nominees-$(date +%Y) .claude/worktrees/annual-tony-nominees origin/main`.

## 1. When this runs

Yearly on May 6. Tony nominations are announced late April or early May. `update-tony-awards.yml` runs daily April to June and does most of this automatically.

If the source has not published yet, say so on the card, set it Paused with `RECHECK-AFTER:` a week out, and stop. Never guess results.

## 2. Steps

1. Check `gh api repos/thomaspryor/Broadwayscore/actions/workflows/update-tony-awards.yml/runs?per_page=5` and `data/awards.json` first: if the current year's nominees are already there, only verify and close.
2. If not, dispatch the workflow through `node scripts/cloud-dispatch.js update-tony-awards.yml --wait` and wait for it.
3. Run `node scripts/validate-tony-nominations.js` and read what it flags. IBDB blocks plain fetches, so person-level nominations come from `scripts/scrape-tony-nominees.js` (Playwright); run it with `--year=YYYY` only if the workflow left gaps.

## 3. Verify

`node scripts/validate-tony-nominations.js` passes and every nominated Broadway show of the season has nominations in `data/tony-nominations.json`.

## 4. Land

Run `node scripts/lib/land-local-check.js | tail -15` (background, about 20 minutes), then `git push origin HEAD:refs/heads/land/annual-tony-nominees-$(date +%Y)` and wait with `node scripts/lib/wait-for-land.js land/annual-tony-nominees-$(date +%Y) 58 --prod=30`. Never open a PR and never push main. Data-repo files are changed only through approved-fix plans (see .claude/CLOUD.md "Fixing private data"). `data/awards.json` is built by the enrichment scripts, so never edit it by hand.

## 5. Close

Comment the Outcome on the card (what changed, the verify output) and set it Done with `PR-EVIDENCE: merged deployed checked (<commit url>)`. Final reply: one line, `WORKER RESULT: annual annual-tony-nominees <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`.
