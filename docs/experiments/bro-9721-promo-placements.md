# BRO-9721 promo placement audit

Date: 2026-12-22. Status: implemented locally; UI approval, deployment and live measurement are outstanding.

## Placement and tracking findings

- `phone_strip` is mounted below the header, in normal document flow. It is intentionally phone-only and limited to iPhone browsers without Apple's Safari smart banner. It is not a desktop placement. Dismissal hides it for 30 days.
- `menu_item` is inside the hamburger menu. Its link is visible after opening the menu, not on initial page load.
- The homepage app card already has an App Store badge and desktop QR code. Its companion "See the app" link previously emitted no promo event.
- Show pages had no mid-page app promo. The shared show template now reuses that card after critic reviews and before the lazy below-fold content, outside both hero-layout branches. It includes the current show title, the existing official App Store badge, and the existing desktop QR code. Scores and hero actions are unchanged.
- This is a shared-template placement, not an eight-show allowlist. It covers all rendered show pages, including high-traffic pages, without a guessed or stale ranking. The top-eight ranking still needs a live check.
- Badge taps emit `promo_click` with `placement=show_midpage_badge`, `destination=app_store`, and `show_id`. App-details taps use `show_midpage_link`, `destination=app_page`, and `show_id`. The homepage's companion link now uses `homepage_card_link`. Existing placement names are preserved.
- QR scans open the store outside this browser and are not counted as promo clicks. There is no promo-impression denominator, so pageview-normalized clicks are not a placement click-through rate.

## Baseline and live checks

The card reports `menu_item=4`, `phone_strip=2`, total 6, against 23,100 pageviews and 9,169 users. That is about 0.026% of pageviews. These are supplied historical observations, not independently verified results from this worker.

Each command below was attempted and returned exit 3 with exactly:

```text
UNAVAILABLE: the look-up helper is not running in this run. Report the live step as REMAINING.
```

```sh
node scripts/codex/lookup.js linear issue BRO-9721
node scripts/codex/lookup.js posthog sql "SELECT properties.placement AS placement, properties.variant AS variant, count() AS clicks FROM events WHERE event = 'promo_click' AND timestamp >= '2026-12-14 00:00:00' AND timestamp < '2026-12-21 00:00:00' GROUP BY placement, variant ORDER BY clicks DESC"
node scripts/codex/lookup.js posthog sql "SELECT properties.show_id AS show_id, properties.show_name AS show_name, count() AS clicks FROM events WHERE event = 'ticket_click' AND timestamp >= '2026-12-14 00:00:00' AND timestamp < '2026-12-21 00:00:00' GROUP BY show_id, show_name ORDER BY clicks DESC LIMIT 8"
node scripts/codex/lookup.js posthog sql "SELECT properties.placement AS placement, count() AS clicks FROM events WHERE event = 'promo_click' AND properties.placement IN ('show_midpage_badge', 'show_midpage_link') AND timestamp > now() - interval 7 day GROUP BY placement"
```

The fixed dates probe the previous complete calendar week in UTC. Confirm the original scan's precise rolling interval before expecting an exact 4/2 match. After deployment, run the new-placement query again and the existing weekly placement query. Record the deployment timestamp, observation interval, all placement counts, total clicks, and pageviews weekly for four weeks. The card's goal is at least 230 clicks per week; no local test can establish that outcome.

## Weekly reporting and cost

`getPromoClicks()` in `scripts/lib/posthog-query.js` already queries the last seven days by placement and variant. `posthog-friction-analyzer.js` calls it from `posthog-monday.yml` (Monday 08:00 UTC); `posthog-weekly-insights.js` also calls it when manually dispatched. The query's top-15 cut-off and the friction summary's top-eight cut-off were removed so low-volume placements are included. The placement/variant vocabulary is small, below PostHog's default result limit; this is not a per-show query.

The extracted `summarizePromoClicks()` lives in `scripts/lib/promo-placement-metrics.js` and is imported by the existing friction analyzer. No new job, cron, query, paid fetch, or LLM call was added. Each clicked promo link makes one analytics beacon request; displaying the card makes none. The existing weekly job still makes one promo-count query.

## RULE21 evidence

Reproduction: `node --test scripts/promo-placement-metrics.test.mjs` initially exited 1 with `Could not find 'scripts/promo-placement-metrics.test.mjs'`. HEAD and `origin/main` both pointed to `470841b723c452993a880fa7bfa792d1a3cea0cb`. `git ls-tree origin/main scripts/promo-placement-metrics.test.mjs` returned no entry. The path-scoped history check returned no commits:

