// BRO-8798 VERIFY (BRO-8774 target "Codex picks >= 5/day"). Reads the committed board-targets ledger
// (data/audit/board-targets.jsonl, one row a night from data-health-check.yml's board-targets-check.js
// --record) and passes only when its newest nightly row is fresh and its codex-picks value is at least 5.
// No secrets: the nightly recheck runs VERIFY in checksEnv, which strips LINEAR_API_KEY, so a test that
// called Linear itself could never pass there.
//
// codex-picks is board-targets.js codexPicksPerDay: the 7-day average of the runner summaries' "N card(s)
// worked" headings on BRO-4745. That counts attempts, so a card retried in two runs counts twice; the
// distinct cards per day over 2026-12-01..06 were 10-21 (from the same summaries' per-card lines), still
// well above 5.
//
// Why not `cloud-worker-pick.js --list=15 --codex`: that is a snapshot of what is pickable right now. The
// Codex lanes run all day and take every fit card as it appears, so the snapshot reads 0 even on a day
// Codex worked 20 cards (2026-12-07: snapshot 0, ledger 21.9/day).
//
// RECHECK-GREEN-TODAY: the 2026-12-07 nightly row says codex-picks 21.9, so this passes the day it lands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readLedger } = require('../../scripts/lib/board-targets.js');

const MIN_PER_DAY = 5;
// The nightly row is written once a day; 3 days covers a dropped cron tick or two (GitHub drops this repo's
// crons for up to ~12h) without letting a dead runner hide behind an old row.
const MAX_ROW_AGE_DAYS = 3;

test(`Codex works at least ${MIN_PER_DAY} cards a day (newest nightly board-targets row)`, () => {
  const rows = readLedger().filter((r) => r && r.kind === 'nightly' && r.values && Number.isFinite(Date.parse(r.ts)));
  assert.ok(rows.length, 'no nightly row in data/audit/board-targets.jsonl');
  const newest = rows.reduce((m, r) => (Date.parse(r.ts) > Date.parse(m.ts) ? r : m));
  const ageDays = (Date.now() - Date.parse(newest.ts)) / 86_400_000;
  assert.ok(ageDays <= MAX_ROW_AGE_DAYS, `newest nightly row is ${ageDays.toFixed(1)} days old (${newest.ts}): the nightly board-targets job is not running`);
  const v = newest.values['codex-picks'];
  console.log(`codex picks/day ${v} (nightly row ${newest.date})`);
  assert.ok(typeof v === 'number', `codex-picks unknown on ${newest.date}: ${JSON.stringify(newest.unknown || [])}`);
  assert.ok(v >= MIN_PER_DAY, `Codex picks/day ${v} < ${MIN_PER_DAY} on ${newest.date}`);
});
