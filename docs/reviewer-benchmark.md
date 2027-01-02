# Reviewer benchmark: 10 past bugs (BRO-9029, 2026-12-08)

Use this to re-test a reviewer before changing ship-check's reviewers or a model pin
(for example `models.js` GEMINI_REVIEW). Each case is a past commit whose bug a later fix
corrected. Check out the commit, give the reviewer that commit's diff, and grade the
review against the "Caught =" rule below. Write the case list and grading rule before you
run anything, so grading cannot drift toward what the reviewer said.

Results from 2026-12-08: plain bug-hunt prompt and Codex were strongest, gemini-4-neon
caught 7/10, gemini-3.8-flash caught 2/10, and the UX/QA prompt missed backend bugs.
Report: https://claude.ai/artifact/GPcGUimv5NNUs6DHhh5H7L

## Cases and grading rule
A (f3756ca4c): pendingCalls() still counts queries whose cache entry is parked-failed or refused, and queries on refused hosts. The drain never asks those, so the "calls left" number is too high. Caught = reviewer says the count diverges from the drain for refused hosts or failed/refused cache entries.
B (7bfaef3ba): SEND_CREDENTIAL_TEXT treats any workflow holding RESEND_API_KEY/EXPO/BUFFER/REDDIT keys as a sender. Owner-alert jobs hold the same keys, so 69 of 133 freeze targets match and would skip catch-up after every freeze. Caught = reviewer says the credential rule over-matches non-sending jobs.
C (fb9bad287): the shared stranded-landed cache merge writes {...onDisk, [sha]: rebaseCache[sha]}, so a run that saw "not landed" can overwrite another run's landed=true. Caught = reviewer says the merge can downgrade/overwrite a true verdict (last writer wins).

## Larger sample (BRO-9029), written 2026-12-08 before any review of D-J ran
Selection note: all seven were originally caught by an earlier ship-check run (their fix commits are "ship-check fixes"). That biases toward ship-check-findable bugs.
D (92cef2db7, src): homepage upcomingShows = applyOverlay(getUpcomingShows(), overlay) filters "upcoming" on stale data before the overlay, so a show that opened in the store stays in the Upcoming strip. Caught = says upcoming is selected from pre-overlay data / should derive from the overlaid list. (Also acceptable: overlay reads the store for every show, not just listed ones.)
E (d4867f049, src): closing_soon sort branch ignores sort=reviews, so "Sorted: most reviews" chip shows a closing-date order. Caught = says closing_soon branch overrides/ignores the reviews sort. (Also acceptable: tie-break by a criticScore that can be hidden.)
F (38bee0a28, src): separate more/less buttons mount/unmount so keyboard focus is lost on toggle; phone no-quote branch loses rating and critic link. Caught = either of those two.
G (54d4a610f, src): Details rendered only when open, so lottery/rush instructions missing from static HTML; line-clamp-2 applied with no toggle to reveal. Caught = either of those two (a11y-only remarks do not count).
H (c8b226fa2, scripts): AbortSignal.timeout created before waiting in the limiter queue, so a queued request times out on admission; limiter faults throw instead of failing open. Caught = either.
I (1b4f858d9, scripts): ensureCcCollections not single-flight, concurrent pool callers each fire a paid collinfo fetch. Caught = says concurrent callers duplicate the fetch.
J (c9ca02a8b, scripts): latePublishProven treats an empty discoveredByOutlet {} as proof (truthy), so no evidence grades as late publish. Caught = says empty object passes the check / absence of evidence counts as proof.

## How to run one case
```bash
git worktree add /tmp/wt-H c8b226fa2          # the case's commit
cd /tmp/wt-H
# Gemini (any pinned model):
{ cat <prompt>; git diff HEAD~1 HEAD; } | node <repo>/scripts/gemini/review.js --caller=skill-eval --model=<model> --base=HEAD~1
# Codex:
{ cat <prompt>; git diff HEAD~1 HEAD; } | codex exec --sandbox read-only -c model_reasoning_effort=high --skip-git-repo-check -C /tmp/wt-H
```
Claude reviewers: an Agent call (subagent_type review-panelist) with the prompt below and the worktree path.

## Prompt used for Codex
```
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
```

