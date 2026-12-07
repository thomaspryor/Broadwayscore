// BRO-8798 VERIFY (BRO-8774 target "Codex picks >= 5/day"). Reads the real Codex runner summaries on
// BRO-4745 and passes only when the 7-day average of cards worked per day is at least 5. Read-only.
//
// Why not `cloud-worker-pick.js --list=15 --codex`: that is a snapshot of what is pickable right now.
// The Codex lanes run all day and take every fit card as it appears, so the snapshot reads 0 even on a
// day Codex worked 20 cards (2026-12-07: snapshot 0, 7-day average 21.1/day). It measures the queue
// after Codex drained it, not how many cards Codex picks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readCodexSummaries, codexPicksPerDay, CODEX_WINDOW_DAYS } = require('../../scripts/lib/board-targets.js');
const { graphql } = require('../../scripts/lib/linear-client.js');

const MIN_PER_DAY = 5;

test(`Codex works at least ${MIN_PER_DAY} cards a day (${CODEX_WINDOW_DAYS}-day average)`, async () => {
  const now = new Date();
  const summaries = await readCodexSummaries({ graphql, now });
  const r = codexPicksPerDay(summaries, { now });
  assert.ok(r && r.perDay !== null, `no Codex runner summary on BRO-4745 in ${CODEX_WINDOW_DAYS} days: the runner is down or its heading changed`);
  console.log(`codex picks/day ${r.perDay} (${r.worked} worked in ${r.runs} runs, ${CODEX_WINDOW_DAYS} days)`);
  assert.ok(r.perDay >= MIN_PER_DAY, `Codex picks/day ${r.perDay} < ${MIN_PER_DAY} (${r.worked} worked in ${r.runs} runs)`);
});
