# Experiment: popup-account-offer

Setup contract for any new experiment: [`README.md`](./README.md). Card: BRO-9366.

## What's being tested

Does offering a free account in the passive pop-up (the sign-in box, headline
"Never miss an opening night") get more people onto the email list than today's
opening-night email form?

- **Flag key**: `popup-account-offer` (PostHog project 332742, flag id 1254282)
- **Variants**: `control` (today's email form) / `account` (free-account sign-in box),
  50/50, 100% rollout, `ensure_experience_continuity: false` (signed-out visitors only)
- **Owner decision**: "Yes, run the 50/50 test" (2026-12-18), "Yes, go live" on the
  built screenshots (2026-12-19). Prior context: 2026-12-09 call to keep the email
  pop-up with no global change without proof (BRO-7692).
- **Who is in it**: Broadway pages only, passive triggers only (exit intent on desktop,
  scroll depth / return visitor on phones). West End, money-gate and other active asks
  always show the email form (`passiveAskVariant()` in `src/lib/gate-logic.ts`).
- **Arm label**: every passive `gate_modal_shown` on Broadway carries `ask_variant`
  (`email` / `account` / `unresolved`). Only resolved assignments count as arms
  (`popupArmLabel()`).
- **Kill switch**: set `control` to 100% (or delete the flag; a missing flag = email form).

## Hypothesis and decision metric

Primary: per person shown the pop-up, the share who join the list afterwards
(pop-up email or sign-in after first pop-up; sign-ins auto-join the list).
Baseline (Dec 2026): email form converts ~1.5-1.9% of people shown.

Read with `node scripts/analyze-email-gate-funnel.js --days=21` (`byAskVariant`), cross-checked
against Formspree `auth-auto` joins. Sample: ~440 shown per arm (about 3 weeks at
Dec 2026 traffic). Readout ~2027-01-09. Owner picks the winner; never auto-switched.

## Known limits

- Open tabs keep their resolved flag until reload, so a rollback takes effect on next page load.
- Sign-in completion is a proxy for a list join; confirm against Formspree before the call.
