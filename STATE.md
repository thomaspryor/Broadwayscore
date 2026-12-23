# BRO-8949 state (2026-12-23)
Done: 3 commits on job/linear-BRO-8949-my0oo06b, pushed as land/bro-8949-gap-tally (land run 51453352215).
- URL_FIND tally exhaustion (owner 2-3 real tries), paid_tier_host_skipped settled + voided when lifted.
- Dry run: write-off candidates 0 -> 326. Ship-check recorded pass.
Remaining: confirm land run green (gh run view 51453352215), then on main:
  node --test scripts/lib/gap-route-exhaustion.test.mjs
  node scripts/linear-session.js report --issue=BRO-8949 --status=done ...
Next gaps: 763 waiting (271 url_find_unreadable_cooldown, 239 no_free_tier, 85 walled waiting login).
