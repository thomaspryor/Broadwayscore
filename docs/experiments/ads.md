# Experiment: ads

Setup contract for any new experiment: [`README.md`](./README.md).
Plan: `sprint-plan-adsense.md` (BRO-5893).

## What's being tested

Does one fixed 300×250 Google AdSense unit on show pages (below the Critic
Scorecard, far from ticket buttons) earn more than it costs in TodayTix/Impact
commission?

- **Flag key**: `ads` (PostHog, project 332742, flag id 983957)
- **Variants**: `ads` / `no-ads`, 100% release rollout,
  `ensure_experience_continuity: false` (ads only render for signed-out
  visitors, so the test is anonymous-only)
- **State today**: **live at 50% `ads` / 50% `no-ads` since 2026-12-14 13:11 UTC**
  (owner's go on the project-thread decision card). The 4 weeks run to
  2027-01-11; readout then. Before launch it sat at 0% `ads`. `ADSENSE_CLIENT`
  and the `showInline` slot id are committed in `src/lib/ads.ts`, so the flag
  is the only switch: nobody sees an ad or loads the Google script until it
  moves off 0%.
- **At launch**: eligible visitors already log `no-ads` exposures
  (`$feature_flag_called`) while the flag sits at 0%, so count the 4 weeks
  (and set any PostHog experiment's start date) from the moment it moves to
  50/50, not from when the code shipped.
- **Client**: `src/components/ads/AdSlot.tsx` via `usePostHogFlag(ADS_FLAG)`;
  decision in `decideAdRender()` (`src/lib/ads.ts`)
- **Exposure timing (deliberate)**: the flag is read, and the exposure logged,
  when an eligible show page loads, before the reader scrolls. The metrics are
  per pageview, so every eligible pageview belongs in an arm. Do not move the
  read behind the scroll gate mid-test (BRO-9347 audit; guarded in
  `tests/unit/ads-decision.test.ts`).
- **Registry entry**: `scripts/lib/flag-registry.js` (`REGISTERED_FLAGS`)
- **Who never sees ads, whatever the flag says**: signed-in members, visitors
  while auth is still loading, the UK/EEA/CH (`bwsc_ad_region` cookie from
  `src/middleware.ts`), automated browsers, `?noads=1` / `bwsc_noads=1`, and
  anyone whose PostHog doesn't resolve the flag.

## Hypothesis

Total revenue per 1,000 real show-page pageviews (AdSense + Impact commission,
minus a Vercel Pro upgrade if one was needed) is higher in `ads` than in
`no-ads`, without a meaningful drop in ticket-click rate.

## Metrics

- **Primary (owner-agreed)**: total revenue per 1,000 real pageviews, per arm.
  AdSense earnings are entered by hand from the dashboard
  (`--adsense <dollars>`); Impact uses tracked actions joined by
  `subId1`/distinct_id (not paid commission, which lags ~2 months; `subId2` is
  taken by the ticket-button test).
- **Secondary**: `ticket_click` per 1,000 show-page pageviews per arm, with a
  95% confidence interval. Join on `$feature/ads`; only count people who
  resolved the flag.
- **Guardrail**: CLS p75 from `check-cwv-health`; AdSense impressions vs
  PostHog `ad_slot_rendered` (a large gap suggests invalid traffic).

## Who counts in which arm (BRO-9485, Dec 17 audit)

Do **not** build the arms from post-launch `$feature_flag_called` events or
from `$feature/ads` on events. posthog-js reports an exposure once per value
and answers a returning visitor's first page from flags cached on their last
visit, and before launch every visitor had cached `no-ads`. An exposure-only
roster drops returning `no-ads` readers (217 vs 17 in the first 2.5 days) and
misfiles returning `ads` readers whose first page back still said `no-ads`.
The readout takes each eligible person (any `ads` exposure, ever, plus a show
pageview since launch while signed out and outside UK/EEA/CH), and gives them
the arm PostHog's own hash gives their distinct_id (`scripts/lib/ads-test-roster.js`,
checked against 1,533 of 1,538 real exposures; the 5 misses are stale-cache
reports). Side effect worth knowing: a returning `ads` reader's first page back
after launch showed no ad, which slightly dilutes the ads arm (intent to treat).

Audit on Dec 17 (2.5 days in): ads served only in `ads` (1,158 filled units, 0
in `no-ads`), arms 870 vs 911 people (split check p=0.33), no UK/EEA, members,
crawler or headless exposures, `ticket_click` joins by person (it carries no
flag property), Impact actions join by subId1. Expect ~19k people and ~1,700
ticket clicks by Jan 11. Clicks bunch by reader, so the readout's interval is
per person (wider than a naive one): expect to resolve only a ~20-25% change in
ticket-click rate;
Impact commission rests on only ~60 conversions, so treat it as noisy and read
ticket clicks alongside it.

## Duration

4 weeks at 50/50 from the owner's "go". Readout: `node scripts/analyze-ads-test.js
--end "2027-01-11 13:11:00" --adsense <AdSense dollars for the same window>`
(UTC; it stops with a warning if the flag's variants or rollout changed). Decide these
rules now, before looking at any data.

## End states

- **Keep**: set the flag to 100% `ads`; the flag stays as the kill switch.
  Update the registry split.
- **Pull**: set the flag to 0% `ads`, then remove `AdSlot`, `src/lib/ads.ts`,
  `src/app/ads.txt`, the `google-adsense-account` meta tag, the flag-registry
  entry, the middleware region cookie and the firewall rule.
- **Run 4 more weeks** if the confidence interval straddles the threshold.

**Kill switch at any time**: set the flag to 100% `no-ads`. It takes effect on
the next page load with no rebuild.
