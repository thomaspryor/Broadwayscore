---
name: app-pages-plan
description: Plan and status for bringing website pages into the iOS app as native screens (BRO-9116)
---
# Website pages in the iOS app (BRO-9116)

Order chosen by the owner on 2026-12-11, from PostHog web views (last 60 days).
One TestFlight build per finished round.

## Already native before Dec 11
Box office, buzz, opera, lottery/rush, curated lists incl. ranked guides, Gold Lists,
critic/outlet/compare/cast/creative pages, Explore on Home.

## Round 1 (done Dec 11)
- Outlets index: `public/data/outlets/index.json` (scripts/generate-critics-mobile.js), app `/outlets`.
- Theaters index + theater screen: `public/data/theaters/` (scripts/generate-mobile-collections.js,
  src/lib/mobile-places.ts), app `/theaters`, `/off-broadway-theaters`, theater opens in `/collection/[slug]?src=theaters`.
- U.S. tours by city: `public/data/tours/`, app `/tour-cities`, city opens `/collection/[slug]?src=tours`.

## Round 2 (next)
Profitability (biz), awards hub (Tony nominees/winners/press picks/predictions, Olivier, award score),
people indexes (actors, directors, composers, lyricists, playwrights), critics index, cast changes.

## Stays web (in-app browser)
Methodology, about, blog, research, our reviews, discount tickets, best value, season report,
video critics, theater map, feedback forms, written guides (articles).

## Rules
- Feed per screen <= 30 KB gzip on first open (scripts/check-mobile-json-budget.js), content <= 1s on 4G.
- No native deps, so screens ship OTA. A row in the app's lib/home-guides.ts with `route` is native; drop `route` to fall back to web.
- Blocking unit tests for feed builders must not read live data: inject rowOf (live-data-lane check).
