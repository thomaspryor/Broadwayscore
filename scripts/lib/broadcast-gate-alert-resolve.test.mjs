import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveGatePassed } = require('./broadcast-gate-alert.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

test('resolves only the open per-show conditions of the gate that passed', () => {
  const seen = [];
  const open = new Set(['broadcast-gate:checklist:a', 'broadcast-gate:checklist:b']);
  const resolveFn = (k) => { seen.push(k); return open.delete(k); };
  assert.deepEqual(resolveGatePassed('checklist', 'a, c,', { resolveFn }), ['a']);
  assert.deepEqual(seen, ['broadcast-gate:checklist:a', 'broadcast-gate:checklist:c']);
  assert.deepEqual([...open], ['broadcast-gate:checklist:b']);
});
test('a throwing resolver never throws out of the gate', () => {
  const log = { error() {} };
  assert.deepEqual(resolveGatePassed('drift', 'a', { resolveFn: () => { throw new Error('x'); }, log }), []);
});
test('unknown gate and empty list', () => {
  assert.throws(() => resolveGatePassed('nope', 'a', { resolveFn: () => true }), /unknown broadcast gate/);
  assert.deepEqual(resolveGatePassed('checklist', '', { resolveFn: () => true }), []);
});
test('real router: an open Cloud 9 condition becomes resolved, which is what check-alert-condition-absent reads', () => {
  const dir = makeTmpDir(after, 'gate-resolve-');
  const ledger = path.join(dir, 'alert-ledger.json');
  const key = 'broadcast-gate:checklist:cloud-9-west-end-2026';
  fs.writeFileSync(ledger, JSON.stringify({ conditions: { [key]: { status: 'open', lastSeen: '2026-11-23T15:45:42.089Z' } } }));
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'broadcast-gate-alert.js'), 'resolve', 'checklist'], {
    env: { ...process.env, PASSED_LIST: 'cloud-9-west-end-2026', ALERT_LEDGER_PATH: ledger }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const c = JSON.parse(fs.readFileSync(ledger, 'utf8')).conditions[key];
  assert.equal(c.status, 'resolved');
  assert.ok(c.resolvedAt);
});
