// LIVE-DATA-LANE: pins the recorded older backfill in the real ledger (BRO-9899 acceptance check).
// BRO-9899: the BRO-9891 backfill stopped at March 2026; the outlet's West End and Off-West End
// reviews from before then were never ingested. The row must name the run that read them, and keep
// saying how far back it went.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { loadLedger } = createRequire(import.meta.url)('./outlet-feed-backfill.js');

test('onceaweektheatre older history backfill is recorded with its run', () => {
  const row = loadLedger()['onceaweektheatre|onceaweektheatre.com'];
  assert.equal(row.via, 'lookback');
  assert.match(row.note, /BRO-9899: .*April 2024.*February 2026.*\b\d{11}\b/);
});
