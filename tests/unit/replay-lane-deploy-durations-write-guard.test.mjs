// BRO-8909: --write must refuse (exit 2, file untouched) on a sample set too small to trust.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve('scripts/replay-lane-deploy-durations.js');
const DATA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ldd-')), 'lane-deploy-durations.json');
fs.writeFileSync(DATA, '{"fixture":true}\n');

test('--write with zero usable samples exits 2 and leaves the committed file alone', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-'));
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho \'{"workflow_runs":[]}\'\n', { mode: 0o755 });
  const before = fs.existsSync(DATA) ? fs.readFileSync(DATA, 'utf8') : null;
  const r = spawnSync('node', [SCRIPT, '--from=2026-12-06T22:00:00Z', '--to=2026-12-07T08:30:00Z', '--write'], { env: { ...process.env, LANE_DEPLOY_DURATIONS_OUT: DATA, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /refusing --write/);
  assert.equal(fs.existsSync(DATA) ? fs.readFileSync(DATA, 'utf8') : null, before);
});

test('--runs with --write is refused as a partial sample set', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fakegh-'));
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho \'{"workflow_runs":[]}\'\n', { mode: 0o755 });
  const r = spawnSync('node', [SCRIPT, '--from=2026-12-06T22:00:00Z', '--to=2026-12-07T08:30:00Z', '--write', '--runs=1'], { env: { ...process.env, LANE_DEPLOY_DURATIONS_OUT: DATA, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /partial sample set/);
});
