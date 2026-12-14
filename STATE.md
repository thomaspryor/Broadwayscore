# BRO-7356 state (2026-12-14)
Done: fix committed (71f29251a85, b3db63d2437, a52bf43a97e; tip 5ad83003ecc with Review-Receipt), ship-check pass recorded,
pushed to land/job/linear-BRO-7356-mxndi7li, land.yml run 49315787972 (checks green, Land step was in progress).
Card BRO-7356 reported In Review with ROOT-CAUSE/CLASS-GUARD/RED-THEN-GREEN/COUSINS/EFFECT and RECHECK-AFTER 2027-01-04.
Remaining:
1. bash scripts/lib/wait-for-run.sh 49315787972 20   (if it failed: gh run view 49315787972 --log-failed | tail -40, fix, re-run scripts/merge-worktree-to-main.sh)
2. git fetch origin main && git log origin/main --oneline -40 | grep BRO-7356   (confirm landed)
3. node scripts/linear-session.js report --issue=BRO-7356 --status=paused --summary="Landed <sha>; RECHECK-AFTER: 2027-01-04" --verification="node --test tests/unit/codex-runner.test.mjs on main: pass"
