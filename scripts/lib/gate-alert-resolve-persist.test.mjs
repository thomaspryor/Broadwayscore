import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { resolveGatePassed } = require('./broadcast-gate-alert.js');

test('aged-out members and unknown keys close only with sufficient evidence', () => {
  const keys = ['broadcast-gate:checklist:a,old', 'broadcast-gate:checklist:unknown', 'broadcast-gate:checklist:b,old', 'broadcast-gate:drift:a,old'];
  const run = (input) => resolveGatePassed('checklist', input, { openKeysFn: () => keys, resolveFn: () => true });
  assert.deepEqual(run({ gateShows: 'a,b', breached: 'b' }), [keys[0]]);
  assert.deepEqual(run({ gateShows: 'a,b' }), keys.slice(0, 3));
  assert.deepEqual(run({ gateShows: 'a,b', unverified: 'a' }), [keys[2]]);
  assert.deepEqual(run({ gateShows: 'a,b', overridden: 'a' }), [keys[2]]);
  assert.deepEqual(run({}), []);
});

test('ledger write failure reports false and leaves the condition open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-persist-'));
  try {
    const ledger = path.join(dir, 'ledger.json');
    fs.writeFileSync(ledger, JSON.stringify({ conditions: { k: { status: 'open' } } }));
    const router = require.resolve('./owner-alert-router.js');
    const code = `const fs=require('fs');const r=require(${JSON.stringify(router)});fs.renameSync=()=>{throw Error('EPERM')};console.log(r.resolveCondition('k'))`;
    const result = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, ALERT_LEDGER_PATH: ledger }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'false');
    assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).conditions.k.status, 'open');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
