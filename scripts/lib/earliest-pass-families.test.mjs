// LIVE-DATA-LANE: reads data/audit/alert-ledger.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { earliestPass } = require('./earliest-pass.js');

// Live ledger: every open row must get an honest answer. A scheduled or quiet
// window has a time; an unknown cadence says so and never claims "never" (BRO-8568).
test('open ledger families never claim explicit resolution is impossible', () => {
  const { conditions } = JSON.parse(readFileSync(new URL('../../data/audit/alert-ledger.json', import.meta.url)));
  const now = Math.max(...Object.values(conditions).flatMap(row => [Date.parse(row.lastSeen), Date.parse(row.resolvedAt)]).filter(Number.isFinite));
  const ledgers = [{ path: 'ledger', conditions }];
  const opens = Object.entries(conditions).filter(([, row]) => row.status === 'open');
  for (const [key] of opens) {
    const r = earliestPass(ledgers, key, now);
    if (!r) continue;
    assert.equal(r.never, undefined, key);
    assert.ok(r.atMs === null ? /cadence.*unknown|explicit resolve/i.test(r.why) : Number.isFinite(r.atMs), key);
  }
});

test('unknown cadence is distinct from a scheduled or quiet window', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const conditions = { 'push-ledger-revert:example': { status: 'open', lastSeen: new Date(now).toISOString() } };
  const result = earliestPass([{ path: 'fixture', conditions }], 'push-ledger-revert:example', now);
  assert.equal(result.atMs, null);
  assert.equal(result.never, undefined);
  assert.match(result.why, /cadence.*unknown/i);
});
