// BRO-9632: shard push stagger. Runs the real bash helper + checks the workflow wires it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const sec = (...a) => execFileSync('bash', ['-c', 'source scripts/lib/push-stagger.sh; push_stagger_seconds "$@"', '_', ...a], { encoding: 'utf8' }).trim();

test('slot maps to slot*step, capped', () => {
  assert.equal(sec('0'), '0');
  assert.equal(sec('3'), '90');
  assert.equal(sec('6'), '180');
  assert.equal(sec('10'), '300');
  assert.equal(sec('11'), '0');
  assert.equal(sec('4', '10', '25'), '10');
  assert.equal(sec('2', '10', '25'), '20');
});
test('non-shard runs and junk never wait', () => {
  for (const v of ['', 'abc', '-1', '1.5']) assert.equal(sec(v), '0');
});
test('leading-zero slot is decimal, not octal', () => assert.equal(sec('08'), '240'));
test('llm-ensemble-score wires the stagger before push-with-retry', () => {
  const y = readFileSync('.github/workflows/llm-ensemble-score.yml', 'utf8');
  const a = y.indexOf('push_stagger_sleep "${INPUT_SHARD}"');
  const b = y.indexOf('push-with-retry.sh 5 "HEAD:${{ github.ref_name }}"');
  assert.ok(a > 0 && b > a, 'stagger must precede the push');
});
test('api push emits attempt_phases probe', () => {
  assert.match(readFileSync('scripts/lib/push-via-git-api.sh', 'utf8'), /push-api-probe attempt_phases/);
});