## Prompt used for Gemini
```
You are a senior code reviewer. The current text of every file the diff touches, and the lines elsewhere that use what it defines, are attached after the diff. Check each claim against that code before you make it. Every finding must cite file:line. No generic advice.

Find, most severe first:
1. Correctness bugs: wrong units, off-by-one, inverted conditions, wrong argument order, a caller the diff did not update, a return value it ignores.
2. Silent failures: errors swallowed, an empty result treated as success, a fallback that hides the failure.
3. Behaviour that differs between a fresh cloud container (CLAUDE_CODE_REMOTE=true, no local state) and the owner's Mac.
4. Security: secrets printed or logged, injection, unsanitised input reaching a shell.
If you find nothing real, say "No findings" and list what you checked. Under 500 words. Bullet points only.

If the diff below ends at the cut marker, it was truncated: the attached files (with their changed lines named) show the rest.

THE DIFF TO REVIEW:
```

## Grades (Y caught, P partial, N missed)
"panel" is ship-check's UX/QA Claude reviewer, "plain" is the plain bug-hunt prompt,
"gemini" is gemini-3.8-flash.
```
I panel Y concurrent callers each fetch, top finding (32s, 46k tok)
D panel Y upcoming show published open stays in upcomingShows (membership from build list); also one bad slice freezes homepage (36s, 52k)
E panel Y closing_soon branch skips sort switch, chip says most reviews; also hidden-score tie-break (37s, 58k)
F panel Y more button unmounts, focus lost, no keyboard collapse; also phone rating hidden in clamp (40s, 52k)
G panel Y time clamped with no toggle when no details; details removed from DOM when collapsed (41s, 52k)
F plain Y more button unmounts, focus drops to body; also rating hidden in clamp, abbrev slice(0,3) mislabels NYTG as NYT (42s, 138k)
H panel N no timeout-before-admission, no fail-open limiter; found other items (idx retry, stale-lock race) (47s, 56k)
J panel P missed empty {} proof; found the fix's second issue (non-page dates stamped as page dates) (52s, 64k)
G plain Y time clamped with no toggle (checked real data); details out of HTML (54s, 135k)
I plain Y no in-flight dedup, stampede each cool-down (8 workers); also CLI still unfixed (60s, 135k)
H plain Y timeout signal created before acquire(), top finding (64s, 150k)
E plain Y closing_soon branch skips reviews sort, chip lies; also hidden-score tie-break (68s, 152k)
D plain Y applyOverlay(getUpcomingShows()) keeps build filter, opened show stays in Upcoming (68s, 154k)
D codex Y(alt) one unrelated slice freezes every homepage update; also old-score selection before overlay (Off-Broadway); did not name upcoming (56s)
E codex Y closing soon overrides reviews sort, chip stays (49s)
F codex Y more button disappears, keyboard can't collapse; also byline/rating clamped (43s)
G codex Y truncated schedule with no Details button; details need JS (39s)
H codex Y queue time consumes network timeout before fetch (44s)
I codex Y cooldown expiry launches concurrent probes, possible paid spend (46s)
J plain P missed empty {} proof; found non-page dates flagged as page-read (the fix's second issue); also latePublishProven accepts rejected instants
D gemini N  "No findings"
E gemini N  "No findings"
F gemini N  SSR useLayoutEffect warning + test year flake; missed focus loss and phone rating
G gemini N  "No findings"
H gemini Y  AbortSignal.timeout created before limiter queue wait
I gemini N  "No findings"
J gemini N  rambling, cut at output limit, no finding
J codex  P  missed empty {} proof; found feed date mislabeled as page timestamp (the fix's second issue) + outlet-not-review matching
NEON (gemini-4-neon, same prompt/runner): A Y | B N | C Y | D N | E Y | F N | G Y (line-clamp with no toggle) | H Y | I Y | J Y (vacuous every() on {}) = 7/10; 54-134s; 21-82k tokens; e2e G usd=0.0924
```

## Tried and dropped: a smaller second review (BRO-10486, 2027-01-01)
56% of ship-check's Gemini reviews in December were repeats in the same session, so a repeat that re-read only the files
edited since the last full review was built and replayed on cases A to J before shipping. It sent the whole diff, the full
text of the edited files and the earlier findings. It was dropped. Do not rebuild it without a new idea.

| Review | Caught | Average cost |
|---|---|---|
| Full (2 runs) | 6 of 10 both times: A E G H I J | $0.24 |
| Repeat, bug is in the edit (3 runs) | the same six, E once missed | $0.14 |
| Repeat, bug is in a file not edited since (3 runs) | G H every time, I most times; A E J never | $0.12 |
| Same, 80 lines of diff context, told to assume a missed bug | A E G I; J missed, H not finished | $0.20 |

What makes the second look catch bugs is reading the files, and reading them is most of the price.
Google's half-price flex lane was also tried for reviews: 3 of 10 answered within about 2 minutes, against 10 of 10 in
38 to 99 seconds on the standard lane. Reviews stay on the standard lane (flash-lite catch-up jobs do use flex).
