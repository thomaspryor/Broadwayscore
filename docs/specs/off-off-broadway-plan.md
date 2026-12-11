# Plan: listing more Off-Off-Broadway shows (BRO-9209)

Status: revised after a six-reviewer plan review, 2026-12-11. Awaiting owner decision on scope. Nothing is built yet.

## In one paragraph

The site already has an "Off-Off-Broadway" label: since BRO-9115 (owner decision 2026-12-10) any Off-Broadway show in a theatre with fewer than 100 verified seats carries it, and it has a search filter. What is missing is the shows themselves: our scripts deliberately refuse to add new shows from Off-Off-Broadway listings (BRO-6531), and several review and poster scripts treat Off-Off-Broadway pages as wrong matches. This plan lets those shows in, carefully, under the existing Off-Broadway grouping with the existing label, starting with the 12 shows critics named on their 2026 best-of lists, done by hand first.

## What changed in review

| Change | Why | Source |
|---|---|---|
| Dropped the new "Off-Off-Broadway" category | It contradicts the 2026-12-10 owner decision (two groupings, OOB is a label) and would break the shipped label, which only works on `category: off-broadway` (`scripts/lib/off-off-broadway.js:21`). A new category touches hundreds of files, not 15. | Design, Codex, Structure, Gemini |
| No relabel, no redirects | Shows keep their ids, slugs and category; nothing moves. | Design, Codex, User impact |
| First step is 2 shows by hand | Validates sources, poster and label before any tooling changes. | Structure (ramp), Phase 0 |
| Listed every script that rejects Off-Off-Broadway pages | Unblocking only the BRO-6531 listing script would leave review gathering and posters broken. | Gemini, Structure, Design |
| Hard cap and abort on listing intake, default off | A dry run that only reports a count is not a gate; Show Score's listing includes one-night events. | Pre-mortem, Codex |
| Closed shows with no reviews stop saying "awaiting reviews" | `src/lib/review-expectation.ts` only does this for specials and opera. | Gemini |
| Social auto-posts and paid polling checked for small shows | New Off-Broadway rows would trigger the morning-after social post and opening-night polling. | User impact |
| Cost claim corrected | The Show Score listing reader uses plain `https.get`, not the paid fetcher; review gathering and posters do use paid fetching. | Gemini, Codex |

## The work

**Step 1, by hand (half a session):**
1. Fix The Family Dog's missing dates (`git pull` first, change through a script, land it).
2. Add 2 of the 12 critics-named shows by hand (for example Derangements at Clubbed Thumb and one HERE or La MaMa show) as `category: off-broadway` rows. For each: dates and venue from two sources (Show Score or TDF plus the venue's own page; Playbill usually has no page for these), a poster through the normal poster script, and venue seat count in `data/venue-rooms.json` so the label shows.
3. Check: show page renders with poster and the Off-Off-Broadway label, the critics page row fills in with no score, social auto-post dry run does not post them, and the app feed looks right.

**Step 2, unblock the pipes (1 session):**
1. Remove the hard rejects of `/off-off-broadway-shows/` pages for shows we already track: `scripts/lib/show-score-link.js:17`, `scripts/fetch-aggregator-pages.ts:272`, `scripts/download-aggregator-pages.js:237`, `scripts/gather-reviews.js:1348,1381`. Keep rejecting them for Broadway shows.
2. `src/lib/review-expectation.ts`: a closed show with zero reviews more than 30 days after closing reads "no critic reviews" instead of "awaiting reviews".
3. Social auto-post and opening-night polling: skip shows carrying the Off-Off-Broadway label unless they have reviews (one shared check, using the existing `offOffBroadwayFor` helper).
4. Unit tests that require the real functions, red before and green after.

**Step 3, the other 10 critics-named shows (half a session):**
Same as step 1, using the tooling from step 2. After this the 2026 critics page has posters for every row we can confirm.

**Step 4, ongoing intake, only if the owner chooses option B below (1 to 2 sessions):**
1. Let `scripts/discover-show-score-urls-from-listings.js` add Off-Off-Broadway listings as Off-Broadway rows, behind a switch that defaults off.
2. Admission rules: New York City, a fixed address, dated run of at least 4 performances, confirmed by two sources; no readings, open mics, cabaret sets, classes or recurring nights.
3. Hard cap (abort if more than 25 new shows in one run), and abort if the listing returns far fewer rows than last time (parser broke).
4. Dry run first, a hand check of 20 candidates, then switch on.
5. Downtown venue seat counts added to `data/venue-rooms.json` as new venues appear, so the label stays accurate.

## Choice for the owner: how many shows

- **A. Critics-named shows only (recommended).** Steps 1 to 3, plus a rule that any downtown show named on a critic's list or with 2 or more reviews gets added. Roughly 50 to 100 shows a year, nearly all with posters and some reviews.
- **B. Every Off-Off-Broadway run with fixed dates.** Adds step 4. More complete, likely several hundred shows a year, many with no reviews and some with no poster. More paid fetching for posters and reviews.

## Cost

Steps 1 to 3: a few dollars of page fetching. Step 4: ongoing poster, review and status fetching for each added show; the dry run in step 4 reports the expected monthly figure before anything is switched on.

## Risks and how the plan handles them

- Wrong or thin data: two-source rule, hand check before any automation.
- Clutter: option A first; Off-Off-Broadway shows stay in the Off-Broadway grouping with their label, so browse pages do not change shape.
- A listing page changes format: intake aborts instead of adding or closing shows.
- `data/shows.json` is shared with CI: every data change goes through the normal land process with a fresh pull.
