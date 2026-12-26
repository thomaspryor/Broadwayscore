// BRO-9111: the app's person files must survive a run with missing private
// data (empty manifest) and must never fail the site build. Requires the real
// writer in scripts/lib/people-mobile-write.js.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { shrinkFloorReason, writePeopleShards } = require('../../scripts/lib/people-mobile-write.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tmpDirWith(files) {
  const dir = makeTmpDir(after, 'people-mobile-');
  for (const f of files) fs.writeFileSync(path.join(dir, f), '{"x":{"n":"X","c":[]}}');
  return dir;
}
const buckets = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i.toString(16).padStart(3, '0'), { [`p${i}`]: { n: `P${i}`, c: [] } }]));
const existing = (kind, n) => Array.from({ length: n }, (_, i) => `${kind}-${i.toString(16).padStart(3, '0')}.json`);

test('shrinkFloorReason: empty or under half of the existing set is refused', () => {
  assert.equal(shrinkFloorReason(0, 0), null);
  assert.equal(shrinkFloorReason(5, 0), null);
  assert.match(shrinkFloorReason(0, 900), /0 files built/);
  assert.match(shrinkFloorReason(400, 900), /under 50%/);
  assert.equal(shrinkFloorReason(450, 900), null);
  assert.equal(shrinkFloorReason(1000, 900), null);
});

test('empty manifest (no people built) keeps every existing file', () => {
  const dir = tmpDirWith([...existing('cast', 20), ...existing('creative', 10)]);
  const r = writePeopleShards(dir, { cast: {}, creative: {} });
  assert.ok(r.kept && r.kept.length === 2, 'both kinds trip the floor');
  assert.equal(r.removed, 0);
  assert.equal(fs.readdirSync(dir).length, 30);
});

test('one kind collapsing keeps everything (no half-replaced set)', () => {
  const dir = tmpDirWith([...existing('cast', 20), ...existing('creative', 10)]);
  const r = writePeopleShards(dir, { cast: buckets(20), creative: buckets(2) });
  assert.deepEqual(r.kept, ['creative: 2 files built, 10 on disk (under 50%)']);
  assert.equal(r.written, 0);
  assert.equal(fs.readdirSync(dir).length, 30);
});

test('a normal run writes changed files and removes ones no longer produced', () => {
  const dir = tmpDirWith([...existing('cast', 4), 'cast-fff.json']);
  const r = writePeopleShards(dir, { cast: buckets(4), creative: buckets(1) });
  assert.equal(r.kept, null);
  assert.equal(r.files, 5);
  assert.equal(r.removed, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'cast-fff.json')));
  const again = writePeopleShards(dir, { cast: buckets(4), creative: buckets(1) });
  assert.equal(again.written, 0, 'unchanged files are not rewritten');
});

test('prebuild.sh never runs generate-people-mobile.js unguarded under set -e', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'scripts/prebuild.sh'), 'utf8').split('\n');
  const calls = lines.map((l, i) => [l, i]).filter(([l]) => !/^\s*#/.test(l) && /generate-people-mobile\.js/.test(l));
  assert.ok(calls.length > 0, 'prebuild.sh runs the generator');
  for (const [l, i] of calls) {
    const cmd = l.trimEnd().endsWith('\\') ? `${l} ${lines[i + 1]}` : l;
    assert.match(cmd, /\|\|/, `unguarded generator call at prebuild.sh:${i + 1}: ${l.trim()}`);
  }
});
