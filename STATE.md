# STATE: BRO-8077 (2026-12-28). Do not land this file.

## Done
- Repo side: one squashed commit (tag `b8077-presquash` = same tree before the squash) pushed to `land/job/linear-BRO-8077-my7k9akv`.
  Land run: https://github.com/thomaspryor/Broadwayscore/actions/runs/52365389520 (in progress at 14:21 local, landings today take about 35 min).
- Local test floor passed on the merged tree; all hook suites pass on the candidate Mac copies.

## Remaining, in order
1. `scripts/lib/wait-for-run.sh 52365389520 45`, then `git fetch origin main`. If it failed, fix and re-land (never force-push the land ref; use a `-2` name).
2. `bash scripts/_b8077-install.sh` (in this commit; it refuses if the change is not on origin/main or a Mac master changed since the merge).
   It installs the 6 hooks and the GATES.md line in `~/.claude`, commits only those 7 files.
3. `git -C ~/.claude push origin HEAD:main` (its pre-push hook runs run-all.sh). NOT `claude-sync push`: that does `git add -A` and would sweep in other sessions' uncommitted memory, settings and skills files. Fetch and rebase only if behind.
4. `node scripts/check-cloud-parity.js` (expect 0 drifted), then on an up-to-date main checkout:
   `node scripts/check-alert-condition-absent.js --key-b64 Y2xvdWQtcGFyaXR5LWRyaWZ0`
5. Report done on BRO-8077 with that output as `--verification`, plus ROOT-CAUSE, PREVENTION, RED-THEN-GREEN, EFFECT and `FOLLOW-UPS: none`.
   Red then green: mac-master-hooks test with the old hooks 37 pass / 16 fail, with the fix 53 / 0. Parity before: 19 compared, 4 drifted.

Roll back the Mac side: `git -C ~/.claude revert <commit>`.
