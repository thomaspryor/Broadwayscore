import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { landColocatedAdvisory } = require('./land-local-check.js');

test('fractional remaining budget still runs each changed test file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fractional-timeout-'));
  try {
    const files = ['one.test.cjs', 'two.test.cjs'];
    for (const file of files) {
      fs.writeFileSync(path.join(root, file), `require('fs').writeFileSync(${JSON.stringify(path.join(root, file + '.ran'))}, 'yes');`);
    }
    const FT = {
      changedFiles: () => files,
      colocatedTests: () => files.map((file) => ({ file, tsx: false })),
      universeFor: () => ({}),
      gateFor: () => false,
    };
    const calls = [];
    const exec = (command, args, options) => {
      calls.push(options.timeout);
      if (args.includes(files[0]) && args.includes(files[1])) throw new Error('force individual retries');
      return execFileSync(command, args, options);
    };
    const result = landColocatedAdvisory({ root, base: 'base', head: 'head', FT, exec, now: () => 0, budgetMs: 30000.5 });
    assert.deepEqual(calls, [30000, 30000, 30000]);
    assert.deepEqual(result.warnings.map((warning) => warning.kind), ['together']);
    assert.deepEqual(result.notJudged, []);
    for (const file of files) assert.equal(fs.readFileSync(path.join(root, file + '.ran'), 'utf8'), 'yes');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
