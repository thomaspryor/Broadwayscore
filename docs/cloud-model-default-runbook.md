# Model default and escalation (BRO-8289, BRO-9792)

Routine sessions run on Sonnet 5.6: `.claude/settings.json` sets `"model": "claude-sonnet-5-6"`, workers get it from `node scripts/session-model.js`, and `review-panelist` and `repo-sweeper` run on Sonnet. Opus (5.6) stays for P0, architecture or plan-review-tier work, CLAUDE.md §18 shared infrastructure and scoring logic. To escalate: start the child with `model` set to Opus plus `MODEL-REASON:` (runbook above), or switch a running session with `/model opus`. Fable is not used by default.

The settings key also reaches Mac and headless `claude` runs that pass no `--model`, so every machine that runs this repo needs claude CLI 2.1.354 or later (older ones answer `unrecognized_model` for 5.6). Check with `claude --version`; fix with `claude update`. GitHub jobs install a fixed version (`codex-runner.yml`, `codex-pr-lander.yml`): raise it in the same land as a model switch. `tests/unit/claude-cli-pin.test.mjs` fails until it is.

## Switches, watch and rollback

Quality guard (owner condition): `node scripts/model-quality-scorecard.js --switch=<date>` compares the 28 days before a switch with the days since (rework, extra land attempts, reverts, reopened cards, cost per landed card). It prints OK, WORSE or INSUFFICIENT DATA and exits 0 / 1 / 3.

| Switch date | What moved | Rollback if WORSE |
| --- | --- | --- |
| 2026-11-25 (default) | Routine default from Opus to Sonnet | Delete the `model` key and `_comment_model` in `.claude/settings.json`; set `review-panelist` and its line in `tests/unit/claude-agent-models.test.mjs` to the `DISPATCH_OPUS` id |
| 2026-12-24 (BRO-9792) | 5.5 to 5.6, same Sonnet/Opus split | Set these back from `-5-6` to `-5-5`: `DISPATCH_SONNET` and `DISPATCH_OPUS` in `scripts/lib/models.js`, `model` in `.claude/settings.json`, both files in `.claude/agents/`, and the ids in `tests/unit/claude-agent-models.test.mjs` and `tests/unit/model-table-single-source.test.mjs`. The board-workers scheduled task stores its own model, so set that back too |

Keep the scorecard after a rollback. `SOCIAL_WRITER` moved to 5.6 (BRO-9885); `REDDIT_SONNET` and `NEWSLETTER_WRITER` stayed on 5.5: the 5.6 test covered code work, not reader-facing copy.

## Retry after a model switch (BRO-9997)

After every switch to a newer worker model, retry the cards the older model gave up on. It costs one session and shows, on real work, whether the new model changes anything.

1. Pick two to four root-cause cards that were paused, parked or flagged again after a "fix". Skip a card another worker holds, one waiting on the owner, and one only waiting out its quiet days.
2. Confirm which model is running (`get_session`: `last_served_model`), and record it below.
3. Read every earlier attempt on the card first, parked branches included. Write down each attempt's cause, and check it against the raw case instead of taking it as given.
4. Build a replay of every past case on the card, with the data as it stood at that moment (`shows.json` at that commit, the original headline or page). Run it on main before changing anything: some cases may already be fixed.
5. Replay again after the fix, and also over inputs that should be refused. Report `CASES-COVERED: N of M`, with the cause of every uncovered case.
6. Land it, report on each card, and add a row here. "Caught in replay" is not "fixed": the card stays paused through its quiet days, and a new case reopens the row.

### Results

| Card | Earlier attempts | Fixed now | Why |
|---|---|---|---|
| BRO-8126, BroadwayWorld London reviews found late | Four worker pauses and two failed Codex tries. One title-filter fix landed; the main fix was built twice on branches and never landed. | Replay catches 8 of 9. Live, watching until 28 quiet days pass. | The branches needed a paid or blocked page read. BroadwayWorld's reviews are all in a free Google News feed, whose headline names show and house, so no page read is needed. Over all 88 headlines from October to December it files 39, each to the right show; the other 49 are shows not on our list, or a house the headline does not prove. The ninth (Cirque Alice) was not in our show list at the time, which is a show-discovery gap. |
| BRO-7401, Everything Theatre reviews found late | Three landed fixes (wrong web address, feed not read during openings, undated shows skipped), flagged again Dec 21. | 8 of 8, plus two reviews nobody had noticed were refused (Orlando, Nutcracker). | The Dec 21 cases were already fixed by BRO-8820 the next day. Replaying the outlet's 97 posts, beyond the card's cases, found the two silent refusals. |
| BRO-7757, login alarms that need nobody | Two rounds fixed a wrong test route in November; the alarm came back in December. | 9 of 9 false alarms now stay quiet, and the 1 real one still files the same day. | Earlier rounds fixed one outlet's false reading at a time. The shared cause: the check filed a card on first sight of a login the Mac renews by itself every 6 hours. |

Run of 2026-12-26 on Opus 5.6 (`last_served_model` checked). Three cards are too few to rank models. What found the remaining causes was replaying every recorded case with the data of that day, so do step 4 whichever model runs the retry.
