# BRO-8526 state (2026-11-30)
Done: branch job/linear-BRO-8526-mx2p8jbo pushed to land/job/linear-BRO-8526-mx2p8jbo @ f374e20aa1bc.
Fixes: lease fixture (prior land refusal), live-data-lane pins BSC_REPO_ROOT, PREBUILD_OUTPUTS disposable (+parity test),
headroom busy check on cache-writing command lines, fail-closed pgrep, symlinked temp home refused, lazy sizing, report floor separate.
Real runs: freed 4.7GB then 4.2GB (BRO-8393 reclaimed); df 33 -> 39.6 GiB; ESCALATE + LOW DISK post shown.
Remains: follow the land run; then on main run: node --test scripts/gc-merged-worktrees.test.mjs ; df >= 40 GiB not yet met
(remaining space = unlanded BRO-8416 worktrees with real edits, personal data). RECHECK-AFTER: 2026-12-06.
Next command: gh run list --branch land/job/linear-BRO-8526-mx2p8jbo --limit 1
