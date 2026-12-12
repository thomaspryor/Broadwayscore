import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const { openKeysWithPrefix, resolveOpenWithPrefix } = req('./resolve-open-conditions.js');
const { makeTmpDir } = req('./tmpdir-for-tests.js');

const ledger = { conditions: {
  'regional-promotion:validate-failed:a,b': { status: 'open' },
  'regional-promotion:validate-failed:c': { status: 'resolved' },
  'regional-go-live:a': { status: 'open' },
} };

test('openKeysWithPrefix picks only open keys under the prefix', () => {
  assert.deepEqual(openKeysWithPrefix(ledger, 'regional-promotion:validate-failed:'), ['regional-promotion:validate-failed:a,b']);
  assert.deepEqual(openKeysWithPrefix(null, 'x'), []);
});

test('resolveOpenWithPrefix resolves each open key and reports only those that persisted', () => {
  const calls = [];
  const router = { loadLedger: () => ledger, resolveCondition: (k, o) => { calls.push([k, o.reason]); return k.endsWith('a,b'); } };
  const done = resolveOpenWithPrefix(router, 'regional-promotion:validate-failed:', 'cleared');
  assert.deepEqual(done, ['regional-promotion:validate-failed:a,b']);
  assert.deepEqual(calls, [['regional-promotion:validate-failed:a,b', 'cleared']]);
});

import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

test('CLI with the real router: resolves on disk, exits 0, and exits 1 when the write cannot persist', (t) => {
  const dir = makeTmpDir(t, 'roc-');
  const f = join(dir, 'ledger.json');
  const seed = { conditions: { 'regional-promotion:validate-failed:x': { status: 'open', lastSeen: '2026-11-25T00:00:00Z' } } };
  writeFileSync(f, JSON.stringify(seed));
  const env = { ...process.env, ALERT_LEDGER_PATH: f };
  const script = new URL('./resolve-open-conditions.js', import.meta.url).pathname;
  const out = execFileSync('node', [script, 'regional-promotion:validate-failed:', 'test'], { env, encoding: 'utf8' });
  assert.match(out, /resolved 1 of 1/);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).conditions['regional-promotion:validate-failed:x'].status, 'resolved');
  // unwritable ledger: persist fails, so the CLI must say so
  writeFileSync(f, JSON.stringify(seed));
  chmodSync(f, 0o444); chmodSync(dir, 0o555);
  const r = spawnSync('node', [script, 'regional-promotion:validate-failed:', 'test'], { env, encoding: 'utf8' });
  chmodSync(dir, 0o755);
  if (process.getuid && process.getuid() === 0) return; // root ignores modes: cannot simulate a failed write
  assert.equal(r.status, 1);
});
