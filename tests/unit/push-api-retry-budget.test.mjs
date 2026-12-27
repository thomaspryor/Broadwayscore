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

test('roomy budgets scale with time left, floor 9 at the tier edge, cap 20', () => {
  assert.equal(budget(270, 30), 9);
  assert.equal(budget(450, 30), 15);
  assert.equal(budget(810, 90), 9);
  assert.equal(budget(100000, 30), 20);
});

test('tight budgets keep the task #1847 caps', () => {
  assert.equal(budget(0, 90), 2);
  assert.equal(budget(269, 90), 2);
  assert.equal(budget(270, 90), 4);
  assert.equal(budget(809, 90), 4);
  assert.equal(budget(89, 30), 2);
  assert.equal(budget(269, 30), 4);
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
