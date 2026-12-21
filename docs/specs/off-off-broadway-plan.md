# Plan: listing more Off-Off-Broadway shows (BRO-9209)

Status: revised after a six-reviewer plan review, 2026-12-11. Owner then asked (2026-12-11) for a third option, C below: downtown shows findable in search and the seen / want-to-see search, but kept off browse pages. Awaiting owner yes on C. Nothing is built yet.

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

Option A benchmark follow-up: [BRO-9589 candidate scope and source report](bro-9589-off-off-broadway-scope.md) records the 11 original shows and 18 comment leads, production conflicts, and outstanding validation/addition work. It does not authorize broader intake or claim the shows were added.

## Cost

Steps 1 to 3: a few dollars of page fetching. Step 4: ongoing poster, review and status fetching for each added show; the dry run in step 4 reports the expected monthly figure before anything is switched on.

## Risks and how the plan handles them

- Wrong or thin data: two-source rule, hand check before any automation.
- Clutter: option A first; Off-Off-Broadway shows stay in the Off-Broadway grouping with their label, so browse pages do not change shape.
- A listing page changes format: intake aborts instead of adding or closing shows.
- `data/shows.json` is shared with CI: every data change goes through the normal land process with a fresh pull.

## Option C: search-only shows (owner request, 2026-12-11)

Owner's words: these shows should be "available on the site for people to find if they search", including when adding a show to their seen or want-to-see list, but "we don't want them showing up on the browse pages". Reviewed by an independent panelist (second opinion) the same day; its findings are folded in below.

**The rule.** A show is *search-only* when it carries `listing: "search-only"` on its row in `data/shows.json` AND has fewer than 2 critic reviews (`criticScore?.reviewCount ?? 0`). At 2 reviews it graduates to browse automatically. The field is stamped on the row (by intake, and once by hand for existing labelled shows) instead of being derived from the seat-count label, because seat counts in `venue-info.json` / `venue-rooms.json` get re-researched and a derived rule would move dozens of shows in and out of browse with no change to the show.

**Today's numbers.** 116 shows carry the Off-Off-Broadway label; 47 have fewer than 2 reviews (29 none, 18 one), of which 10 are still running or upcoming and 2 have no image. Those 47 would become search-only.

**Where the flag is computed.** Once, in one helper (`scripts/lib/search-only.js`, `isSearchOnly(show)`), from the same review count the site uses, written into the slim per-show files; every other output reads the stamped result. The second opinion found the site, the search JSON and the app feed each count reviews differently, so computing it three times would disagree.

**Web.**
1. `getAllShows()` stays as is, so show pages and `getShowBySlug` keep working and the pages still pre-render.
2. New `getBrowseShows()` (all shows minus search-only). Every listing getter moves to it: category, status, current, upcoming, homepage, collections, ranks, city hub, topic pages, related-show carousels on normal pages, off-Broadway venue index (`getAllOffBroadwayTheaters`), market stats, partners, biz, season report, critic pages, welcome shows.
3. The prebuilt archive JSONs (`generate-homepage-archive.js`, `generate-market-archive.js`) and the stats / onboarding / gold-list generators apply the same helper. Safe today (they need 5+ reviews) but guarded so a threshold change cannot leak.
4. Guards: a unit test that builds every listing getter and archive from a fixture with one search-only show and asserts it is absent, while `getShowBySlug` returns it; a lint check that flags new `getAllShows()` calls in `src/app` and `src/lib` listing code.

**Search.** `generate-search-shows.js:61` drops closed shows with no score. Add a narrow exemption (`|| searchOnly`) so people can log a show they saw after it closed. Search-only shows are excluded from the Compare picker (no score to compare).

**Show page.** Poster when we have one, the Off-Off-Broadway label, "no critic reviews" once closed. SEO: the existing thin-page rule (`seo-indexability.ts`, `SEO_THIN_NOINDEX`) applies unchanged; thin search-only pages are noindexed like any other thin page.

