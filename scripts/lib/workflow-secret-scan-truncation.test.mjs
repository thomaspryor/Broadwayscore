// LIVE-DATA-LANE: traces the real .github/workflows via findGaps, whose script traces load live core data (BRO-9759); runs in check-corpus-drift.yml, not test.yml.
// BRO-9759: the transitive trace must never silently stop at its file cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { collectTransitiveSource } = require('./workflow-secret-scan.js');
const { findGaps } = require('../audit-workflow-secret-gaps.js');

test('collectTransitiveSource reports truncated=true when the cap leaves files unvisited', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trunc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `m${i}.js`), `require('./m${i + 1}.js');\n`);
  fs.writeFileSync(path.join(dir, 'm5.js'), 'process.env.KEY_AT_END;\n');
  const small = {}; collectTransitiveSource(path.join(dir, 'm0.js'), { maxFiles: 3, report: small });
  assert.equal(small.truncated, true);
  const full = {}; collectTransitiveSource(path.join(dir, 'm0.js'), { maxFiles: 60, report: full });
  assert.equal(full.truncated, false);
});

test('no real workflow-invoked script trace (incl. BRO-67 shapes) is truncated', () => {
  const truncations = [];
  findGaps(path.resolve(import.meta.dirname, '../../.github/workflows'), { truncations });
  assert.deepEqual(truncations, []);
});

test('findGaps surfaces a truncated trace through the truncations out-array (tiny cap)', () => {
  const truncations = [];
  findGaps(path.resolve(import.meta.dirname, '../../.github/workflows'), { truncations, maxFiles: 2 });
  assert.ok(truncations.length > 0, 'a 2-file cap must truncate real traces and report them');
  assert.ok(truncations.every((t) => t.script && t.unvisited > 0));
});
