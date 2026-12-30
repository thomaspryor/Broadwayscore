BRO-8881: all code is on origin land/bro-8881-registry-gaps (39b01a9a6cb). Land run 52660800579: checks green, Land step hit merged-tree-tests ETIMEDOUT, failed jobs rerun at 02:54 UTC.
Next: 1) scripts/lib/wait-for-run.sh 52660800579 (if refused again: gh run rerun 52660800579 --failed)
2) once on main: gh workflow run outlet-registry-baseline-maintenance.yml --ref main, confirm success
3) node scripts/linear-session.js report --issue=BRO-8881 --status=paused with RECHECK-AFTER: 21 days after landing (do not land this STATE.md)
