# Annual Pulitzer, Drama League and NYDCC precursors (May 8)

Read by the "DL/Pulitzer/NYDCCC precursors" scheduled task. The task prompt is only "read docs/cloud-routines/annual-pulitzer-dl-nydccc.md on origin/main (git fetch first) and follow it exactly". Change the steps here, not in the task prompt (BRO-7151).

No human is watching. Do not ask questions. Notion is retired: the board is Linear (team BRO). Never use Notion, EnterWorktree or any Mac path. Follow CLAUDE.md and .claude/CLOUD.md.

## 0. Setup

In /home/user/Broadwayscore: `git fetch origin main && git checkout -f -B annual-base origin/main` (retry the fetch with backoff on network errors). Then `bash scripts/cloud-bootstrap-data.sh | tail -4`. Open a Linear card for the run: `node scripts/linear-brain.js create "Pulitzer, Drama League, NYDCC precursors update" --self --notes "<what you will do>\n\n## Acceptance criteria\nPulitzer, Drama League and NYDCC entries for the year are appended and enrichment passes."`.

Make a worktree before the first edit: `git worktree add -b claude/annual-pulitzer-dl-nydccc-$(date +%Y) .claude/worktrees/annual-pulitzer-dl-nydccc origin/main`.

## 1. When this runs

Yearly on May 8. Pulitzer Drama is announced mid to late April, Drama League early to mid April (winners mid May), NYDCC winners the first week of May.

If the source has not published yet, say so on the card, set it Paused with `RECHECK-AFTER:` a week out, and stop. Never guess results.

## 2. Steps

1. Open `scripts/enrich-awards-with-precursors.js` and find the latest entry of each constant named below.
2. Get the results from Wikipedia (N-th Drama League Awards, YYYY-YY New York Drama Critics' Circle Awards; Pulitzer official: https://www.pulitzer.org/prize-winners-by-year/YYYY) and cross-check the official source where one exists.
3. Append the new year in the same shape as the existing entries. `nominees` includes the winner; Pulitzer `finalists` excludes the winner; a year not awarded gets a `// YYYY not awarded` comment and no entry. Use the exact Wikipedia title.
4. Constants to touch: `PULITZER` (`{ year, winner, finalists }`), `DRAMA_LEAGUE` (3 categories, `{ year, winner, nominees }`), `NYDCCC` (3 categories, winners only).

## 3. Verify

```bash
[ -f data/shows.json ] || echo "[]" > data/shows.json
node scripts/enrich-awards-with-precursors.js
npx tsx scripts/sanity-check-awards-scoring.ts
npx tsx scripts/audit-award-scores.ts
```

Confirm: `Idempotency assertion passed`, `Pulitzer (historic): 38 matched, 0 missing showIds`, and the new winners show sensible, non-zero scores in `audit-award-scores.ts`. Unmatched Off-Broadway entries are normal.

## 4. Land

Run `node scripts/lib/land-local-check.js | tail -15` (background, about 20 minutes), then `git push origin HEAD:refs/heads/land/annual-pulitzer-dl-nydccc-$(date +%Y)` and wait with `node scripts/lib/wait-for-land.js land/annual-pulitzer-dl-nydccc-$(date +%Y) 58 --prod=30`. Never open a PR and never push main. Data-repo files are changed only through approved-fix plans (see .claude/CLOUD.md "Fixing private data"). `data/awards.json` is built by the enrichment scripts, so never edit it by hand.

## 5. Close

Comment the Outcome on the card (what changed, the verify output) and set it Done with `PR-EVIDENCE: merged deployed checked (<commit url>)`. Final reply: one line, `WORKER RESULT: annual annual-pulitzer-dl-nydccc <done|paused|failed: reason>`.

Background and edge cases (ties, no-award years, off-Broadway winners): `memory/awards-annual-update.md`.
