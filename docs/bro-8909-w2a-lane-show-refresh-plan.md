# BRO-8909 W2a: publish lane reviews through the show-refresh store (PLAN ONLY, no code)

Status: revised after /plan-review (2026-12-07), awaiting owner decision (CLAUDE.md rule 20, substantial). Nothing here is built.
Hard stop: no lane or deploy code lands after 2027-01-04 (Awake and Sing opens 2027-01-07).

## Why
Press-night reviews reach the site only through a full `vercel-deploy.yml` run: 10.3 to 16.3 min dispatch-to-live (median 13.1)
over 10 real Galileo runs, about 6 min of it the build. W2b (about 60s) and W2c (no early retry expiry) do not reach the card's
under-5-minute target. Serving the new rows from the store is the only lever that can.

## Verified facts (read from code and the live site, 2026-12-07)
- The reader is ON in production: `GET /show/galileo/reviews.json` answers `x-show-refresh-hash: base`; the route sends that
  header only when `showRefreshConfigured()` is true (`src/app/show/[slug]/reviews.json/route.ts:24`). The exact Vercel env
  entry could not be read (the Vercel connector here does not see the project), so this rests on the header.
- The publisher is already writing: run 2026-12-07T21:56Z logged `write outcome=published ... revalidate HTTP 200`.
- Store-served surfaces: `/show/<slug>`, `/show/<slug>/reviews.json`, the OG image (`showSurfacePaths`,
  `src/lib/show-refresh-revalidate.ts:17`) and the homepage list overlay (`getListOverlay`, `src/app/page.tsx:60`, only
  `/` is revalidated). NOT store-served: browse, rankings, other lists, the mobile JSON (build-time:
  `generate-mobile-data.js`, `generate-mobile-show-details.js`), and `/data/shows/<id>.json`.
- Consequence: the iOS app and the browse lists get new reviews only when a build lands. "Live in under 5 min" can honestly
  mean the show page, its reviews.json and the homepage. It cannot mean every surface.

## Premise errors the review found in the first draft (all fixed below)
1. `publish-show-refresh.ts` has no `--show` flag (`parseArgs` throws on unknown args, `:64-92`). Single-show scope is new
   planner work: an id allow-list in `planPublish`, not a CLI wrapper, or a "one show" write could publish other shows'
   changed review lists that the backstop deliberately holds (REVIEW_LIST_CHANGED).
2. The lane's `fetchLiveShow` polls `/data/shows/<id>.json` (`publish.js:274-280`), a static build file. A store write never
   changes it, so reusing that poll would see nothing until the build lands.
3. The CLI exits 0 on `code-mismatch`, `manifest-unusable` and `killed`. A port must read the report outcome, not the exit code.
4. The deploy gate's coverage logic (`evaluateCoverage`, `coverage.js`) can skip a deploy when the store "covers" a data
   change. A lane write must never make the backstop deploy skip; this needs a pinned test before any code.
5. A second verdict flag (`--lane-verdict`) puts two vouching meanings into `rebuildStepAllowed` (`publish-show-refresh.ts:182`).
6. Direct CLI use bypasses `SHOW_REFRESH_PUBLISH_WRITES=off`, `SHOW_REFRESH_PUBLISH_DISABLED` and the `show-refresh-publish`
   concurrency group (those live in the workflow). Only the store kill row is read inside the CLI.
7. The lane workflow has no Supabase credentials (grep of `opening-night-lane-live.yml` found none). Adding a service-role key
   to the press-night workflow widens its blast radius.
8. Takedowns: `publishLaneReviews` also removes rows (`publish.js:167-212`). A removal must be absent from the store too.

## Revised design
Step 0 (no code, by hand, 1 show): dispatch the existing `publish-show-refresh.yml` after a real core-data change on one live
show, then measure time to live for `/show/<slug>`, `reviews.json` and `/`, and confirm browse and the mobile JSON stay stale.
This answers the surface question and the real latency with zero new code. Do it before anything else.

Then, if step 0 holds, build one thin optional lane port (the style of `onVerifiedLive` and `deploy-port.js`, injected exec,
pure decisions in a separate `lane-refresh-plan.js`):
1. Scope: add an id allow-list input to `planPublish`. One verdict concept: the lane vouches through the same function with its
   guard result (lane-guards, copy guard, row floor, lease). `SHOW_REFRESH_SAFE` keeps meaning "the rebuild's staleness guard
   passed" and the lane never sets it (a positive test too: lane verdict true publishes, false downgrades).
2. Run it best-effort IN PARALLEL with the full-deploy dispatch, never ahead of it. Today's path stays exactly as it is, so a
   store failure costs nothing and needs no fail-open branch. Alert on failure.
3. Outcome table, from the report not the exit code: published and verified, code-mismatch, manifest-unusable, killed,
   parity-failed, CAS exhausted, credential or revalidate error. Each maps to alert-only (deploy already running).
