# Annual Olivier nominees (March 8)

Read by the "Olivier nominees" scheduled task. The task prompt is only "read docs/cloud-routines/annual-olivier-nominees.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. The board is Linear (team BRO); never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md. Never write into the private data clones and never hand-edit `data/awards.json` or `data/precursors/*.json`: they are written by the scrapers and `scripts/enrich-awards-with-precursors.js`.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors), then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Set `YEAR=$(date -u +%Y)`. Open a card for this run: `node scripts/linear-brain.js create "Olivier nominees $YEAR" --self --notes "Annual check, see docs/cloud-routines/annual-olivier-nominees.md\n\n## Acceptance criteria\nThis year Olivier nominees are in data/awards.json and verify output is clean."`.

## 1. When this runs

Yearly on March 8. Olivier nominees are announced mid to late February.

If the source has not published yet, comment that on the card, pause it with `node scripts/linear-session.js report --issue=<id> --status=paused --summary="not announced yet. RECHECK-AFTER: <date a week out>"`, and stop. Never guess results.

## 2. Steps

1. `node scripts/enrich-olivier-awards.js --dry-run | tail -40` (it parses the per-category Laurence Olivier Award pages on Wikipedia and writes nothing). Read the strict-season rule first: `cloud-memory/feedback_uk_ceremonies_strict_season.md`.
2. If this year nominees are not in the output, they are not published: pause as above.
3. Make a worktree: `git worktree add -b claude/annual-olivier-$YEAR .claude/worktrees/annual-olivier origin/main && cd .claude/worktrees/annual-olivier && ./scripts/setup-local-data.sh --link-only`. Run `BSC_ALLOW_CLOUD_COPY_WRITE=1 node scripts/enrich-olivier-awards.js`. It writes `data/awards.json` (public, lands normally). It may also add `olivier-winner` tags to `data/shows.json`, a disposable copy in cloud: do not commit it. If the output says tags were added, make a pending-fix plan for them (`.claude/CLOUD.md` "Fixing private data", `node scripts/new-fix-plan.js`) and land that.
4. `git add data/awards.json && git commit -m "data: Olivier nominees $YEAR"`, then `node scripts/lib/land-local-check.js | tail -15` (background, about 20 minutes), `git push origin HEAD:refs/heads/land/annual-olivier-$YEAR`, and `node scripts/lib/wait-for-land.js land/annual-olivier-$YEAR 58 --prod=30`. Never a PR, never push main.

## 3. Verify

After the land, `node scripts/enrich-olivier-awards.js --dry-run | tail -20` shows the same matched counts as the live run, and `npx tsx scripts/audit-award-scores.ts | tail -20` shows the new nominees with sensible scores.

## 4. Close

Remove the worktree once landed: `git worktree remove --force .claude/worktrees/annual-olivier`.
Comment the Outcome (what you checked, the output) and set the card Done with `node scripts/linear-brain.js update <id> --state Done --comment "<Outcome + PR-EVIDENCE: merged deployed checked (<commit url>)>\n\nFOLLOW-UPS: none"` (or `FOLLOW-UPS: BRO-123` naming the card you filed for each leftover)`. 
## 5. Reply

One line: `WORKER RESULT: annual annual-olivier-nominees <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`. That file's hand-edit steps are the pre-automation path; the scrapers replaced them.
