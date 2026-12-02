// LIVE-DATA-LANE: reads data/audit/alert-ledger.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { earliestPass } = require('./earliest-pass.js');

// Every open family, including future additions, must avoid an unsupported
// claim that an explicit resolution can never happen. Use ledger time so this
// remains meaningful even when a checkout's ledger is old.
test('open ledger families do not claim explicit resolution is impossible', () => {
  const { conditions } = JSON.parse(readFileSync(new URL('../../data/audit/alert-ledger.json', import.meta.url)));
  const now = Math.max(...Object.values(conditions).flatMap(row => [Date.parse(row.lastSeen), Date.parse(row.resolvedAt)]).filter(Number.isFinite));
  const ledgers = [{ path: 'ledger', conditions }];
  const impossible = Object.entries(conditions).filter(([, row]) => row.status === 'open')
    .filter(([key]) => earliestPass(ledgers, key, now)?.never).map(([key]) => key);
  assert.deepEqual(impossible, []);
});

test('unknown cadence is distinct from a scheduled or quiet window', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const conditions = { 'coverage-holes:example': { status: 'open', lastSeen: new Date(now).toISOString() } };
  const result = earliestPass([{ path: 'fixture', conditions }], 'coverage-holes:example', now);
  assert.equal(result.atMs, null);
  assert.equal(result.never, undefined);
  assert.match(result.why, /cadence.*unknown/i);
});