4. Verification: a new poller for `/show/<slug>/reviews.json` (header `x-show-refresh-hash` non-`base`, review URLs present) and
   `/`. It stamps a NEW ledger stage `store-live`. `verified-live` keeps meaning "the build shows it" (static JSON) and keeps
   gating the broadcast nudge (`onVerifiedLive`, BRO-8658). Do not repoint it.
5. Concurrency: the lane write joins the `show-refresh-publish` group, honors the repo kill variables, and the lane coalesces
   its deploy dispatches (one per wave, `deploy-port.js` bounds) so CAS retries never fan out into deploy storms.
6. Watchdog: independent of the ledger, if the deploy for the lane's SHA is not READY on prod within 15 min
   (`check-prod-deploy.js`), page and re-dispatch.
7. Takedowns go through the same path; test that a removed review is absent from the slice.
8. Content regression guard: the lane checks its slice hash is the newest, so an older backstop publish cannot silently drop the row.

## Expected outcome
Show page, reviews.json and homepage live about 1 to 2 min after the data push (install plus about 12s of slice work plus
revalidate). Browse, lists and the iOS app stay at the build time (6 to 13 min). The card's target needs redefining to match.

## Staged rollout (all before 2027-01-04)
0. Manual probe (above), by 2026-12-10.
1. Land the secret and any workflow edit first, advisory only (rule 19), by 2026-12-14. Rule 18 review applies.
2. Shadow: the port runs dry-run after each lane publish and logs plan plus parity. By 2026-12-18.
3. Live, best-effort in parallel, `store-live` stamped, deploy path unchanged. By 2026-12-28. A rehearsal against a real live show
   (pointer write reverted after) must pass first. Replays alone do not exercise the store write.
4. Freeze 2027-01-04. Only one real opening may fall in the window, so do not require "2 openings".

## Cheaper alternatives (all considered)
a. Speed up the deploy itself without the store: W2b and W2c are this. Builds stay about 6 min, so the target is not met.
b. Fire the existing publisher (rebuild-fast's path, which has its own staleness verdict and secrets) on lane pushes via
   `workflow_run` or `repository_dispatch`. No new secret in the lane runner; costs a runner spin-up (30 to 60s) per wave.
   This is the recommended starting point: smaller, and it reuses vouching that already exists.
c. The direct lane-side port above. Faster by one runner spin-up, more new code, a new secret.
d. Do nothing more than W2b and W2c. Press-night publish stays 10 to 15 min.

## Risks that remain
- Score disagreement on the show page versus browse for 6 to 13 min after a store write (by design).
- `home.generation` contention on a press night; mitigated by serializing and coalescing, tested with a burst.
- A cancelled cascade deploy can report success while CANCELED (CLAUDE.md §2): the watchdog uses the prod check, not the run.
- After 2027-01-07 the lane goes quiet and the shadow, stage and fail-open code goes stale; delete path is the port and one stage.

## Size
L, 3 to 4 sessions, about 7 files (planner scope, lane port, pure plan module, poller, ledger stage, real-ports wiring,
workflow secret) plus tests. `/plan-tasks` recommended.

## Added from the Codex review (read the code, agrees with the rest)
- Correction: the CLI makes ONE write attempt; a lost CAS returns without replans (`publish-write.js:82`, `publish-show-refresh.ts:403`).
  The 3-replan loop is rebuild-fast's wrapper. A retry on an older data snapshot can win and replace newer entries because the
  planner builds the whole `shows` map from its own snapshot (`publish-plan.js:96,108`). The lane port must re-read data and
  replan after a loss, and the scoped write must not drop other shows' entries.
- A failure after the pointer swap is a partial publish, not a rollback (`publish-write.js:152,173`; revalidate failures do not
  force a nonzero exit, `publish-show-refresh.ts:423,491`). Recovery for an already-visible bad slice must be defined: the kill
  row plus a deploy, since a deploy alone is not an immediate rollback.
- Some cases always wait for the deploy: review-count drops, removals the planner skips, and shows absent from the build
  manifest (first reviews of a brand-new show) (`publish-plan.js:64,96`). The port must detect these and not claim `store-live`.
- Verification must also cover rescored values and corrected fields, not only URL presence (`publish.js:218,244`).
- Dispatch the deploy immediately after the push, independent of the store attempt (as the revised design already does).
- No separate parity mechanism is needed: write mode already forces target parity before upload (`publish-show-refresh.ts:284,392`).
- The lane's own core-data push does not cause a code mismatch (`data/` is excluded from the code compare); but a changed
  publisher is itself in the slice-code closure, so that change must reach production before the lane can use it.
- `base-error` during a store outage serves older build data while lists keep the last good ISR page, so surfaces can disagree.
