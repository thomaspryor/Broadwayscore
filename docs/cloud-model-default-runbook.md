# Model default and escalation (BRO-8289, BRO-9792)

Routine sessions run on Sonnet 5.6: `.claude/settings.json` sets `"model": "claude-sonnet-5-6"`, workers get it from `node scripts/session-model.js`, and `review-panelist` and `repo-sweeper` run on Sonnet. Opus (5.6) stays for P0, architecture or plan-review-tier work, CLAUDE.md §18 shared infrastructure and scoring logic. To escalate: start the child with `model` set to Opus plus `MODEL-REASON:` (runbook above), or switch a running session with `/model opus`. Fable is not used by default.

The settings key also reaches Mac and headless `claude` runs that pass no `--model`, so every machine that runs this repo needs claude CLI 2.1.354 or later (older ones answer `unrecognized_model` for 5.6). Check with `claude --version`; fix with `claude update`. GitHub jobs install a fixed version (`codex-runner.yml`, `codex-pr-lander.yml`): raise it in the same land as a model switch. `tests/unit/claude-cli-pin.test.mjs` fails until it is.

## Switches, watch and rollback

Quality guard (owner condition): `node scripts/model-quality-scorecard.js --switch=<date>` compares the 28 days before a switch with the days since (rework, extra land attempts, reverts, reopened cards, cost per landed card). It prints OK, WORSE or INSUFFICIENT DATA and exits 0 / 1 / 3.

| Switch date | What moved | Rollback if WORSE |
| --- | --- | --- |
| 2026-11-25 (default) | Routine default from Opus to Sonnet | Delete the `model` key and `_comment_model` in `.claude/settings.json`; set `review-panelist` and its line in `tests/unit/claude-agent-models.test.mjs` to the `DISPATCH_OPUS` id |
| 2026-12-24 (BRO-9792) | 5.5 to 5.6, same Sonnet/Opus split | Set these back from `-5-6` to `-5-5`: `DISPATCH_SONNET` and `DISPATCH_OPUS` in `scripts/lib/models.js`, `model` in `.claude/settings.json`, both files in `.claude/agents/`, and the ids in `tests/unit/claude-agent-models.test.mjs` and `tests/unit/model-table-single-source.test.mjs`. The board-workers scheduled task stores its own model, so set that back too |

Keep the scorecard after a rollback. `REDDIT_SONNET` and `SOCIAL_WRITER` stayed on 5.5: the 5.6 test covered code work, not reader-facing copy.