```sh
GIT_NO_LAZY_FETCH=1 git log --max-count=5 -S 'promo-placement-metrics' --oneline -- scripts/promo-placement-metrics.test.mjs
```

The class guard executes the real React card, badge click handlers, tracking helper, PostHog query helper, and extracted report formatter. It also checks the route mounting point. It does not import a top-level operational script or copy its logic. Before implementation, all five tests failed; after implementation, all five passed. The command is an offline instrumentation contract check, not a live analytics assertion.

The repository-wide cousin search was:

```sh
grep -rnE '\b(trackPromoClick|AppPromoCard|AppStoreBadge|promo_click|phone_strip|menu_item)\b' src/ scripts/ data/ tests/ .github/
```

It returned 57 matching lines after implementation. It found the homepage's untracked companion link and both reporting cut-offs, fixed here. Other web badge, strip, menu and featured-spot links already call the shared tracker. Email badges are a separate attribution channel. Recursive `grep -r` does not follow the private review-text symlink.

Real-data before/after: the actual card was compiled with esbuild and rendered with React server rendering using `data/shows.json`. Before, the show route had zero app-card slots and the reused card ignored show context. After, the card rendered successfully with show context for all 6,552 catalog records. No private data records were written. The homepage's rendered markup was byte-identical. Three diverse comparisons all changed only the intended card context:

| Show | Case | Before | After |
| --- | --- | --- | --- |
| The Lost Boys (`the-lost-boys-2026`) | Open Broadway | Generic copy | Show title in diary copy |
| Hadestown (`hadestown-west-end-2024`) | Open West End | Generic copy | Show title in diary copy |
| Joe Turner's Come and Gone (`joe-turners-come-and-gone-2026`) | Closed Broadway | Generic copy | Show title in diary copy |

This is a component census over real records, not a claim that all catalog records are enabled public routes. The new slot applies wherever the shared show template renders.

## Verification commands

```sh
node --test scripts/promo-placement-metrics.test.mjs
node --test --test-timeout 300000 scripts/promo-placement-metrics.test.mjs tests/unit/promo-tracking-dedup.test.mjs tests/unit/app-store-promo.test.mjs scripts/lib/posthog-query.retry.test.mjs scripts/lib/posthog-geo-bots.test.mjs scripts/lib/posthog-owner-filter.test.mjs tests/unit/posthog-zero-results-query.test.mjs scripts/tests/posthog-adhoc-query.test.mjs tests/unit/gate-modal-guardrail.test.mjs
node --test --test-timeout 300000 scripts/tests/park-reason-advisory.test.mjs scripts/tests/notion-write-paths-retired.test.mjs scripts/lib/no-import-time-dotenv.test.mjs scripts/lib/alert-funnel-guard.test.mjs tests/unit/missing-show-route.test.mjs tests/unit/ux-card-filing-priority.test.mjs
npx tsc --noEmit
npm run lint
npx eslint src/components/AppPromoCard.tsx src/components/AppStoreBadge.tsx 'src/app/show/[slug]/page.tsx'
GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet
```

Acceptance: 5/5 passed. Related tests: 57/57 passed; additional analyzer-caller tests: 45/45 passed. Lint: zero errors, 52 existing warnings; changed UI files have zero warnings. Reverting the production fix made all five acceptance tests fail again.

The workflow audit completed in 340 seconds. All code audits passed; its only failures were missing `actionlint` and `gitleaks-code-paths scanner-missing`. Both test-path coverage audits passed, and `node scripts/lib/unit-test-collection.js` includes the new acceptance test. Typecheck failed on missing `data/cast-manifest.json` (two imports) and `data/actor-slugs.json` (one import). With all production edits temporarily reverted to unchanged main, the same command produced byte-identical errors; the fix was then restored and the acceptance test passed again. A local Next dev request for `/show/the-lost-boys-2026` returned HTTP 500 for the missing cast manifest, so full-page visual verification needs the runner's generated data. No generated-data stubs were added.

An isolated preview used the real card, the Lost Boys catalog record, the existing Tailwind styles and local app images in Chromium. At 390px and 1440px viewport widths, there was no horizontal overflow; the badge stayed 44px high, and the QR code was hidden on mobile and visible on desktop. Both screenshots were inspected. This does not replace full-route screenshots or owner approval.

Remaining: runner build/review and UI screenshots/owner approval; live confirmation of the historical baseline and top-eight ranking; deployed event delivery; four weeks of placement counts against the 230-click weekly goal. Do not close the card on the offline test alone.
