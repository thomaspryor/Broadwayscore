# Opening-night watch and morning-after audit (cloud): record only

Unlike the other files here, NO routine reads this file. Both routines below
carry their whole instructions in their own prompt, so editing this file
changes nothing they do. It exists so `config/mac-retired.json` can name a
checkable replacement for the Mac's `com.bwsc.opening-night-monitor`
(retired 2026-10-11, BRO-4638), and so the gap below is written down.

| Routine | Schedule (America/New_York) | What it does |
|---|---|---|
| Opening night live watch (Broadway) | daily 23:17 | For shows opening TODAY: checks the pipeline runs (opening-night-orchestrator.yml, opening-night-poller.yml, opening-night-express.yml, scoring, rebuild, deploy), fixes stuck ones, compares live reviews with the BWW roundup, DTLI and Playbill. One pass per run (BRO-7152): the repeat passes belong to `press-night-watchdog.yml`. Logs to the routine-log ledger (BRO-6130) as "Opening-night watch <date>". |
| Opening night morning-after audit (Broadway) | daily 06:47 | For shows that opened YESTERDAY or today: pastes the press-night record (its prompt names `scripts/press-night-audit-summary.js`, which does not exist; BRO-6067 shipped instead as `scripts/lib/press-night-audit-note.js`, which `scripts/linear-brain.js` applies to every "Opening-night audit <date>" card, flagging a FAIL or UNKNOWN record at the top), audits coverage and quality against the same aggregators, fixes through the CI fix route. Logs to a Linear "Opening-night audit <date>" card. |

Both were enabled, and both last ran successfully on 2026-10-25
(checked with the scheduled-task list, BRO-6216).

## Gap against the Mac monitor

The Mac launcher (`scripts/opening-night-monitor-launch.js`) picked shows
more broadly than the orchestrator's gates, on purpose, to catch the shows
those gates skip. The routines pick shows by opening date only
(`scripts/lib/opening-night-selection.js`), so a show the orchestrator skips
for another reason is still seen, but one with a wrong or missing
openingDate is not. Nothing replaced that part.

## Repeat passes (BRO-7152)

The live watch used to repeat itself by sleeping 30 minutes in a background
command inside one cloud run. Background work in a scheduled run can be
killed once the reply ends; on 2026-10-21 the watch stopped after one pass.
The scheduled task now makes one pass and stops. The repeats are made by
`press-night-watchdog.yml` (started by `press-night-clock.yml`, live on
Broadway nights, every 10 minutes from the lane start to embargo +3h), which
records a `WATCHDOG PASS n` line every 30 minutes, plus a final one, on the
routine-log ledger card BRO-6130 under the same "Opening-night watch <night>"
title (`scripts/lib/opening-night-watch-pass.js`). Guarded by
`scripts/opening-night-watch.test.mjs`.

The scheduled task's step 5 now reads: one pass only, no waiting or sleeping
in the session; the watchdog's pass lines on BRO-6130 are the repeat record.