**App.** Search-only shows stay OUT of `mobile-shows.json`, so older app builds that ignore new fields never show them in browse. They go in a separate small feed, `public/data/search-only-shows.json`, that the app merges into its search and add-to-list screens (an over-the-air app update). Show detail in the app uses the existing per-show files.

**Order.** Option C replaces A/B as the scope choice and makes broad intake (step 4) low-risk, since new shows land search-only. Sequence: build the search-only tier first (1 to 2 sessions, web + app), stamp the 47 existing shows, then steps 1 to 3 add the 12 critic-named shows (most will have 2+ reviews and land on browse), then step 4 intake tags new rows `listing: "search-only"` behind its default-off switch.

**Cost.** The tier itself costs nothing to run. Intake adds poster fetching per new show; its dry run reports the monthly figure first.

## Option D: page-by-page rule with an "Include Off-Off-Broadway" toggle (owner direction, 2026-12-11, supersedes C)

Owner said option C was not specific enough about which pages, and gave the rule: an Off-Off-Broadway (OOB) show with a critic review or an audience score belongs on the Off-Broadway page, behind a clear visible option to include OOB; OOB shows with a critic score show by default. Surface inventory by repo-sweeper, figures from data/shows.json + reviews.json + audience-buzz.json on 2026-12-11.

**Tiers (116 OOB-labelled, non-opera):** 60 with a critic score (3+ reviews, the off-broadway minimum in `min-reviews.js`); 39 with 1-2 reviews or audience grade only; 17 with neither. Only 11 are not closed.

| Surface | Today (file) | After |
|---|---|---|
| Homepage `/` | Broadway + notable Off-Broadway only (`homepage-notability.ts:76`) | No change |
| `/off-broadway` critics view | needs criticScore + 3 reviews (`OffBroadwayPageClient.tsx:367-376`); OOB mixed in with pill; OOB filter only in panel (`filter-ui-config.ts:~164`) | Visible "Include Off-Off-Broadway" toggle above STATUS, URL param, remembered. Off: unchanged. On: adds OOB with >=1 critic review or an audience score, cards show review count / audience grade when no score |
| `/off-broadway` audience view | any audienceCombinedScore | OOB without a critic score moves behind the same toggle |
| Closed archive `off-broadway-archive.json` | closed, 3+ reviews (`generate-market-archive.js:135-141`) | Also emit closed OOB with 1-2 reviews or audience score, flagged, shown only with toggle on |
| `/browse/*` off-broadway pages (`browse-pages.ts`, `getBrowseList` data-core.ts:1478) | include OOB unfiltered | OOB only with a critic score; no toggle |
| `/best-of-2026/off-broadway`, `/collections/*` | score / critic-pick driven | No change |
| `/off-broadway/theater` + venue pages | include OOB venues and shows | No change |
| Header + my-shows search (`generate-search-shows.js:59-62,125-141`) | all enabled-category shows; closed unscored as last-ranked archive tier | No change |
| Show page | closed zero-review says awaiting (`review-expectation.ts`) | "No critic reviews" for closed shows with zero reviews 30+ days after closing |
| iOS app (`generate-mobile-data.js:171-177`) | closed unscored excluded, so app search misses them | Add closed unscored shows to app search data; app Off-Broadway list applies the default rule; toggle in a later app update |
| Rankings, Tony, box office, rush, lotteries, discounts, theater (Broadway) | Broadway only | No change |

**Implementation shape.** One pure helper (e.g. `scripts/lib/off-off-broadway-visibility.js`, `oobListingTier(show) -> 'default' | 'toggle' | 'hidden'`) used by the page client, the archive generator, `getBrowseList` and the app feed, with a unit test requiring the real function (each tier, red/green). Steps 1-3 (12 critic-named shows by hand, unblock reject scripts, social/poller skip for no-review OOB) and optional step 4 intake are unchanged; intake rows land in whichever tier their data puts them.
