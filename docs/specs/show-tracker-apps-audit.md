# Show-tracker apps audit (BRO-9643)

Audited 2026-12-19 from public App Store listings and BroadwayWorld's public announcements only. No sign-ups, no logins, no scraping, no bot-block workarounds. Compared against our web My Shows (`src/app/my-shows`, `src/lib/stats`) and the iOS app (`memory/feature-parity.md` at commit 88f1823, read-only).

## Apps found

| App | What it does | Show data | Critic reviews/scores | Uses our site? | Readers value (public reviews) |
|---|---|---|---|---|---|
| BroadwayWorld My Shows (iOS, Android, web; rebuilt Apr 2026, Android Oct 2026) | Log shows (Broadway, Off-B'way, tours, West End, regional), rate, review, wishlist, friends, points and badges, venue map, Top 4 profile, "For You" feed, Tonys and Broadway-season challenges, cast seen by role with understudies | Not stated; ties to BroadwayWorld's own catalog | None named; member ratings only | No sign of it | Not measurable (announcements only, no store reviews read) |
| Mezzanine Theater Diary (iOS) | Diary with rating, review, photos, seat, tags; stats, map, lists, friends, countdown widget, ticket purchase; $14.99 "Patron" tier | "40 years of Broadway and West End", user-added shows | None | No sign of it | 4.9 from about 1.2K ratings. Praise: stats, map, clean UI. Asks: sorting beyond date, average ratings, cast info, wishlist for obscure shows |
| Theatregoer (iOS, free) | Ticket-centered log: seats, price and fees, spend stats, wishlist, iCloud sync, CSV import, "On This Day" and upcoming widgets | User-entered, web lookup | None | No sign of it | 4.7 from 6 ratings (too few to rank). Asks: share lists, import wishlist, regional category, currency fix |
| Curtain Call: Moments (iOS, free) | Private on-device log, playbill photos, stats (most-seen show, theatre, performer) | User-entered | None | No | 1 rating, no text |
| Theatreview (iOS) | Rate and review, custom lists incl. wishlist, reads cast from a playbill photo | Not stated | None | No sign | Only 3 ratings. Seen via search snippet; the store page fetch was refused (403) and not retried |
| CritiCal (iOS) | Critics' workflow tool (review status, invoicing, subscription) | n/a | n/a | n/a | Out of scope: aimed at industry people |

Gaps: Aklaim returned no listing in search. Play Store listings and public store review text beyond Mezzanine were thin. None of the apps carries critic scores, which is the one thing we have that they lack.

## What we already have (do not propose)

Web and iOS both ship: ratings and diary with date, seat and photos; To See list with planned dates; custom lists; import (Mezzanine/Show Score); calendar; local "rate it" reminder 20 minutes after curtain; Stats tab (hero tiles, shows per year, rating histogram, theatre completion ring, Best Musical/Play checklists with "saw it before it won", you-vs-critics alignment); Feed tab with photos. Web has diary and plans share links. iOS has no home-screen widget and no diary share (by design).

## Top five ideas (ranked)

1. **This season's openings checklist.** Same card style as the Tony winners checklist: every show that opened this season, seen ones filled in, the rest tappable. BroadwayWorld's Season Challenge is one of its headline features. Looks like: one more section on the Stats tab, no new screen. Data we have: `openingDate` in shows.json and `season-windows.ts`. Builds on `canon-progress.ts` (exists). Web and iOS (iOS already has CanonChecklists).
2. **"A year ago today" line on the Diary.** One quiet line at the top: "A year ago you saw Hadestown (4 stars)". Theatregoer's "On This Day" is a widget highlight. Data: `date_seen`, rating (exist). New: one small component, shown only when there is a match, otherwise nothing. Web and iOS.
3. **Next-show countdown widget (iOS).** Home-screen widget with the next planned show's poster and days to go. Mezzanine and Theatregoer both ship one. Data: planned dates and curtain times on To See (exist, already drive reminders). New: native widget work in the Expo app, the largest item here.
4. **Optional "what I paid" field.** Private number on a diary entry, with a yearly total in Stats. Spend tracking is Theatregoer's signature feature. Data: not stored today (seat is). New: one nullable column and one stats tile. Stays private, never shown on diary share links.
5. **Principal cast I saw (optional, single line).** Mezzanine reviewers ask for cast on entries; BroadwayWorld has a full cast-by-role picker. Smallest version: tick which principal cast you saw, from the cast list we already hold, no understudy tracking, no links to people pages. Data: show cast (exists); per-performance cast (does not exist). Fan-memory feature only, nothing aimed at creatives, but it puts names on entries, so drop it if the owner reads it as heading that way.

## Left out on purpose

Points and badges, friends and follow, Top 4 profile (social clutter, and the owner declined follow links); share buttons (declined); venue map (our theatre tracker covers it); ticket purchasing; any critic-facing tooling.

## Sources

- BroadwayWorld, My Shows relaunch: https://www.broadwayworld.com/article/BroadwayWorld-My-Shows-Announces-New-App-Experience-20260825
- BroadwayWorld, Android, challenges, cast tracking: https://www.broadwayworld.com/article/BroadwayWorlds-My-Shows-Adds-Android-New-Challenges-Cast-Tracking-More-20261013
- BroadwayWorld, rebuilt app: https://broadwayworld.com/article/BroadwayWorld-My-Shows-is-Now-Part-of-the-New-Improved-App-20260413
- Mezzanine Theater Diary, App Store: https://apps.apple.com/us/app/id1441959317
- Theatregoer, App Store: https://apps.apple.com/us/app/id1540656306
- Curtain Call: Moments, App Store: https://apps.apple.com/us/app/id6758278942
- CritiCal, App Store: https://apps.apple.com/app/apple-store/id6758889742
- Theatreview (search snippet of its App Store listing only): https://chrome-stats.com/d/id6785353855
- Our own code: `src/lib/stats/*`, `src/app/my-shows/*`, iOS `memory/feature-parity.md`
