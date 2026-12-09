import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { unresearched, loadRows } = require('./check-orphan-clusters-researched.js');
const { makeTmpDir } = require('./lib/tmpdir-for-tests.js');
const SCRIPT = new URL('./check-orphan-clusters-researched.js', import.meta.url).pathname;

test('pending-research or missing ids fail; any other status passes; a duplicate pending row still fails', () => {
  const rows = [
    { proposedId: 'a', status: 'pending-research', reason: 'Sources not yet tried' },
    { proposedId: 'b', status: 'parked-no-source', reason: 'Tried Playbill, theatrerecord: no dates.' },
    { proposedId: 'c', status: 'c' },
    { proposedId: 'e', status: 'c' }, { proposedId: 'e', status: 'pending-research' },
  ];
  assert.deepEqual(unresearched(rows, ['a', 'b', 'c', 'd', 'e']), ['a', 'd', 'e']);
});

test('CLI: empty id list is a usage error; pending and missing ids fail, researched ids pass (fixture file)', (t) => {
  const dir = makeTmpDir(t, 'orphan-researched-');
  const file = join(dir, 'clusters.json');
  writeFileSync(file, JSON.stringify([{ proposedId: 'p', status: 'pending-research' }, { proposedId: 'd', status: 'c' }]));
  const run = (...args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ORPHAN_CLUSTERS_FILE: file } }).status;
  assert.equal(run('--ids='), 2);
  assert.equal(run(), 2);
  assert.equal(run('--ids=p'), 1);
  assert.equal(run('--ids=missing'), 1);
  assert.equal(run('--ids=d'), 0);
  assert.equal(loadRows(file).length, 2);
});
