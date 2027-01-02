---
description: "Use after finishing any code change (site, scripts, workflows, hooks, database or tests), before landing it or telling the owner it is done. Independent reviewers, a data audit and visual checks look for bugs the automated tests miss."
---

The bugs that ship to production are the ones that pass every automated check. Two independent reviewers, a data audit, and visual QA find them.

## When to use

Run `/ship-check` after completing a feature or significant change, before deploying. The workflow is:
1. Idea → `/right-problem` → Plan → `/plan-review` → Implement → **`/ship-check`** → Ship

`/right-problem` catches wrong approaches. `/plan-review` catches bad plans. `/ship-check` catches bugs in finished code.

**MANDATORY for any feature or change that touches src/ files.** Do not skip this. Do not tell yourself "it's a small change." The bugs it catches are exactly the ones that seem too small to review. If you built something and are about to push, run `/ship-check` first.

## Cloud profile (CLAUDE_CODE_REMOTE=true) — BRO-5359, hook-enforced

Sessions kept invoking this skill and then running a reduced version (one cheap reviewer, nothing else), after the code had already landed. There is no reduced ship-check. In a cloud session:

1. **Run it BEFORE `git push … land/<name>`.** A land push of more than 30 gated lines is blocked until this skill's reviewers have run (`pre-push-land-preflight.sh`), and "SAFE TO ARCHIVE" is refused after a ship-check without them (the Stop hook, `verify-edits.sh`). A review of already-landed code can stop nothing.
2. **It applies to every code change**, not only `src/`: `scripts/`, `.github/workflows/`, `.claude/hooks/`, `supabase/`, tests. "Nothing under src/" is not a reason to skip Phase 5.
3. **Phase 5 is required in full.** Both of these must run AFTER you invoke the skill, or the hooks do not count it: (a) a Claude reviewer, an `Agent` call with `subagent_type: "review-panelist"` (some containers lack that type; `general-purpose` is accepted then, but the prompt must be a real review prompt of 200+ characters that says to review/audit the diff); (b) an external adversarial reviewer: a `curl -d` POST to `api.openai.com/v1/chat/completions` (Codex runs in cloud sessions too: `bash scripts/codex/ensure-cli.sh` installs it, BRO-7927; the gpt-5.4-mini fallback is for when that prints MISSING, and the coverage banner must say so), a Gemini `generateContent` call, or `codex exec`, with a real response (the land gate counts these, and also reviewer 4, the `node scripts/gemini/review.js` wrapper, when it printed `GEMINI-REVIEW: ok model=… reads=N` (N ≥ 1) and a review body; run it in the foreground with a long timeout, since a backgrounded run's status line is not in the tool result, and give it its own COVERAGE line) (an `echo`, a `/v1/models` listing, an empty or error reply does not count). The Claude reviewer's prompt must be a real review prompt (200+ characters). The fresh-eyes UX reviewer is required only when the diff touches UI files. (c) the skeptic reviewer (reviewer 5 below, BRO-7839): `node scripts/lib/skeptic-review-stop.mjs --ship-check`. It asks the owner's question ("is this fully tested? what is untested or could still be broken?") over your diff and the commands you actually ran. Required: a missing run blocks the pass.
4. **Phase 2: `land.yml` runs `tsc` and `next lint` strictly on the rebased tree, so you may leave those to it (say so in the report). It does NOT run the build: when the diff touches `src/`, run `npm run build` yourself after invoking this skill, or the land gate blocks the push.** Phase 3 and Phase 4 may be skipped only when the diff has no data or UI effect, and the report must say that. **A diff that touches the fetch / SERP chain (`url-discovery.js`, `scraper.js`, `site-search-discovery.js`, `free-first-fetch.js`, `serp-*.js`, or any call to a paid vendor) always has a data effect: it moves spend. Phase 3 is then NOT skippable; run `node scripts/spend-effect-check.js --since=<ISO time it went live> --hosts=<hosts>` (add `--hosts=serp` for search) after it lands and put the table in the report (or `NO-EFFECT-CHECK: <reason>`). The cloud Stop check refuses `Phase 3: skipped: no data effect` for such a change (BRO-7552).**
5. **Finish with a `COVERAGE:` block**, one line per phase 2 to 5: `ran: <the command or Agent>` or `skipped: <reason>`. A skipped Phase 5 reviewer is a failure, not an option.
6. **Record the verdict with the coverage-checked command**, not a bare `--query=record`: `node scripts/lib/review-coverage.mjs --record`. It refuses to record a pass unless both reviewers ran, and attaches evidence when they did. **Unattended session (routine, board worker, headless): never type a result.** Commit, run `node scripts/gemini/review.js --verdict` in the foreground (it takes no prompt), fix and commit until it prints `REVIEWER-VERDICT: ship`, then record with `node scripts/lib/review-coverage.mjs --record --from-reviewer` (plus any `--answer=`). It writes the pass from the reviewer's own verdict on that exact code (BRO-10270). If it refuses, or auto mode refuses the command, report blocked; do not use `review-gate.mjs --query=record`. Commit first: on a pass it also stamps the `Review-Receipt` trailer on HEAD, which land.yml checks, and adds this session's reviewer spend rows to that commit (BRO-10486).

If a reviewer truly cannot run (no `OPENAI_API_KEY`, API down), do not fall back to a second Claude agent and call it done (that fallback below is for when Codex alone is missing). Say why instead: `# NO-SHIP-CHECK: <reason, 15+ chars>` inside the `git push … land/…` command (that is the only form the land gate reads), and a `NO-SHIP-CHECK: <reason, 10+ chars>` line in your closing message (the Stop hook and verify-edits read that). Both are logged; neither is a silent skip. `/code-review` is not coverage-checked: it has its own procedure.

## Instructions

### Phase 1: Understand what was built

Identify what to review. This is either:
- The text passed as arguments: $ARGUMENTS
- If no arguments, look at the most recent completed work in the conversation

**Gather scope:**
1. Run `git diff main --stat` (or `git diff HEAD~N --stat` if on main) to see all changed files
2. Read the key changed files to understand what was built
3. Identify which pages/routes are affected
4. Note any new data files or schema changes

Write a brief scope summary: what changed, which pages are affected, what data is involved.

When tests or their registration change, check that the worktree contains the intended additions, renames and removals. Run `node scripts/audit-orphan-tests.js` before Phase 2. This read-only check can catch an invalid runner even when a test passes directly. For example, the workflow audit rejects a plain Node `.mjs` unit test that uses `import { f } from './helper.ts'` or `await import('./helper.ts')`. Register such a test once in the sorted `tests/unit-test-manifest-tsx.txt` if it belongs in the blocking TSX batch. Leave live data and end-to-end tests in their own lanes. Compare failures with the unchanged base, fix new ones and retest. Keep the individual test run and every phase below.

**File conflict scan (MANDATORY for new files):** For every NEW file created, check:
- Does a build-time generator already produce this output? (e.g., Next.js `src/app/robots.ts` → `robots.txt`, `src/app/sitemap.ts` → `sitemap.xml`)
- Does another config file override or conflict? (e.g., `vercel.json` headers vs `next.config.js` headers vs middleware)
- Does this duplicate an existing file in a different location or format?
- For new workflows: does an existing workflow with overlapping cron/trigger already cover this?
Search: `grep -rl "FILENAME_STEM" src/ scripts/ .github/ public/` for each new file. Report conflicts as P0 blockers.

### Phase 1.5: Detect project type

```bash
if [ -f "app.json" ] && grep -q "expo" app.json 2>/dev/null; then
  echo "PROJECT_TYPE: expo"
elif [ -f "next.config.js" ] || [ -f "next.config.ts" ] || [ -f "next.config.mjs" ]; then
  echo "PROJECT_TYPE: nextjs"
else
  echo "PROJECT_TYPE: generic"
fi
```

When editing the root `CLAUDE.md`, run `node scripts/lib/check-claude-md-byte-cap.js scripts/lib/claude-md-anchors.json < CLAUDE.md` and verify at most 150 lines with `wc -l < CLAUDE.md` before Phase 2.

### Phase 2: Automated checks (run ALL in parallel)

Run all of these simultaneously via Bash:

**Next.js:**
1. **TypeScript check:** `npx tsc --noEmit 2>&1 | tail -20`
2. **Lint check:** `npm run lint 2>&1 | tail -20`
3. **Data validation:** `node scripts/validate-data.js 2>&1 | tail -30`
4. **Build test (auth-aware):** Build with feature flags enabled (the public Sanity ids are set because cloud containers lack them and `/blog/[slug]` fails without them; the values are the same non-secret ones the workflows hardcode), but only include `userAccounts` if Supabase env vars are present:
   ```bash
   if [ -n "$NEXT_PUBLIC_SUPABASE_URL" ]; then
     NEXT_PUBLIC_SANITY_PROJECT_ID=${NEXT_PUBLIC_SANITY_PROJECT_ID:-fp1ft8k8} NEXT_PUBLIC_SANITY_DATASET=${NEXT_PUBLIC_SANITY_DATASET:-production} NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=6144" NEXT_PUBLIC_FEATURES=userAccounts,criticPages,castPages,westEnd,offBroadway,tonyPeople,tonyPredictions npm run build 2>&1 | tail -30
   else
     echo "Skipping userAccounts flag (no NEXT_PUBLIC_SUPABASE_URL). Building with other flags."
     NEXT_PUBLIC_SANITY_PROJECT_ID=${NEXT_PUBLIC_SANITY_PROJECT_ID:-fp1ft8k8} NEXT_PUBLIC_SANITY_DATASET=${NEXT_PUBLIC_SANITY_DATASET:-production} NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=6144" NEXT_PUBLIC_FEATURES=criticPages,castPages,westEnd,offBroadway,tonyPeople,tonyPredictions npm run build 2>&1 | tail -30
   fi

**Expo:**
1. **TypeScript check:** `npx tsc --noEmit 2>&1 | tail -20`
2. **Lint check:** `npm run lint 2>&1 | tail -20`
3. **Export validation:** `npx expo export --platform ios 2>&1 | tail -30`
4. **E2E tests:** `npm run test:e2e 2>&1 | tail -30` (runs all Maestro suites)
   ```

If any fail, report them immediately — these are P0 blockers. Do NOT continue to visual review until build passes.

### Phase 3: Data audit

This phase checks for data correctness and edge cases. Tailor the queries to what was built.

1. **Start the query engine:** `npm run db:build 2>&1 | tail -5`

2. **Run targeted queries** based on what changed. Examples:
   - New page showing shows: `node scripts/query.js "SELECT id, title, score FROM shows WHERE score IS NULL LIMIT 10"` — check null handling
   - New aggregation: query for min/max/avg values, look for outliers
   - New field: query for null/empty values, check coverage percentage
   - Sorting/ranking: verify the top and bottom items make sense

3. **Edge case sampling** — Query for the hardest cases:
   - Shows with no reviews, no score, no image
   - Shows in previews vs open vs closed
   - Shows with very long or very short titles
   - Historical shows (no score) vs scored shows
   - Any data the new feature depends on — check for nulls, unexpected values

4. **Accuracy spot-check** — Pick 3-5 specific items and verify the displayed data matches the source JSON files. Don't trust aggregated numbers without checking the inputs.

Report findings: what looks correct, what looks suspicious, what's clearly wrong.

### Phase 3.5: Statistical validity audit

This phase catches "technically correct but misleading" data — the kind of issue that's embarrassing when a user screenshots it for Reddit or social media. Numbers can be computed correctly but still mislead if based on insufficient data.

**For every ranking, average, or comparison displayed on affected pages, check:**

1. **Sample size floors**: What is the minimum number of data points that qualifies an entity for a ranking or average? If there is no minimum, flag it. An "average" of 1 data point is not an average — it's that data point. An "Nth highest-rated" ranking that includes single-data-point entries is meaningless.

2. **Population consistency**: When a threshold filters a list (e.g., "3+ shows"), verify it filters on the RIGHT field. Common bug: filtering on total count (e.g., total Broadway credits) but computing averages from a scored subset (e.g., only shows with critic reviews). A performer with 15 total credits but 1 scored show should not pass a "3+ shows" filter for score-based rankings.

3. **Rank denominator check**: For any "Nth best/most/highest" claim, check: what's the total pool being ranked? Is it filtered to a meaningful cohort? Is the threshold applied to scored items, not total items?

4. **SEO/structured data claims**: Check schema.org output (`application/ld+json` scripts) for `ratingCount`, `reviewCount`, `aggregateRating`. These go to Google and must be accurate. `ratingCount` should reflect actual scored items, not total items. Only emit `aggregateRating` when there are enough data points (3+) to be meaningful.

5. **Reddit screenshot test**: Query for the #1 and #2 entries at the top of any ranked list. Are they defensible? Would you post them on Reddit without hedging? If #1 has fewer than 3 data points, the ranking needs a minimum threshold or a sample-size indicator.

**How to run:**
- Read the ranking/sorting code. Find where thresholds are applied and what field they check.
- Write quick queries to find the extreme cases: who's #1? How many data points do they have? Who has the biggest gap between total items and scored items?
- Check if `showCount` vs `scoredShowCount` (or equivalent) is used correctly in filters, rankings, and SEO schemas.
- If the top entries are driven by 1-2 data points, flag it as P0.

Report findings: what thresholds exist, whether they're on the right fields, and any specific misleading entries.

### Phase 4: Visual audit

**Start dev server** (if not already running):
```
PORT=3456 npm run dev > /tmp/dev-server.log 2>&1 &
sleep 5
```

**Determine review scope** — check if this is a new page or a modification to existing pages:
- **New page** (route didn't exist before): Screenshot localhost only. No production comparison needed — there's nothing to compare against.
- **Modified existing page or shared component**: Screenshot BOTH localhost AND production for comparison.

**Screenshot affected pages** on both mobile and desktop viewports. For EACH affected page:

```bash
# Mobile (iPhone-sized)
npx playwright screenshot --browser=chromium --viewport-size=390,844 --full-page http://localhost:3456/PAGE /tmp/review-mobile-PAGE.png

# Desktop
npx playwright screenshot --browser=chromium --viewport-size=1440,900 --full-page http://localhost:3456/PAGE /tmp/review-desktop-PAGE.png
```

**Production comparison** (ONLY for modified existing pages or shared component changes):

```bash
# Production mobile
npx playwright screenshot --browser=chromium --viewport-size=390,844 --full-page https://broadwayscorecard.com/PAGE /tmp/review-prod-mobile-PAGE.png

# Production desktop
npx playwright screenshot --browser=chromium --viewport-size=1440,900 --full-page https://broadwayscorecard.com/PAGE /tmp/review-prod-desktop-PAGE.png
```

**Review all screenshots yourself** (use the Read tool on the PNG files). Check:

**Internal consistency (localhost):**
- Score badges: same size, position, and colors as other pages
- Card layouts: consistent spacing, alignment, no overflow
- Typography: consistent font sizes, weights, line heights
- Responsive: mobile version isn't just a squished desktop — check touch targets, text wrapping
- Empty states: what shows when data is missing? Is it graceful or broken?
- Toggle states: if there's a toggle (Critics/Audience, sort options), check ALL states

**Comparison to production (when applicable):**
- Did any EXISTING elements move, shrink, grow, or disappear?
- Are shared components (nav, footer, score badges, status pills) identical?
- Is the new feature visually consistent with the established design language? Does it bring back anything the owner rejected (`docs/owner-design-decisions.md`)?
- Any regressions on pages that weren't supposed to change?

### Phase 5: Multi-angle review (run reviewers 1 to 4 in parallel, then the skeptic)

Launch reviewers 1 to 4 simultaneously. Save the screenshots to files that can be referenced.

1. **Claude subagent — Codebase review** — Use the Task tool with subagent_type "review-panelist". Pick the prompt by what the diff touches (BRO-9029):

   - **No UI files** (nothing under `src/**/*.{tsx,jsx,css,scss}` or `tailwind.config.*`: scripts, workflows, hooks, `src/lib` logic, tests): use the **plain bug-hunt prompt** below. On a 10-bug replay (BRO-9029) it caught 9½ of 10 against 8 for the UX/QA prompt, which missed a backend timeout bug outright: the UX checklist steers the reviewer away from backend correctness.

     > Review this change for bugs. You have the codebase; read the changed files and whatever they call or are called by. Report only real defects a user or a later run would hit: wrong results, crashes, races, missed cases, guards that do not guard, tests that would pass with the bug present. For each: file:line, the concrete input or sequence that breaks it, and what goes wrong. Skip style. Read `REVIEW.md` at the repo root and follow its "Always check" and "Do not report" rules. Under 500 words, bullet points only.
     >
     > WHAT WAS BUILT: [describe the change and list key files]

   - **UI files touched** (the same UI-file list that makes reviewer 2 required): use the UX/QA prompt below. If the diff also changes non-UI code, run the plain bug-hunt prompt as a second `review-panelist` Agent alongside it, so the backend half keeps the prompt that caught more there.

   > You are a QA engineer reviewing a just-completed feature. You have access to the codebase. Your job is to find bugs, edge cases, and UX issues that the developer missed.
   >
   > **DATA REVIEW:**
   > 1. Read the key source files for this feature. Check: are there any code paths that could produce wrong data? (wrong sort order, missing null checks, off-by-one errors, stale cache)
   > 2. Check edge cases in the actual data files. What's the weirdest/emptiest/most extreme data that this feature will encounter? Will it render correctly?
   >
   > **STATISTICAL VALIDITY:**
   > 3. For every ranking, average, or "Nth best" claim: what is the minimum sample size? Is the threshold checking the right field (e.g., scored items vs total items)? Query for the #1 entry — is it based on sufficient data?
   > 4. Would the top entries on any ranked list survive scrutiny if screenshotted and posted to social media? Check for single-data-point "averages" and misleading comparisons.
   >
   > **UX REVIEW:**
   > 5. Walk through the user journey on mobile. What do they tap? What do they see? What might confuse them?
   > 6. Is there anything that works but looks wrong? (e.g., correct data displayed in a misleading way, sort order that seems arbitrary, truncated text that hides important info)
   > 7. Accessibility: any contrast issues, missing alt text, touch targets too small?
   >
   > **REGRESSION CHECK:**
   > 8. Did any shared component get modified? If so, check 2-3 other pages that use it — did they break?
   > 9. Are there any new TypeScript `any` types, suppressed errors, or TODO comments that indicate shortcuts?
   >
   > **PROJECT RULES (BRO-8686):**
   > 10. Read `REVIEW.md` at the repo root. Check the diff against each "Always check" rule, do not report its "Do not report" items, and rank findings by its "What Important means here".
   >
   > Reference specific files and line numbers. Under 500 words. Bullet points only.
   >
   > WHAT WAS BUILT: [describe the feature and list key files]

2. **gpt-5.4-mini — Fresh-eyes UX review** — Run this curl command via Bash.
   **OpenAI check:** Run `echo ${OPENAI_API_KEY:+SET}` first.
   - If SET: run the curl, then **check the response** — if it's empty or `echo "$RESP" | jq -e '.error'` matches (bad key, quota, blocked host), do NOT swallow it. Print the error and record gpt-5.4-mini as **FAILED** in the coverage banner (Phase 6). A present key that errors is a real problem the user must see, not a silent Claude fallback.
   - If empty: this is a fixable misconfiguration, not a routine fallback. In a cloud session, add `OPENAI_API_KEY` in the environment settings at claude.ai/code (cloud icon → gear → Environment variables), and make sure Network access is **Full** or its Custom allowlist includes `api.openai.com`. Fall back to a Claude agent (subagent_type "review-panelist") with the same system prompt so the review still runs, but record gpt-5.4-mini as **MISSING** in the coverage banner and surface it prominently.
   **gpt-5.4-mini gets a description of the pages + what they should show, but NOT the code. It reviews from a pure user perspective.**
   ```
   curl -s https://api.openai.com/v1/chat/completions \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer $OPENAI_API_KEY" \
     -d "$(jq -n --arg context "$(cat "${UX_CONTEXT_FILE:?set this to the mktemp path}")" '{
       model: "gpt-5.4-mini",
       temperature: 0.3,
       messages: [
         {role: "system", content: "You are a theater fan who just discovered broadwayscorecard.com on your phone. You have never seen the site before. You are NOT a developer — you are a user.\n\nYou will receive a description of pages you are looking at and what they are supposed to show.\n\n**YOUR TASKS:**\n\n1. **First impression:** What stands out? What is confusing? What would you tap first? Is it obvious what this page is for?\n\n2. **Information hierarchy:** Is the most important info the most prominent? Is anything buried that should be front and center? Is anything prominent that does not matter?\n\n3. **Trust signals:** Does this look professional or janky? Would you trust the scores? Is anything inconsistent that would undermine trust (different styles, misaligned elements, weird spacing)?\n\n4. **Missing expectations:** As a theater fan, what do you EXPECT to see that is not here? What question does this page raise but not answer?\n\n5. **The one thing:** If you could change ONE thing to make this page better for you as a user, what would it be?\n\n6. **Would you screenshot this?** If you took a screenshot of the top of any ranked list and posted it to Reddit or Twitter, would anyone reply \"but that is only based on 1 show\" or \"that average is meaningless\"? If any ranking or average looks like it could be challenged for having too little data behind it, flag it.\n\nBe specific and opinionated. Under 500 words. Bullet points only."},
         {role: "user", content: ("Review these pages as a first-time user. What is confusing, missing, or wrong?\n\n" + $context)}
       ]
     }')" | tee >(node scripts/log-llm-call.js --provider=openai --caller=ship-check >/dev/null 2>&1) | jq -r '.choices[0].message.content'
   ```

   **Before running:** Create a private file with `mktemp /tmp/review-ux-context.XXXXXX`, set `UX_CONTEXT_FILE` to its path in the curl's shell, and describe in it:
   - What pages exist and what they show (in plain language, not code)
   - What the user journey is (how do you get to these pages?)
   - What data is displayed and what it means
   - Any design choices that might be surprising

3. **Codex (GPT-5.x with codebase access) — Adversarial design review** — Run via Bash.
   **Codex check:** Run `bash scripts/codex/ensure-cli.sh` (BRO-7927: it installs the pinned Codex CLI when the container has none, restores the owner's stored Codex login in cloud, and installs the repo guards, BRO-4745; idempotent, prints `READY` or `MISSING: <reason>`). Codex runs in cloud sessions too, so a fresh container is no reason to skip it.
   - READY: **Step 1 — run Codex, writing its filtered output to a private per-run temp file** (never a shared fixed path — this machine routinely runs many parallel Claude Code sessions, and a shared `/tmp` path lets one session's stale or in-flight file be read as another session's result):
     ```bash
     set -o pipefail
     # No suffix after the X's — BSD mktemp (macOS) silently ignores a template
     # that doesn't end in X's and returns the literal (non-random) path instead
     # of erroring, which would reintroduce the exact shared-path collision this
     # is meant to avoid. `mktemp /tmp/foo.XXXXXX` is the portable form.
     export CODEX_OUT=$(mktemp /tmp/codex-review-output.XXXXXX)
     # Determine the base ref. Robust against detached HEAD, non-main default branches (dev/trunk), and shallow repos.
     DEFAULT_BRANCH=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@')
     [ -z "$DEFAULT_BRANCH" ] && DEFAULT_BRANCH=main
     CURRENT=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
     if [ "$CURRENT" = "$DEFAULT_BRANCH" ] || [ "$CURRENT" = "HEAD" ]; then
       # On default branch or detached: compare last 5 commits, falling back to root if shallow
       BASE=$(git rev-parse HEAD~5 2>/dev/null) || BASE=$(git rev-list --max-parents=0 HEAD | head -1)
     elif git rev-parse -q --verify "origin/$DEFAULT_BRANCH" >/dev/null; then
       BASE="origin/$DEFAULT_BRANCH"   # a worktree's local main is often stale
     else
       BASE="$DEFAULT_BRANCH"
     fi
     if [ -z "$BASE" ]; then echo "ERROR: could not determine base ref"; exit 1; fi
     # A failed diff (no merge base, shallow clone) or an empty one must stop here: the reviewer would get only the prompt and still answer.
     git diff --quiet "$BASE"...HEAD -- . ; D1=$?; git diff --quiet HEAD -- . ; D2=$?
     if [ "$D1" -gt 1 ]; then echo "ERROR: git diff against $BASE failed (missing merge base or shallow clone? git fetch origin $DEFAULT_BRANCH)"; exit 1; fi
     if [ "$D1" -eq 0 ] && [ "$D2" -eq 0 ]; then echo "ERROR: no changes against $BASE; nothing to review"; exit 1; fi
     {
       cat <<'PROMPT_HEAD'
     You are a senior engineer doing an adversarial pre-ship review. The diff below is about to be deployed. Your job is to find what's brittle, what's premature, and what assumptions are wrong — NOT to validate that it works.

     You have read access to the repository — use Read/Grep on the actual files. Cite specific files and line numbers.

     Do NOT run `npm run data:check`, `npm install`, `setup-local-data.sh`, or any other setup/preflight command — this is a pure read-only review of the diff below, no show/review data is needed, and worktree sessions do not have the full local data clone available. If CLAUDE.md's session-start convention would normally tell you to run a data-check preflight, that convention does not apply here: read the diff and the repository files directly and review them.

     **CHALLENGE THE DESIGN:**
     1. Was this the right approach? Is there a simpler one that was skipped? (config change vs new code, existing helper vs new function, deletion vs addition)
     2. What hidden assumption does this make that future-you will regret? (data shape, API contract, ordering, idempotency)
     3. What edge case does the surrounding code already handle that THIS code does not? Find the analogous pattern that already exists and the way the diff diverges from it.
     4. What's the rollback story? If this ships and breaks production at 2am, what's the path back? Is rollback safe or does it leave half-written state?

     **CHALLENGE THE INTEGRATION:**
     5. Race conditions: are there any concurrent paths (parallel CI, multiple workflows, user actions) that hit the same resource the diff touches? What happens if they collide?
     6. Backwards compatibility: does this break any existing data, route, query, or API consumer? Search for callers/readers/writers of anything the diff changed.
     7. Failure modes: list 3 concrete scenarios where this code does the wrong thing silently. (Not crashes — silent wrongness.) For each, what would the user see?

     **PROJECT RULES (BRO-8686):** read REVIEW.md at the repo root. Check the diff against each "Always check" rule, do not report its "Do not report" items, and rank findings by its "What Important means here".

     Reference specific files (path:line) for every finding. No generic advice. Under 600 words. Bullet points only.

     If the diff below ends at the cut marker, it was truncated: the attached files (with their changed lines named) show the rest.

     THE DIFF TO REVIEW:
     PROMPT_HEAD
       git diff "$BASE"...HEAD -- src/ scripts/ public/ data/ tests/ .github/ .claude/ package.json CLAUDE.md REVIEW.md 2>/dev/null | awk 'NR<=2000; NR==2001{print "=== DIFF CUT AT 2000 LINES ==="}'
       echo
       echo "=== UNCOMMITTED CHANGES ==="
       git diff HEAD -- src/ scripts/ public/ data/ tests/ .github/ .claude/ package.json CLAUDE.md REVIEW.md 2>/dev/null | awk 'NR<=1000; NR==1001{print "=== DIFF CUT AT 1000 LINES ==="}'
     } | ${CLAUDE_CODE_REMOTE:+timeout 1500} codex exec --sandbox read-only -c model_reasoning_effort=high --skip-git-repo-check --color never -C "$PWD" -o "$CODEX_OUT" >/dev/null 2>"$CODEX_OUT.log"
     CODEX_RC=$?
     # A failed exec is never a review, even if it left text behind: empty the file so Step 2 reports CODEX_EMPTY.
     [ "$CODEX_RC" -eq 0 ] || { echo "codex exec exited $CODEX_RC:"; tail -5 "$CODEX_OUT.log"; : > "$CODEX_OUT"; }
     cat "$CODEX_OUT"
     # BRO-7927: -o keeps only Codex's final answer; the old awk filter on its log kept every tool call it made (13k words on a 600-word review).
     # On CODEX_EMPTY, read $CODEX_OUT.log for the cause (auth, quota). Cloud: persist the login in case the exec rotated it.
     bash scripts/codex/ensure-cli.sh --save >/dev/null || echo "WARN: Codex login save failed (scripts/codex/auth-store.js save)"
     ```
     Note: uses your local Codex CLI (counts against ChatGPT Codex quota). For very large diffs, raise the `head -2000` cap.

     **Step 2 — validate the output before trusting it** (task #1081 — `codex exec` has exited 0 with zero bytes of output while `command -v codex` reports READY; exit code and CLI presence do not prove the reviewer said anything. Task #1320 — a well-formed REFUSAL, e.g. "Blocked by required data preflight... I must stop rather than review without data," is long non-empty prose and must not be mistaken for a genuine zero-findings review). Run this immediately after Step 1, in the same shell so `$CODEX_OUT` is still set:
     ```bash
     CODEX_CHECK=$(node -e "
       const { checkReviewOutput } = require('./scripts/lib/review-output-guard.js');
       const fs = require('fs');
       const text = fs.readFileSync(process.env.CODEX_OUT, 'utf-8');
       const { usable, kind, reason } = checkReviewOutput(text);
       console.log(kind);
       console.log(reason);
       process.exit(usable ? 0 : 1);
     ")
     CODEX_STATUS=$?
     CODEX_KIND=$(echo "$CODEX_CHECK" | head -1)
     CODEX_REASON=$(echo "$CODEX_CHECK" | tail -n +2)
     if [ "$CODEX_STATUS" -eq 0 ]; then echo CODEX_USABLE
     elif [ "$CODEX_KIND" = "refused" ]; then echo "CODEX_REFUSED: $CODEX_REASON"
     else echo "CODEX_EMPTY: $CODEX_REASON"; fi
     rm -f "$CODEX_OUT" "$CODEX_OUT.log"
     ```
     If `CODEX_EMPTY` or `CODEX_REFUSED`: this is a coverage FAILURE, not a pass with nothing to say — do NOT report Codex as having run. Fall through to the exact same gpt-5.4-mini fallback used for MISSING below, and record in the coverage banner that Codex was READY but returned unusable output — `CODEX_EMPTY` means the CLI produced no text (task #1081, flaky-empty-output, not a missing CLI); `CODEX_REFUSED` means Codex explicitly declined to review (task #1320, e.g. blocked by a failed data preflight) — print the `$CODEX_REASON` in the banner either way so it's clear WHY coverage degraded.
   - MISSING (NOT expected anywhere, cloud included, since BRO-7927; print `ensure-cli.sh`'s reason in the coverage banner as a degraded-review line, e.g. `Codex: MISSING (<reason>), gpt-5.4-mini ran instead`): do NOT drop to a Claude reviewer, which would leave **zero** non-Claude adversarial review. Instead run this SAME adversarial prompt + diff against **gpt-5.4-mini via `api.openai.com`** — reuse reviewer 2's curl mechanics, including its `log-llm-call.js` tee (write `PROMPT_HEAD` + the diff to a temp file, then append `cat REVIEW.md` to it, because gpt-5.4-mini cannot open repo files (BRO-8686), send it as the `user` message, `model: "gpt-5.4-mini"`, check `jq -e '.error'` and surface any error). This preserves a real GPT-family adversarial reviewer. Only if `OPENAI_API_KEY` is also unavailable, fall back to a Claude agent (subagent_type "review-panelist"). Record which reviewer actually ran (Codex / gpt-5.4-mini / Claude) in the coverage banner.
   **This reviewer challenges the design from a different model family. It reads the diff and the surrounding code, then questions whether the chosen approach is right — not whether it's correct.**

4. **Gemini (with the code attached) — Correctness review (BRO-7987, BRO-8160)** — Run via Bash. A third model family that sees the code: `scripts/gemini/review.js` sends your prompt plus a packed bundle (every changed file's current text with its changed lines named, windows around the changes in a file too big to send whole, and the lines elsewhere that use names the change defines) in one request to models.js GEMINI_REVIEW (gemini-4-neon since BRO-9029: 7 of 10 on the bug replay against 2 for gemini-3.8-flash, and the only reviewer to fully catch the hardest case), and logs the spend. Anything that does not fit its budget is listed to the model as OMITTED, which it must name under NOT CHECKED. It replaced an agentic CLI that browsed the repo with file tools and cost about $190 a day (BRO-8160). Codex challenges the design; this one hunts correctness bugs, so the two overlap little.
   ```bash
   GEMINI_OUT=$(mktemp /tmp/ship-check-gemini.XXXXXX)
   DEFAULT_BRANCH=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@'); [ -z "$DEFAULT_BRANCH" ] && DEFAULT_BRANCH=main
   CURRENT=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
   if [ "$CURRENT" = "$DEFAULT_BRANCH" ] || [ "$CURRENT" = "HEAD" ]; then BASE=$(git rev-parse HEAD~5 2>/dev/null) || BASE=$(git rev-list --max-parents=0 HEAD | head -1); elif git rev-parse -q --verify "origin/$DEFAULT_BRANCH" >/dev/null; then BASE="origin/$DEFAULT_BRANCH"; else BASE="$DEFAULT_BRANCH"; fi
   # A failed diff (no merge base, shallow clone) or an empty one must stop here: the reviewer would get only the prompt and still answer.
   git diff --quiet "$BASE"...HEAD -- . ; D1=$?; git diff --quiet HEAD -- . ; D2=$?
   if [ "$D1" -gt 1 ]; then echo "ERROR: git diff against $BASE failed (missing merge base or shallow clone? git fetch origin $DEFAULT_BRANCH)"; exit 1; fi
   if [ "$D1" -eq 0 ] && [ "$D2" -eq 0 ]; then echo "ERROR: no changes against $BASE; nothing to review"; exit 1; fi
   {
   cat <<'PROMPT_HEAD'
   You are a senior code reviewer. The current text of every file the diff touches, and the lines elsewhere that use what it defines, are attached after the diff. Check each claim against that code before you make it. Every finding must cite file:line. No generic advice.

   Find, most severe first:
   1. Correctness bugs: wrong units, off-by-one, inverted conditions, wrong argument order, a caller the diff did not update, a return value it ignores.
   2. Silent failures: errors swallowed, an empty result treated as success, a fallback that hides the failure.
   3. Behaviour that differs between a fresh cloud container (CLAUDE_CODE_REMOTE=true, no local state) and the owner's Mac.
   4. Security: secrets printed or logged, injection, unsanitised input reaching a shell.
   If you find nothing real, say "No findings" and list what you checked. Under 500 words. Bullet points only.

   If the diff below ends at the cut marker, it was truncated: the attached files (with their changed lines named) show the rest.

   THE DIFF TO REVIEW:
   PROMPT_HEAD
   git diff "$BASE"...HEAD -- src/ scripts/ public/ data/ tests/ .github/ .claude/ package.json CLAUDE.md REVIEW.md 2>/dev/null | awk 'NR<=2000; NR==2001{print "=== DIFF CUT AT 2000 LINES ==="}'
   echo; echo "=== UNCOMMITTED CHANGES ==="
   git diff HEAD -- src/ scripts/ public/ data/ tests/ .github/ .claude/ package.json CLAUDE.md REVIEW.md 2>/dev/null | awk 'NR<=1000; NR==1001{print "=== DIFF CUT AT 1000 LINES ==="}'
   } | node scripts/gemini/review.js --caller=ship-check --base="$BASE" > "$GEMINI_OUT"
   GEMINI_RC=$?
   cat "$GEMINI_OUT"; rm -f "$GEMINI_OUT"; echo "GEMINI_RC=$GEMINI_RC"
   ```
   Its status line (stderr) goes in the coverage banner: `GEMINI_RC=0` with `ok … reads=N partial=P unbundled=U … usd=X` reviewed N attached files (P of them as windows; U left out for size or as secrets, named in its NOT CHECKED list); `partial` (more changed files left out than attached, or the answer cut at the output limit) is printed and used but the land gate does not count it, so Codex must carry the external review; `withheld=K` means K secret-named files' diffs were removed from the request; `no-reads` means no files were attached, so its file:line claims are unverified; `3` `MISSING: <reason>` (no key: print the reason as a degraded-review line); `1` `FAILED:`/`EMPTY:` (a coverage failure, not a pass). Its line numbers come from the attached files; open the file before acting on a finding.

5. **Skeptic: the owner's question (BRO-7839)** — Run via Bash, after your other checks so it sees them:

   ```bash
   node scripts/lib/skeptic-review-stop.mjs --ship-check
   ```

   It reads this session's transcript: the code edits since the last landed push and every command you ran (with pass/fail and an output tail), then asks gpt-5.4-mini "Is this fully tested? What is untested or could still be broken?". It prints `SKEPTIC REVIEW: N material gap(s)`, each with a check to run. Treat every gap as a finding: run its check and fix what it shows, or give a one-line reason it cannot run here (real email, bulk spend, the owner's device). "We will know after the next scheduled run" is not a reason. Then answer every gap on the record command (BRO-7872; it refuses a pass while one is unanswered, and so do the land gate and the Stop check): `node scripts/lib/review-coverage.mjs --record --answer='GAP 1: ran <the command that ran and passed>' --answer='GAP 2: cannot run here: <concrete reason>' --answer='GAP 3: not a gap: <why>'`. Pass the answers there, not only in chat: chat text can be missing from the transcript the gates read. Do not re-run the skeptic to escape a list; that only renumbers it. Owners asked this question at the end of most code sessions; this asks it before landing instead. If the close-time Stop check sees no run of this after your last code edit, it asks the same question then.

### Phase 6: Report

Present findings in a structured report.

**Reviewer coverage (print this FIRST — a degraded review is NOT a passed review):**
State exactly which reviewers ran and on which model: (1) Claude codebase review, (2) fresh-eyes UX — gpt-5.4-mini or Claude fallback, (3) adversarial design — Codex / gpt-5.4-mini / Claude fallback, (4) Gemini correctness review: its `GEMINI-REVIEW:` status line with the attached-file count and cost, or its MISSING/FAILED/EMPTY reason. If any external-model reviewer did not run on its intended model, print a `⚠️` line naming what's missing and the one-line fix (usually: set the key, or set Network to Full). If reviewer 3 hit `CODEX_EMPTY` (Codex CLI present, exited 0, but produced no usable text — task #1081) or `CODEX_REFUSED` (Codex explicitly declined to review, e.g. a failed data preflight — task #1320), the `⚠️` line must say so explicitly, e.g. `⚠️ Codex ran but returned empty output (CLI flake, not missing) — fell back to gpt-5.4-mini` or `⚠️ Codex refused to review (blocked by data preflight) — fell back to gpt-5.4-mini`; do not fold either into a bare "reviewed, no findings" line, since an empty/refused-but-"passing" Codex run and a real zero-findings Codex run must never look identical. Do NOT print "Ready to ship" with full confidence when fewer than the intended external models ran — instead write e.g. "Ready to ship (reviewed with 2/3 model perspectives — GPT-family missing, see ⚠️)".

**P0 — Blockers** (must fix before shipping):
- Build/lint/type errors
- Wrong data displayed
- Broken pages or crashes
- Regressions on existing pages
- Rankings/averages based on 1-2 data points with no minimum threshold (embarrassing if screenshotted)
- SEO structured data with incorrect counts (ratingCount, reviewCount)

**P1 — Should fix** (fix now, low effort):
- Visual inconsistencies with rest of site
- Missing null/empty state handling
- Confusing UX that both reviewers flagged
- Accessibility issues
- Thresholds filtering on wrong field (total items vs scored items)

**P2 — Nice to have** (note for follow-up):
- Polish suggestions
- UX improvements only one reviewer flagged
- Edge cases that affect <1% of users

**Summary line:** "Ready to ship" / "Fix N P0 issues first" / "Fix N P0 + recommend fixing N P1 issues"

### Phase 7: Clean up

Kill the dev server if you started one: `fuser -k 3456/tcp 2>/dev/null; kill $(lsof -ti:3456) 2>/dev/null`, then confirm with `ps -eo pid,args | grep -E 'next (dev|-server)' | grep -v grep` (empty). In cloud containers `lsof -ti` can print nothing for a live server, and a dev server left running corrupts the next `npm run build` ("Cannot find module for page: /_document").

### Phase 8: Fix every P0 and P1

**Fix all P0 and P1 issues now, in this session.** Don't report and stop. Don't ask the user which to do first. Don't offer to "hand off to a new session" — handoff offers are banned, they're how sessions die mid-task.

The only valid reasons to defer:
- Needs a user decision between real alternatives (not just permission to proceed)
- Missing credentials or access you can't obtain
- Different repo
- Would push the session past ~2 hours

"Would take 30 minutes" is not a blocker. "Is non-trivial" is not a blocker. Just do the work.

For anything genuinely blocked: file it as a Linear issue (`node scripts/linear-brain.js create ... --notes "..."`, context rules per `feedback_notion_card_context.md`), and if it's technical + self-contained, DISPATCH it yourself (`node scripts/linear-next.js --id BRO-N` in Broadwayscore, ending with a `DISPATCHED:` line) rather than leaving it as a paste-prompt. KEEP WORKING on the rest. Never leave a found issue in limbo, and never end the loop with a question when there is more work you can do.

**After all issues are resolved — record the verdict (BWSC repo, MANDATORY):**

```bash
node scripts/lib/review-gate.mjs --query=record --reviewer=ship-check --result=pass   # Mac / local only, with a person in the session
# UNATTENDED (routine, board worker, headless): node scripts/gemini/review.js --verdict, then
#   node scripts/lib/review-coverage.mjs --record --from-reviewer   (step 6 above, BRO-10270)
# CLOUD SESSIONS: do NOT use the line above (it records a pass with no proof, 'without skill evidence').
# Use the coverage-checked form, which refuses unless both reviewers ran and attaches evidence:
node scripts/lib/review-coverage.mjs --record
```

(`--result=fail` if P0/P1s remain unfixed.) This writes the push-boundary breadcrumb (`.claude/review-verdicts.jsonl`) that `pre-push-review-gate.sh` checks on every `git push` touching >30 lines of src/scripts/workflow code. Without it the push is BLOCKED even though ship-check ran — the gate is prose-independent and only trusts the ledger. Run it from the worktree you reviewed in (the ledger lands at the canonical root automatically); if you fix findings after recording, re-run it so the verdict covers the fixed code.

**Then:** proceed to `/what-else` and then `/wrap-up` without waiting for the user to ask. The flow is: ship-check → record verdict → what-else → wrap-up. Keep going.

### Phase 9: Linear checkpoint (BWSC projects only)

Before proceeding to /what-else, verify the session's Linear issue exists and is current:
1. Use the `BRO-N` from this session's `linear-brain.js create` / `linear-session.js claim` output.
2. If found: `node scripts/linear-brain.js update BRO-N --comment "ship-check: <pass/fail>, P0/P1 counts"`.
3. If NOT found: **stop and file it now** (`linear-brain.js create ... --self`) — this was a process failure (startup hook rule #1). Flag it to the user.

**⚠️ This is a mid-session checkpoint only.** The issue stays "In Progress". The close-out (Done, or Backlog when paused) happens in `/wrap-up`, which MUST run before the session ends. Do not skip wrap-up — orphaned "In Progress" issues are a recurring problem, and the Stop hook blocks SAFE TO ARCHIVE without it. Notion is retired: a Notion update does not count.
