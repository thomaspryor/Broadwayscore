# Prompt audit, December 2026 (BRO-9626)

Built-in `/doctor prompt-audit`, run headless (`claude -p "/doctor prompt-audit"`) on Dec 22 2026 in both repos, plus a hand inventory of the never/always rules. The tool reads; it changes nothing.

## Broadwayscore

18 findings with proposed edits (13 high confidence, 5 medium), 4 flags. Applied unless listed below.

- **Six project skills never loaded in cloud.** visual-qa, go-live-now, verify-opening-night, verify-scores, scraper-reference and newsletter-edit were saved as `skill.md`. Claude Code looks for `SKILL.md`; the Mac file system ignores case, Linux does not. Confirmed with a two-skill probe: only the capitalised one was listed.
- **Stale facts:** Next.js 14 / static export (it is 16 with API routes), a 9-point opening-night checklist with 11 checks, `/build-check` and `/execute-plan` (gone), GPT-4o and Gemini 2.5 Pro (replaced), two "required from" dates already past, a five-file scoring list where `scripts/lib/scoring-watchlists.js` is the real one, a hard-coded Mac `cd` that measured the wrong checkout.
- **Conflicts:** `/right-problem` and `/ship-check` told sessions to use private temp files, then used shared ones. `/what-else` kept a P2 backlog that `/wrap-up` bans; `/wrap-up` wins, matching the owner's December rule.
- **Emphasis:** "(MANDATORY)" dropped from 10 CLAUDE.md headings. Kept on worktree scope and email safety. No rule was removed or weakened. CLAUDE.md went from 14,326 to 14,316 bytes with the new facts added, so the token saving is nil; the gain is accuracy.

Not applied: the emphasis edits in `last30days` (third-party; only its broken script lookup and two wrong options were fixed, and an upstream update would undo those); trimming incident history from `.github/workflows/CLAUDE.md` (it explains the rules, and sessions no longer auto-load it, BRO-9352). Five `memory/` notes named in CLAUDE.md exist only on the Mac; CLAUDE.md now says so.

## Tech Scorecard

15 findings, 4 decisions. Five of its commands are synced copies of ours, so the shared fixes reach it with the next sync. Its own leftovers: the "Copied from Broadway Scorecard" note is the only description those commands have, `did-it-work` calls two scoring scripts that repo lacks, and one closing line is spelled two ways.

## Rules and what enforces them

"Prose only" means nothing stops a session that forgets.

| Rule | Enforced by | Status |
|---|---|---|
| §1 worktree before any tracked edit | `.claude/hooks/worktree-enforce.sh` | blocks |
| §1 push every 30 min, commit every 15 | none | prose only |
| §2 deploys go through one workflow; never dispatch by hand | none for the dispatch; `scripts/lib/should-deploy-gate.js` limits the damage | prose only |
| §2 "pushed" is not "deployed" | `scripts/lib/linear-done-gate.js` | blocks closing a card |
| §3 never take metadata from URLs | none | prose only |
| §3 no copyrighted text or PII in the public repo | guards in `.github/workflows/test.yml` | blocks |
| §3 stars are score bands | `scripts/lib/human-score-star-guard.js` | blocks |
| §3 never raw-mean critic scores | `scripts/audit-raw-mean-scores.js` | advisory |
| §4 no zinc/slate, design tokens | `scripts/lint-design-tokens.js` | blocks |
| §4 use shared card components | none | prose only |
| Never the theater masks emoji (owner, Dec 10) | newsletters: `scripts/newsletter/copy-bans.mjs`; app: its own test; site source code: **new rule in `scripts/lint-design-tokens.js`** | blocks in code; text that arrives as data (a quoted review) is not checked |
| §5 owner's yes on visual changes | `.claude/hooks/pre-push-visual-gate.sh` | blocks |
| §6 one Linear card per session | `.claude/hooks/verify-edits.sh` | blocks |
| §8 test 5 before a big dispatch | `.claude/hooks/bulk-dispatch-loop-guard.sh` | advisory |
| §9 aggregators first; §10 re-check files changed by others | none | prose only |
| §12 type check, lint, tests | `.github/workflows/land.yml` | blocks |
| §12 scoring and regex checks | `.claude/hooks/verify-edits.sh` | blocks |
| §13 A/B before rescoring | `scripts/llm-scoring/index.ts` | aborts |
| §15 tests require the real function | none | prose only |
| §17 never send a broadcast directly | `.claude/hooks/block-resend-broadcasts.sh` | blocks |
| §18 review before shared infrastructure | `.claude/hooks/infra-plan-review-gate.sh` | blocks |
| §19 new gates land advisory | `scripts/audit-new-gate-arming.js` | blocks |
| §20 plan review by size | `scripts/lib/planning-tier-hook.js` | blocks |
| §21 root cause and class guard | `scripts/lib/root-cause-stop.mjs` | blocks |
| Instruction files name real files, commands and skills | **new: `scripts/lib/guidance-refs.js`** | blocks (unit test) |
| Cloud: never open a PR or write main | `.claude/hooks/pr-write-guard.sh`, `.claude/hooks/github-main-guard.sh` | blocks |
| Cloud: never cancel another session's land | `.claude/hooks/land-cancel-guard.sh` | blocks |
| Cloud: investor figures stay private | none; they live only in the private repo | prose only |

The rest of the prose-only rows need judgment, so a check would be wrong too often. A deny rule for merging PRs on Broadwayscore is not worth adding: the two hooks above cover it, and a deny rule would also remove the owner's emergency override.
