# Broadway Fantasy League January 2027 readiness

Audit as of 2026-12-18: **not ready to launch**. The December 15 thread moves the proposed draft from the week of January 12 to January 15 through February 14. The owner must give the go the preceding week; do not contact players or change the live game before launch.

## Built and verified previously

The repo contains the draft, guide, leaderboard, leagues, share image, scoring and daily fantasy pipeline. `src/config/fantasy-season.json` supplies the dates to the app and generator; `data/fantasy-league.json` is generated. The feature flag is hard-coded off. The December 14 and 15 thread reports 186 passing fantasy tests, an 18/18 local API test and a manual comparison of six teams' 43 picks. Those are historical reports, not fresh live verification. The thread says the six October teams should retire and their players redraft; no contact before launch.

## Blockers and mitigation

1. Main still has the October draft dates and frozen October prices. On launch morning, after the owner's go, apply the staged January config and regenerate prices; verify the generated metadata, eligibility and $100 budget before opening. The referenced staging commits 20796c9ca, 3f541dae4 and 37e8f8faf are not present in this checkout: recover and review that branch, or rebuild its changes, before launch. Do not assume they landed.
2. The roster privacy SQL hard-codes the old deadline in both public functions. Deploy and verify a new migration matching the January deadline before opening the draft, including picks, cost and price snapshots. The existing privacy test joins all historical migrations, so it must be updated to check the latest effective migration. The reported January migration also retires the six October entries to a separate season; verify uniqueness and row counts, back up and rehearse rollback before applying it. No live database changes are authorized here.
3. The existing season and privacy tests contain October-specific fixtures and a calendar-year assumption. Update them for January and run the full fantasy suite and local API integration test before release. The existing closed-draft page still offers a draft CTA; fix it or verify the staging branch fixes it before exposing the game. Check the reported missing Spring Awakening thumbnail and Dolly warning during the dry run.
4. The feature is deliberately hidden and noindex. After the owner gives the go and the migration and checks succeed, enable it on launch day and verify listing, indexing policy and live behavior. If any privacy, scoring, migration or draft test fails, leave it hidden and postpone launch. Do not send player email until separately authorized.

## Dated test plan (America/New_York)

| Date | Scenarios and gate |
| --- | --- |
| Dec 21-23 | Recover the staged branch; compare with main and rehearse dates, migration, retiring six teams and rollback on a disposable database. Run fantasy unit tests and local API test; check draft closed/open boundaries, valid and invalid budgets and picks, private rosters and leaderboard scoring. Check desktop and phone, guide images and email drafts without sending. |
| Dec 28-Jan 3 | Owner phone test: navigate guide, draft eight shows, budget errors, save and revisit, league creation/joining, leaderboard, accessibility and sharing. Record and fix failures; no real player contact. |
| Jan 5-8 | Obtain owner launch decision; independently review changes, verify current prices and eligibility, rehearse database migration and restore, and check emails as drafts. Confirm exact deadline, scoring start and listing dates against the staged configuration. |
| Jan 12-14 | Release candidate regression: full fantasy suite and local API test, before/at/after draft and privacy boundaries, old teams retired only in rehearsal, score parity and scheduled pipeline dry run. Confirm owner go and launch staffing; otherwise remain hidden. |
| Jan 15 | After go, regenerate and review prices, deploy reviewed config and migration, verify six October teams are retired without losing historical data, enable the flag, and smoke test live draft, privacy, leagues and leaderboard. Pause or roll back and keep hidden on failure. Contact players only with separate authorization. |
| Jan 16-17 | Check early entries, privacy, prices and pipeline results; compare a sample of scores independently. Monitor and correct failures before promoting further. |
| Feb 14-15 | Check just before and after the configured deadline in New York time: entries close, rosters reveal only afterward, scores and leaderboard remain correct. |

The automated acceptance test checks repository consistency and that this plan remains present; a passing test is not a live-launch approval or proof that the outstanding steps are complete.
