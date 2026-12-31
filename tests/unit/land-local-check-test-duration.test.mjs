// RULE21 / BRO-10313: bound the actual suite and catch repository I/O escaping
// its mocks, even on a full clone where nonexistent fixture SHAs fail quickly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runWithinBudget } = require('../../scripts/lib/land-local-check.js');
const root = fileURLToPath(new URL('../../', import.meta.url));
const suite = 'scripts/lib/land-local-check.test.mjs';

test('land-local-check suite finishes within 60 seconds without git against the real checkout', async (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'llc-test-duration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const preload = path.join(dir, 'git-boundary.cjs');
  const escaped = path.join(dir, 'escaped.jsonl');
  const output = path.join(dir, 'suite.tap');
  // Observe the actual subprocess boundary, not a copy of the test's mock.
  // Refuse escaped git before it can fetch, mutate or wait on the real checkout.
  // Real git in the suite's temporary fixture repositories still runs normally.
  fs.writeFileSync(preload, `
    const cp = require('node:child_process');
    const fs = require('node:fs');
    const path = require('node:path');
    const original = cp.spawnSync;
    cp.spawnSync = function(command, args = [], options = {}) {
      const cwd = args[0] === '-C' ? args[1] : (options.cwd || process.cwd());
      if (command === 'git' && path.resolve(cwd) === ${JSON.stringify(path.resolve(root))}) {
        fs.appendFileSync(${JSON.stringify(escaped)}, JSON.stringify(args) + '\\n');
        return { status: 1, stdout: '', stderr: 'real checkout git refused by duration guard' };
      }
      return original.call(this, command, args, options);
    };
  `);
  const env = { ...process.env, LAND_LOCAL_COLOCATED_DISABLE: '0' };
  // The nested runner must emit TAP, not the parent runner's binary protocol.
  delete env.NODE_TEST_CONTEXT;
  const fd = fs.openSync(output, 'w');
  const started = performance.now();
  let code;
  try {
    code = await runWithinBudget(process.execPath,
      ['--require', preload, '--test', '--test-reporter=tap', suite],
      { cwd: root, env, budgetMs: 60_000, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  const elapsed = Math.round(performance.now() - started);
  const tap = fs.readFileSync(output, 'utf8');
  const leaks = fs.existsSync(escaped) ? fs.readFileSync(escaped, 'utf8') : '';
  assert.equal(code, 0, `suite failed or exceeded its 60s budget (${elapsed}ms):\n${tap}`);
  assert.match(tap, /# tests [1-9]\d*\b/, 'the real suite ran');
  assert.match(tap, /# fail 0\b/, tap);
  assert.equal(leaks, '', `fixture commits escaped to real git:\n${leaks}`);
  t.diagnostic(`${suite}: ${elapsed}ms; ${tap.match(/# tests (\d+)/)[1]} tests; no real-checkout git`);
});
