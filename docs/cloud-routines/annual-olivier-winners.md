# Annual Olivier winners (April 14)

Read by the "Olivier winners" scheduled task. The task prompt is only "read docs/cloud-routines/annual-olivier-winners.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. Notion is retired: the board is Linear (team BRO). Never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors). Then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Open a Linear card for the run: `node scripts/linear-brain.js create "Olivier winners update" --self --notes "<what you will do>\n\n## Acceptance criteria\nOlivier winners are in data/awards.json via enrich-olivier-awards.js and verify output is clean."`.

Make a worktree before the first edit: `git worktree add -b claude/annual-olivier-winners-$(date +%Y) .claude/worktrees/annual-olivier-winners origin/main`.

## 1. When this runs

Yearly on April 14. Olivier winners are announced early to mid April.

If the source has not published yet, say so on the card, set it Paused with `RECHECK-AFTER:` a week out, and stop. Never guess results.

## 2. Steps

1. `node scripts/enrich-olivier-awards.js --dry-run` and read what it would change.
2. If the winners are published, run `node scripts/enrich-olivier-awards.js`.
3. Strict season rule: see `cloud-memory/feedback_uk_ceremonies_strict_season.md`.

## 3. Verify

`node scripts/enrich-olivier-awards.js --dry-run` reports no further changes, then `npx tsx scripts/audit-award-scores.ts` shows the winners with sensible scores.

## 4. Land

Run `node scripts/lib/land-local-check.js | tail -15` (background, about 20 minutes), then `git push origin HEAD:refs/heads/land/annual-olivier-winners-$(date +%Y)` and wait with `node scripts/lib/wait-for-land.js land/annual-olivier-winners-$(date +%Y) 58 --prod=30`. Never open a PR and never push main. Data-repo files are changed only through approved-fix plans (see .claude/CLOUD.md "Fixing private data"). `data/awards.json` is built by the enrichment scripts, so never edit it by hand.

## 5. Close

Comment the Outcome on the card (what changed, the verify output) and set it Done with `PR-EVIDENCE: merged deployed checked (<commit url>)`. Final reply: one line, `WORKER RESULT: annual annual-olivier-winners <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`.
