---
name: feedback_forecast_finish_before_reporting
description: "Before reporting any batch/queue/backlog work as fixed, project its finish date from the LIVE measured rate and the real schedule; unit tests passing is not enough"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 12bb3cbc-3123-4956-9529-0ead7b07d820
  modified: 2026-12-07T23:05:56.124Z
---

For any backlog work (gap recovery, archive queues, sweeps, rescores), "the parts pass tests" is not the bar. Measure the live drain rate, multiply by the hours the drainer actually runs, and project days to empty BEFORE telling the owner it is fixed. If it won't empty in ~14 days, that is the next defect: fix it now, unasked.

**Why:** 2026-12-07 the owner had to ask daily before each throughput gap surfaced (refused fixed pace, 25 min/night lane, 24h drain vs ~12 days of work). Each was a rate-vs-backlog mismatch that one division would have caught. Owner: "There's just one every single time... I need to come in and check myself every day."

**How to apply:** every hourly update on a batch, run `node scripts/backlog-forecast.js` (BRO-8898, if landed) or do the division by hand; report the projected finish date in the plain-English update; treat any FAIL as work to do now. See [[feedback_investigate_premise_before_scaling]].
