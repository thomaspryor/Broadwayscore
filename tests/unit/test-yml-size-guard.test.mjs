// BRO-10334: GitHub will not start a run from a workflow file over 500 KB (docs: Actions limits), so CI would
// just stop. Fail 50 KB early. test.yml reached 503,886 bytes, mostly comments in its on.push.paths list.
// No manifest line needed: scripts/lib/unit-test-collection.js collects tests/unit/*.test.mjs by glob (NODE_TEST_DIRS).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.github/workflows');
const MAX_BYTES = 450_000;

test(`every workflow file stays under ${MAX_BYTES} bytes`, () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes('test.yml'), 'workflow directory not found');
  const over = files
    .map((f) => ({ f, bytes: statSync(path.join(DIR, f)).size }))
    .filter((x) => x.bytes > MAX_BYTES);
  assert.deepEqual(over, [], 'Shrink the file: keep history in commit messages rather than comments, or move steps into a reusable workflow or composite action.');
});
