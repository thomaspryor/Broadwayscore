# related-shows-position (BRO-5989)

Pre-registered 2026-10-25, before any arm data exists.

## Question
Do mobile visitors who land on a `/show/*` page from Google view a second page more often when a compact related-shows row sits right after the reviews card?

## Arms (PostHog flag `related-shows-position`, id 992842, 50/50, sticky on)
- `control`: page unchanged.
- `compact-after-reviews`: `RelatedShowsCompactAB` renders up to 5 `MiniShowCard`s right after the Critic Scorecard card (reviews stay above). The bottom "Shows You Might Like" sections stay in both arms.
- Desktop (viewport > 639px) never reads the flag, so it is never exposed. Shows with no reviews yet get no row. Every linked show passes `isShowIndexable`.

## Metric
Primary: among persons exposed on mobile (those with a `related_shows_ab_exposed` event; do NOT filter on the `$feature/related-shows-position` event property, posthog-js stamps it on desktop and unexposed events too), the share whose first exposed session landed on a show page from a search engine and viewed a second page (`$pageview` count >= 2). The analysis unit is the person, matching the randomization unit (distinct_id), first exposed session only. Exposure fires on mount, not on scroll, so most exposed users never see the row; the measured effect is intent-to-treat and diluted accordingly. Secondary: `related_shows_ab_click` per exposed session. Guardrail: Critic Scorecard card visibility and score-badge render unchanged (visual QA), no drop in session pageviews for control.
Exposure events: `$feature_flag_called` and `related_shows_ab_exposed` (props: `flag`, `variant`, `show_id`). Click event: `related_shows_ab_click`.

## Data window
Only events at or after the PostHog proxy cutover, 2026-10-23 02:11Z, and only after the flag is live in production. Earlier data is undercounted by blockers.

## Sample size
Two-sided two-proportion z-test, alpha 0.05, power 0.80, computed by `sampleSizePerArm` in `scripts/lib/related-shows-ab.js`.
- Card spec, absolute 15% to 20% multi-page share: **906 per arm** (1,812 total).
- Traffic: ~8k show-page search landers per 28 days; measured since the cutover (2026-10-23 to 25): 737 landers, 63% mobile, so ~5k eligible mobile landers per 28 days (~180/day). 906 per arm takes about 11 days.
- Measured post-cutover baseline is higher than the card's 15%: 19.0% mobile (88 of 463), 20.1% desktop. Against that baseline a 15% relative lift (19.0% to 21.85%) needs 3,140 per arm (~35 days), a 20% relative lift (to 22.8%) needs 1,797 per arm (~20 days). Fix one stopping n before looking: run to 3,140 per arm (about 35 days) unless the owner picks the smaller 906 design; no peeking at the 906 floor, which is powered only for 15% to 20%.

Known limits: the row mounts after the flag resolves (up to a 5s poll), so a user already scrolled past the reviews card can see content shift; visitors whose PostHog never loads are never exposed (same in both arms).

## Rules
Do not change rollout, stop the flag, or declare a winner without the owner (`memory/feedback_ab_test_guardrails.md`).

## Result monitor (BRO-6271)

**Retired 2026-12-01 (BRO-8609).** The commands below were deleted with the
experiment. To rerun them, check out commit `72a904118f2` (main just before
removal), where both scripts and their libs still exist.

Readout: `node scripts/analyze-related-shows-ab.js --json`. The cumulative
query selects each person's first `related_shows_ab_exposed` session after
the cutover. The denominator is exposed people; the numerator is people
whose selected session landed on a show page from search and had at least
two pageviews. Search landers are also reported separately. The exposure
event supplies mobile eligibility, as defined above. Repeat exposures and
later sessions do not add trials. Only aggregate counts leave PostHog.

Monitor: `node scripts/monitor-related-shows-ab.js --dry-run`. It uses the
shared weekly runner, alerts on suppressed, degenerate, or malformed results,
and sends a one-time review nudge only at **3,140 per arm**, with healthy
data. The 906 floor and p-value never trigger readiness. Failed delivery
leaves the alert eligible to retry. State belongs in
`data/audit/related-shows-ab-monitor-state.json`; dry runs send and save nothing.
Neither command changes the flag or names a winner.

**Scheduling:** runs weekly inside `monitor-gate-ab.yml` (state file in its
guarded commit loop). Advisory only; it must not become a blocking gate.

**Alert policy (BRO-6868):** a few percent of exposed people never have a
first-session pageview (blockers, dropped events). They stay in the
denominator as non-converters in both arms, so the result is suppressed only
when either arm exceeds 10% or the arms differ by more than 2 points
(`MAX_MISSING_SHARE`, `MAX_MISSING_SHARE_GAP`; a gap biases the arm difference
by about gap x 19%, and the test is sized for ~2.85 points). A join-gap-only
problem below the planned sample is log-only (nobody is waiting on a readout).
Anything else (people in both arms, an unhealthy flag, a missing arm, no new
exposed people in 5+ days) emails right away with the subject tag
`ACTION NEEDED`, at most once per six days. Join-gap problems email only once
both arms reach 3,140.

Cost per run: one read-only PostHog flag GET and one cumulative HogQL query
(the shared query helper can retry three times). No scraper or LLM calls.
At most one alert is eligible per run, with a six-day data-problem cooldown
and a permanent successful-delivery stamp for readiness. The shared mail
transport can retry a send up to four times. Live verification requires the
PostHog key; offline fixtures do not establish live query compatibility.

## Conclusion (2026-12-01, BRO-8609)

Read out at the pre-registered stopping n (3,140 per arm), data window
2026-10-23 02:11Z to 2026-12-01:

| Arm | Exposed people | Search landing + second pageview | Share |
|---|---|---|---|
| control | 3,949 | 466 | 11.8% |
| compact-after-reviews | 3,992 | 467 | 11.7% |

Two-sided z = -0.14, p = 0.89. Flag health ok, 0 people in both arms,
missing first-session pageviews 3.4% / 3.5% (inside the 10% / 2-point
limits). No detectable effect: the difference is -0.1 points with a 95%
confidence interval of about -1.5 to +1.3 points, so an effect smaller than
roughly 1.5 points either way is not ruled out.

The frozen state file holds the monitor's last snapshot (2026-12-01 03:40Z:
3,942 / 3,990 exposed, p = 0.871). The table above is a later run of the
analyzer the same day, so the counts differ slightly; both are past the
stopping n and agree on the result.

Owner decision (2026-12-01): keep control. `RelatedShowsCompactAB`, the page
wiring, the monitor step in `monitor-gate-ab.yml`, and the analysis/monitor
scripts and tests were removed. `data/audit/related-shows-ab-monitor-state.json`
is kept frozen as the historical readout. The PostHog flag (id 992842) is
archived (active:false), not deleted, for reproducibility. The bottom
"Shows You Might Like" sections are unchanged.

Rollback: reverting the removal commit alone is not enough. The flag is
inactive, so the component would see no variant and stay on control. Revert
the commit and set flag 992842 back to active with its 50/50 split.
