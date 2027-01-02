# BRO-10086 state (2027-01-01 20:14 EST)
Done: fix, tests, reviews, receipt. Tip 2de1536fa52 is pushed to origin land/job/linear-BRO-10086-mydmd98q.
Remaining: Land run 53226555139 must finish green.
Next: `scripts/lib/wait-for-run.sh 53226555139`, then on up-to-date main `node --test tests/unit/mac-lane-refusal-replay.test.mjs`, then `node scripts/linear-session.js report --issue=BRO-10086 --status=done ...`.
This file is local only; do not land it.
