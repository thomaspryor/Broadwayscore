import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * BRO-4688: the Git Data API fallback's default attempt count must scale with
 * the caller's remaining PUSH_DEADLINE_SEC instead of stopping at a flat 6.
 * Real case: Audit Aggregator Review Gap run 50106646191 (2026-12-17) lost 6
 * straight ref races in ~70s and discarded 17 committed files with ~838s of
 * its 900s budget left at fallback start (GIT_NET_TIMEOUT_SEC=30).
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = path.join(ROOT, 'scripts', 'lib', 'push-api-retry-budget.sh');

function budget(remaining, net) {
  return Number(execFileSync('bash', ['-c', `source "${LIB}"; api_fallback_max_retries "$1" "$2"`, '_', String(remaining), String(net)], { encoding: 'utf8' }).trim());
}

test('the 2026-12-17 incident budget gets far more than 6 attempts', () => {
  assert.equal(budget(838, 30), 20);
});

test('attempts scale with the time left (15s each), cap 20', () => {
  assert.equal(budget(270, 30), 18);
  assert.equal(budget(450, 30), 20);
  assert.equal(budget(810, 90), 20);
  assert.equal(budget(100000, 30), 20);
});

test('BRO-10088: ~110s left (Ingest Review URLs run 52138467975) is more than two lost races', () => {
  assert.equal(budget(110, 90), 7);
  assert.equal(budget(200, 90), 13);
});

test('never fewer attempts than the task #1847 tiers gave', () => {
  assert.equal(budget(0, 90), 2);
  assert.equal(budget(29, 90), 2);
  assert.equal(budget(90, 30), 6);
  for (let s = 0; s <= 1200; s += 7) for (const net of [30, 90]) {
    const old = s < net * 3 ? 2 : s < net * 9 ? 4 : Math.min(20, Math.max(6, Math.floor(s / net)));
    assert.ok(budget(s, net) >= old, `${s}s/${net}`);
  }
});

test('bad input falls back safely instead of erroring', () => {
  assert.equal(budget('', ''), 2);
  assert.equal(budget('abc', '0'), 2);
  assert.equal(budget('0900', '030'), 20);
});

test('push-with-retry.sh uses the helper, not an inline flat cap', () => {
  const src = readFileSync(path.join(ROOT, 'scripts', 'lib', 'push-with-retry.sh'), 'utf8');
  assert.match(src, /source "\$SCRIPT_DIR\/push-api-retry-budget\.sh"/);
  assert.match(src, /_api_max_retries_default=\$\(api_fallback_max_retries "\$_api_remaining_sec" "\$GIT_NET_TIMEOUT_SEC"\)/);
  assert.doesNotMatch(src, /_api_max_retries_default=6\b/);
});
