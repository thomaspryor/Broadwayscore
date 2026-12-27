# BRO-9477: aggregator rebuild budget and LBO checkout

Audited against main at 06c40e22b on 2026-12-18. The rebuild job's
15-minute cap was raised to 30 minutes by BRO-9539 (93578d4eb). Its comment
reports that the rebuild grew from 7 to 12 minutes; it does not establish why.
The acceptance test passes on this main. The available checkout is shallow, so
its rebuild history cannot establish whether a December 12 code change caused
the slowdown. The historical Actions logs require GitHub authentication in this
environment. Do not infer a regression or enable the experimental row cache from
these observations alone.

## Per-step budget

`node scripts/audit-push-retry-budgets.js --json` reports the following for the
rebuild job, in seconds. These are audit estimates, not measured run durations:

| Component | Seconds | Basis |
| --- | ---: | --- |
| Fingerprint memo restore | 180 | Explicit three-minute step timeout |
| Other non-push steps | 569 | Audit estimate, including steps without explicit timeouts |
| Public push | 240 | Push deadline |
| Push residual | 530 | Audit estimate for work past the deadline |
| Remaining | 281 | 1800 minus the preceding estimates |

The 749 seconds for all other steps include the restore. The audit cannot know
the actual rebuild duration because the rebuild step has no explicit timeout;
its estimate must not be treated as a 12-minute allowance. The other steps
include repository and private-data checkouts, Node setup and npm ci, drift
sync and restore, rebuild and its advisory, private review-text and core-data
pushes, and the collection dispatch check. Several do not have explicit step
timeouts. Using the comment's 12-minute rebuild as a separate allowance along
with the estimated 180-second restore and 770-second public push leaves only
130 seconds for every other step. This is a planning illustration, not a sum
of independent measured worst cases. Fetch successful and cancelled run timings
and set a defensible budget for each step before concluding 30 minutes is ample.

## Dirty LBO file

`checkout-core-data` copies private core files into `data/`, including the
publicly tracked `audience-reviews-lbo.json`; `push-core-data` also lists it as
private core data. A different private snapshot can therefore leave that tracked
file dirty before the public push. In the rebuild job the public commit stages
only `data/audit/`, and the public push runs before `push-core-data`. A dirty
LBO file can block the retry script's rebase. The 2026-12-18 local private copy
and the public HEAD have identical JSON across all 184 top-level keys, so this
checkout does not reproduce the incident. A workflow change is still needed to
handle the file before the public push; decide its public/private ownership and
preserve legitimate job changes when doing so. Do not publish private data merely
to clear a dirty worktree.
