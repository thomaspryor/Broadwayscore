# Annual Tony winners (June 16)

Read by the "Tony winners" scheduled task. The task prompt is only "read docs/cloud-routines/annual-tony-winners.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. Notion is retired: the board is Linear (team BRO). Never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors). Then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Open a Linear card for the run: `node scripts/linear-brain.js create "Tony winners update" --self --notes "<what you will do>\n\n## Acceptance criteria\nTony winners are in data/awards.json and the Tony pages show them."`.

Make a worktree before the first edit: `git worktree add -b claude/annual-tony-winners-$(date +%Y) .claude/worktrees/annual-tony-winners origin/main`.

## 1. When this runs

Yearly on June 16. The Tony ceremony is the second Sunday of June; `update-tony-awards.yml` runs daily April to June and picks winners up on its own.

If the source has not published yet, say so on the card, set it Paused with `RECHECK-AFTER:` a week out, and stop. Never guess results.

## 2. Steps

1. Check `data/awards.json` for the current year's Tony winners. If they are there, only verify and close.
2. If not, dispatch `update-tony-awards.yml` through `node scripts/cloud-dispatch.js update-tony-awards.yml --wait` and wait for it.
3. After the ceremony, also append the year to the precursor constants only if the other five ceremonies are still missing (see annual-dd-occ-dl.md and annual-pulitzer-dl-nydccc.md).

## 3. Verify

`node scripts/validate-tony-nominations.js` passes and `npx tsx scripts/audit-award-scores.ts` shows the winners with sensible scores.

## 4. Land

Run `node scripts/lib/land-local-check.js | tail -15` (background, about 20 minutes), then `git push origin HEAD:refs/heads/land/annual-tony-winners-$(date +%Y)` and wait with `node scripts/lib/wait-for-land.js land/annual-tony-winners-$(date +%Y) 58 --prod=30`. Never open a PR and never push main. Data-repo files are changed only through approved-fix plans (see .claude/CLOUD.md "Fixing private data"). `data/awards.json` is built by the enrichment scripts, so never edit it by hand.

## 5. Close

Comment the Outcome on the card (what changed, the verify output) and set it Done with `PR-EVIDENCE: merged deployed checked (<commit url>)`. Final reply: one line, `WORKER RESULT: annual annual-tony-winners <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`.
