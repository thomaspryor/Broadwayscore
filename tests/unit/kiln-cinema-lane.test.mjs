// BRO-10258: retirement is a private-data operation after code landing.
// Exercise the real collector without reading the private catalog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { collectLane } = require('../../scripts/lib/unit-test-collection.js');
const acceptance = 'tests/unit/kiln-cinema-rows-retired.test.mjs';
const ordinary = 'tests/unit/ordinary.test.mjs';
const liveControl = 'tests/unit/control-live-data.test.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiln-cinema-lane-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  fs.mkdirSync(path.join(root, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(root, acceptance), '// LIVE-DATA-LANE: checks applied private-data retirements\n');
  fs.writeFileSync(path.join(root, ordinary), '');
  fs.writeFileSync(path.join(root, liveControl), '');
  return root;
}

test('pending Kiln retirements do not block the code landing that precedes them', (t) => {
  const root = fixture(t);
  assert.deepEqual(collectLane(root, 'all'), [liveControl, ordinary]);
});

test('Kiln retirement acceptance stays in the scheduled live-data lane', (t) => {
  const root = fixture(t);
  assert.deepEqual(collectLane(root, 'live'), [liveControl, acceptance]);
});

test('ordinary unit tests still block main and unrelated live tests still gate Land', (t) => {
  const root = fixture(t);
  assert.deepEqual(collectLane(root, 'blocking'), [ordinary]);
  assert.ok(collectLane(root, 'all').includes(liveControl));
});
