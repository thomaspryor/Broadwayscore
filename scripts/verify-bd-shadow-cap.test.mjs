/**
 * BRO-7285 acceptance: the Bright Data daily breaker no longer trips on most days. Reads LIVE repo data on purpose
 * (like verify-provider-spend-streak.test.mjs); red means the breaker is mis-sized again, or its check stopped.
 * The judgment lives in scripts/lib/bd-breaker-health.js: days tripped, never a request total against a fixed number.
 * RECHECK-GREEN-TODAY: the last trip was 2026-12-12, one trip day in the 14 days to 2026-12-25.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const { bdBreakerHealth } = createRequire(import.meta.url)('./lib/bd-breaker-health.js');
const read = (f) => fs.readFileSync(new URL(`../data/audit/${f}`, import.meta.url), 'utf8');

for (const zone of ['web_unlocker2', 'serp_api1']) {
  test(`Bright Data breaker is not chronically tripping: ${zone}`, () => {
    const rows = read('breaker-transitions.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const verdict = bdBreakerHealth({ rows, state: JSON.parse(read('bd-circuit-breaker.json')), zone });
    assert.ok(verdict.ok, verdict.reason);
  });
}
