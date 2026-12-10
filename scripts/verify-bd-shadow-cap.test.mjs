/**
 * BRO-7285 RECHECK-AFTER acceptance: after the shadow lane's per-run Bright Data cap
 * went live (2026-12-10), the daily web_unlocker2 total in the provider-spend ledger
 * stays under the 1750 ceiling. Reads LIVE repo data on purpose (like
 * verify-provider-spend-streak.test.mjs); red means the claim was disproven.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEDGER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'audit', 'provider-spend-daily.jsonl');
const FIRST_FULL_DAY = '2026-12-11';
const CEILING = 1750;
const CHECKABLE_FROM = Date.parse('2026-12-14T00:00:00Z');

test('Bright Data unlocker requests stay under the ceiling on full days after the shadow cap', {
  skip: Date.now() < CHECKABLE_FROM && 'not checkable before 2026-12-14',
}, () => {
  const rows = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .filter((r) => r.day >= FIRST_FULL_DAY && r.providers?.brightdata?.status === 'ok');
  assert.ok(rows.length >= 2, `need 2+ measured days since ${FIRST_FULL_DAY}, have ${rows.length}`);
  for (const r of rows) {
    assert.ok(r.providers.brightdata.unlockerReqs <= CEILING, `${r.day}: ${r.providers.brightdata.unlockerReqs} unlocker requests > ${CEILING}`);
  }
});
