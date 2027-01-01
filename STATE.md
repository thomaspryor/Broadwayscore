# BRO-10493 state (2027-01-01 21:10Z)
Done: fix pushed as land/bro-10493-thin-copy-3 (reviewed: ship-check pass). Two earlier lands were refused (live-data test, now isolated; a source pin, now satisfied).
17 thin copies refetched (run 53195869406): 6 now hold more or full text.
Remaining: 1) Land run green. 2) enrich-reviews.yml (cron 22:30Z) runs settle-live-wrong-production.js --apply and releases the files.
3) On main: node --test scripts/lib/live-wrong-production-settlement.test.mjs, then count files still returned by votedHidden() (was 57), then report done.
Next command: gh run list --workflow=land.yml --branch land/bro-10493-thin-copy-3 --limit 1
