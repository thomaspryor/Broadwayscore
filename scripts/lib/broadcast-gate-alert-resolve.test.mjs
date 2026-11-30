import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveGatePassed } = require('./broadcast-gate-alert.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

const mk = (keys) => { const open = new Set(keys); const seen = [];
  return { seen, open, resolveFn: (k) => { seen.push(k); return open.delete(k); }, openKeysFn: () => [...open] }; };

test('single and multi-show keys resolve once every show in them passed; others stay open', () => {
  const m = mk(['broadcast-gate:checklist:a', 'broadcast-gate:checklist:b,c', 'broadcast-gate:checklist:d', 'broadcast-gate:checklist:e,f', 'broadcast-gate:drift:a']);
  const r = resolveGatePassed('checklist', { gateShows: 'a,b,c,d,e,f', breached: 'f', overridden: 'd' }, m);
  assert.deepEqual(r, ['broadcast-gate:checklist:a', 'broadcast-gate:checklist:b,c']);
  assert.deepEqual([...m.open].sort(), ['broadcast-gate:checklist:d', 'broadcast-gate:checklist:e,f', 'broadcast-gate:drift:a']);
});
test('a show outside this run gate set is never treated as passed', () => {
  const m = mk(['broadcast-gate:checklist:a,z']);
  assert.deepEqual(resolveGatePassed('checklist', { gateShows: 'a' }, m), []);
});
test('a throwing resolver never throws out of the gate', () => {
  const log = { error() {} };
  const r = resolveGatePassed('drift', { gateShows: 'a' }, { resolveFn: () => { throw new Error('x'); }, openKeysFn: () => ['broadcast-gate:drift:a'], log });
  assert.deepEqual(r, []);
});
test('unknown gate and empty inputs', () => {
  assert.throws(() => resolveGatePassed('nope', {}, mk([])), /unknown broadcast gate/);
  assert.deepEqual(resolveGatePassed('checklist', {}, mk(['broadcast-gate:checklist:a'])), []);
});
test('real router: an open Cloud 9 condition becomes resolved, which is what check-alert-condition-absent reads', () => {
  const dir = makeTmpDir(after, 'gate-resolve-');
  const ledger = path.join(dir, 'alert-ledger.json');
  const key = 'broadcast-gate:checklist:cloud-9-west-end-2026';
  fs.writeFileSync(ledger, JSON.stringify({ conditions: { [key]: { status: 'open', lastSeen: '2026-11-23T15:45:42.089Z' } } }));
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'broadcast-gate-alert.js'), 'resolve', 'checklist'], {
    env: { ...process.env, GATE_SHOWS: 'cloud-9-west-end-2026', BREACHED_LIST: '', OVERRIDDEN_LIST: '', ALERT_LEDGER_PATH: ledger }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const c = JSON.parse(fs.readFileSync(ledger, 'utf8')).conditions[key];
  assert.equal(c.status, 'resolved');
  assert.ok(c.resolvedAt);
});
