---
name: app-pages-plan
description: Decision record and status for bringing website pages into the iOS app (BRO-9116)
---
# Website pages in the iOS app (BRO-9116)

This reconstructs the decision record from the existing plan and BRO-9116 comments. It is not the lost v2 review artifact. The website and the iOS app are separate repositories; shipped status below refers to the card's TestFlight reports, not a new release verification.

## Inventory and budgets

The route families below cover the card's original web-only inventory. Native means an app screen with on-demand data; web view means the existing in-app browser. The targets are **per first-open screen**, not measured results: gzip download in KB, incremental app bundle code in KB, and first content paint in ms on 4G. Native feed targets retain the existing 30 KB gzip and 1 second rules. The 50 KB code target and the web view targets are planning limits, not historical measurements or owner-approved guarantees. Measure transferred compressed bytes including dependencies, incremental compressed app code against the prior build, and cold-cache first content paint on a representative device. Web view bytes include HTML, JS, CSS and images; optimize or revisit the approach if a target fails. Bundled data target is zero. Reused shared code is counted once, not per screen.

| Page family | Website routes / scope | Approach | Download KB gzip | Bundle delta KB | First paint ms | Status / notes |
| --- | --- | --- | ---: | ---: | ---: | --- |
| Critics | `/critics`, `/critics/[slug]`, `/critics/outlets` and outlet detail | native | 30 | 50 | 1000 | Detail previously native; indexes shipped in rounds 1 and 2. |
| Cast and creative | `/cast`, `/cast/[slug]`, `/creative/[slug]`, `/cast-changes`, `/directors`, `/composers`, `/lyricists`, `/playwrights` | native | 30 | 50 | 1000 | Detail previously native; people indexes and cast changes shipped in round 2. |
| Tonys | `/tony-awards` and nominees, winners, people, predictions and press picks; `/olivier-awards`, `/award-score` | native | 30 | 50 | 1000 | Awards hub shipped in round 2. |
| Rankings and comparisons | `/rankings`, `/compare` and show comparison, ranked guides | native | 30 | 50 | 1000 | Existing plan records compare and ranked guides as native. Verify individual ranking routes in app before extending parity. |
| Box office | `/box-office`, `/biz` and business subpages, `/biz-buzz` | native and web view | 30 | 50 | 1000 | Box office and profitability are native; verify individual business subpages, with web fallback for unsupported pages. |
| Guides and methodology | `/guides` and articles, `/methodology`, `/how-broadway-scores-work`, `/about`, `/blog`, `/research`, `/discount-tickets`, `/best-value`, `/season-report` and West End counterparts | web view | 300 | 0 | 3000 | Written guides and informational pages remain web by design. |
| Lists and reviews | `/lists`, `/lists/[listType]/[season]`, `/lists/[listType]/all-time`, `/list/[slug]`, `/browse/[slug]`, `/gold`, `/reviews`, `/reviews/[slug]` | native and web view | 30 | 50 | 1000 | Curated and Gold Lists are native; written reviews stay web. Web review targets: 300 KB, 0 KB, 3000 ms. |
| Theater map | `/broadway-theaters-map`; theater indexes and detail `/theater`, `/off-broadway/theater`, `/west-end/theater` | native and web view | 30 | 50 | 1000 | Map stays web (300 KB, 0 KB, 3000 ms); theater indexes and details shipped natively in round 1. |
| Audience buzz | `/audience-buzz`, `/west-end/audience-buzz` | native | 30 | 50 | 1000 | Existing plan records buzz as native. |
| Beat the Critics | `/beat-the-critics`, `/beat-the-critics/rules` | web view | 300 | 0 | 3000 | Provisional existing-web fallback; app parity and any native game decision need verification. |

Other expressly retained web pages include `/video-critics` and detail, feedback forms and our reviews. Round 1 also covers `/tours/[city]` through native tour cities. Administrative, authentication callback, test and internal studio routes are outside the consumer-page parity inventory; account and sharing flows are existing app functionality and need separate verification, not a claim of parity here. New routes must be inventoried before a future round.

Measured reports in the card: outlets index 12.8 KB gzip; round 1's largest first load 15 KB; round 2's largest first open 23 KB. These do not establish app code delta or first-paint measurements. `scripts/check-mobile-json-budget.js` checks feed sizes; it does not establish the web view, app-code or timing targets.

## Phasing and dependencies

1. The reviewed v2 sequence started with a measured native Box Office screen, then Audience Buzz and Opera. The existing record lists these as already native before December 11.
2. Round 1: outlets index, theaters and tour cities. Web feeds landed before app screens; TestFlight 114 and a passing full Maestro run were reported December 11.
3. Round 2: profitability, awards hub, people and critics indexes, cast changes. The card reports TestFlight 116 and a passing full Maestro run December 12. Profitability shows a summary to everyone and per-show lists only to signed-in users, per the December 11 choice.
4. Future native work needs measured demand (`explore_row_open`), per-screen budget checks and a working web fallback. Web feeds must precede dependent app screens. Universal links and AASA are a final gated step after supported app builds are available, since enabling them earlier can route old builds to missing screens. Preserve web views for the pages designated above. No additional implementation is authorized by this reconstruction.

No native dependencies were planned; screens can ship OTA when compatible with the installed native build. Feed builder unit tests should inject their row builder instead of reading live data.

## Plan review

The December 10 BRO-9116 comment reports a v2 plan review by six reviewers: Codex, Gemini and four Claude panels. It records the universal-link gate and demand gates above. The original scratchpad `app-pages-plan-v2.md` and individual reviewer findings are not in this checkout, so this is the recorded outcome, not a reproduced review or an assertion that this reconstruction was reviewed.

## Owner approval

The December 10 comment reports the owner's overnight instruction to build Step 1 and Phase 1; the December 11 progress comment records the owner's choice of Round 1 followed by Round 2. The 2026-12-15 OWNER-CLEARED comment says the owner chose native screens in rounds on December 10-11, both rounds shipped, and the listed informational pages remain in-app web views. This supersedes the stale December 15 decision request. The available comments do not supply the owner's verbatim approval of every route or these reconstructed numeric targets; do not treat them as approval for additional builds.
