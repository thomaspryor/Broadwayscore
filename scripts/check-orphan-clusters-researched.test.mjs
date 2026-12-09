import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { unresearched, loadRows } = require('./check-orphan-clusters-researched.js');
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

test('CLI: empty id list is a usage error; a real pending id fails against the current file', () => {
  assert.equal(spawnSync('node', [SCRIPT, '--ids='], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync('node', [SCRIPT], { encoding: 'utf8' }).status, 2);
  const pending = loadRows().find((r) => r.status === 'pending-research');
  if (pending) assert.equal(spawnSync('node', [SCRIPT, `--ids=${pending.proposedId}`], { encoding: 'utf8' }).status, 1);
  const done = loadRows().find((r) => r.status === 'c');
  if (done) assert.equal(spawnSync('node', [SCRIPT, `--ids=${done.proposedId}`], { encoding: 'utf8' }).status, 0);
});
