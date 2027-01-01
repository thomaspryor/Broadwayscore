# BRO-10403 state (2027-01-01, 00:35 ET)
Done: all 185 unsafe response readers in 140 files fixed; scan gate + tests written. Each part has a reviewer SHIP and a recorded pass.
Split into 10 land branches because the reviewer refuses a change it cannot see whole: land/bro10403-b1 ... b10.
b1-b9 = the fixes (disjoint files). b10 = scripts/lib/response-error-listener-scan.js + .test.mjs; its tree-wide test only passes once b1-b9 are on main.
Left:
1. `gh run list --workflow=land.yml --limit 40 | grep bro10403`: confirm b1-b9 landed.
2. If b10's run failed because a part was not on main yet: `gh run rerun <b10 run id>`.
3. On an up-to-date main: `node --test scripts/lib/response-error-listener-scan.test.mjs`. If the scan names a file, a newer commit added a reader: fix it on a new branch.
4. `node scripts/linear-session.js report --issue=BRO-10403 --status=done ...`
