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
test('a show outside this run gate set has aged out', () => {
  const m = mk(['broadcast-gate:checklist:a,z']);
  assert.deepEqual(resolveGatePassed('checklist', { gateShows: 'a' }, m), ['broadcast-gate:checklist:a,z']);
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

// BRO-8004 class guard: every gate that raises a `broadcast-gate:<gate>:<shows>` alert must also
// resolve it when the gate passes. Reverting either workflow call (or adding a gate without one) fails.
test('opening-night-broadcast.yml resolves the alert of every gate that raises one', () => {
  const { GATES } = require('./broadcast-gate-alert.js');
  const yml = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '.github/workflows/opening-night-broadcast.yml'), 'utf8');
  for (const gate of Object.keys(GATES)) {
    assert.match(yml, new RegExp(`broadcast-gate-alert\\.js ${gate} \\|\\|`), `workflow no longer raises the ${gate} gate alert (update this guard)`);
    assert.match(yml, new RegExp(`broadcast-gate-alert\\.js resolve ${gate} \\|\\| RESOLVE_RC`), `workflow never resolves the ${gate} gate alert once it passes (BRO-8004)`);
  }
});

// Ship-check finding: a drift check that CRASHED proves nothing, so it must never close an alert.
test('unverified (crashed-check) shows are not treated as passed', () => {
  const r = resolveGatePassed('drift', { gateShows: 'a,b', unverified: 'a' }, mk(['broadcast-gate:drift:a', 'broadcast-gate:drift:b']));
  assert.deepEqual(r, ['broadcast-gate:drift:b']);
});
test('workflow feeds crashed drift shows into the resolver as UNVERIFIED_LIST', () => {
  const yml = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '.github/workflows/opening-night-broadcast.yml'), 'utf8');
  assert.match(yml, /UNVERIFIED_SHOWS\+=\("\$SHOW"\)/);
  assert.match(yml, /UNVERIFIED_LIST="\$\(IFS=,; echo "\$\{UNVERIFIED_SHOWS\[\*\]\}"\)" node scripts\/lib\/broadcast-gate-alert\.js resolve drift/);
});

// Skeptic finding: resolveCondition must not claim success when the ledger write failed.
test('resolveCondition returns false when the ledger cannot be written', () => {
  const dir = makeTmpDir(after, 'gate-resolve-persist-');
  const ledger = path.join(dir, 'alert-ledger.json');
  fs.writeFileSync(ledger, JSON.stringify({ conditions: { k: { status: 'open', lastSeen: '2026-12-01T00:00:00Z' } } }));
  const { spawnSync } = require('node:child_process');
  const code = `const fs=require('fs');const r=require(${JSON.stringify(path.join(import.meta.dirname, 'owner-alert-router.js'))});fs.renameSync=()=>{throw new Error('EPERM')};fs.writeFileSync=()=>{throw new Error('EPERM')};console.log(String(r.resolveCondition('k',{reason:'t'})))`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, ALERT_LEDGER_PATH: ledger }, encoding: 'utf8' });
  assert.equal(r.stdout.trim().split('\n').pop(), 'false', r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).conditions.k.status, 'open');
});
