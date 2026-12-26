import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs'; import path from 'node:path';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { offenders } = require('./check-private-industry-costs.js');
const { makeTmpDir } = require('./lib/tmpdir-for-tests.js');
const src = 'Industry source: weekly operating budget (Oct 2026)';

test('flags only numeric cost with an industry source', () => {
  const d = { shows: { a: { weeklyRunningCost: 1, weeklyRunningCostSource: src }, b: { weeklyRunningCost: null, weeklyRunningCostSource: src }, c: { weeklyRunningCost: 1, weeklyRunningCostSource: 'Variety' } } };
  assert.deepEqual(offenders(d), ['a']);
});
test('malformed input throws, never "OK"', () => {
  for (const bad of [{}, null, { shows: [] }]) assert.throws(() => offenders(bad));
});
test('CLI exits 1 on offender and does not echo the figure on parse failure', (t) => {
  const dir = makeTmpDir(t, 'pic-');
  const f = path.join(dir, 'c.json');
  fs.writeFileSync(f, JSON.stringify({ shows: { a: { weeklyRunningCost: 123456, weeklyRunningCostSource: src } } }));
  const r = spawnSync('node', [path.join(import.meta.dirname, 'check-private-industry-costs.js'), f], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.ok(!(r.stdout + r.stderr).includes('123456'));
  fs.writeFileSync(f, '{"weeklyRunningCost": 123456,');
  const r2 = spawnSync('node', [path.join(import.meta.dirname, 'check-private-industry-costs.js'), f], { encoding: 'utf8' });
  assert.equal(r2.status, 2); assert.ok(!(r2.stdout + r2.stderr).includes('123456'));
});
