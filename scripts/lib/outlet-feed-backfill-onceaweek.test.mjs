// LIVE-DATA-LANE: pins the recorded backfill row in the real ledger (BRO-9891 acceptance check).
// BRO-9891: onceaweektheatre's feed was added without reading its history ("baseline"),
// so about 25 published reviews were never ingested. The row must name the run that did.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { loadLedger } = createRequire(import.meta.url)('./outlet-feed-backfill.js');

test('onceaweektheatre history backfill is recorded with its run', () => {
  const row = loadLedger()['onceaweektheatre|onceaweektheatre.com'];
  assert.equal(row.via, 'lookback');
  assert.match(row.note, /\b\d{11}\b/);
});
