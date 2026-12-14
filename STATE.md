# BRO-9323 state (2026-12-14 ~14:10)
DONE: fix + tests committed (urlPlaceHeld marker; shouldStampUrlPlaceHeld; full-body hash), ship-check run (Claude + Codex reviewers), 12/12 tests pass, red-then-green verified.
NOT DONE: landing on main. land.yml checks + E2E pass, but the final "Land" job (queue admission) was cancelled 3 times by landing-queue churn.
NEXT: git fetch origin main; if `git log origin/main..HEAD` is non-empty, re-create the ref:
  git push origin --delete land/job-linear-BRO-9323-mxnjpd0s; git push origin HEAD:refs/heads/land/job-linear-BRO-9323-mxnjpd0s
  then scripts/lib/wait-for-run.sh <land run id> 9
AFTER LAND: node scripts/linear-session.js report --issue=BRO-9323 --status=paused (RECHECK-AFTER land+21d), Outcome with ROOT-CAUSE/CLASS-GUARD scripts/lib/url-place-included.test.mjs/RED-THEN-GREEN/COUSINS/EFFECT (2 unjudged -> 0 after next Sunday drain marks the 2 held rows).
