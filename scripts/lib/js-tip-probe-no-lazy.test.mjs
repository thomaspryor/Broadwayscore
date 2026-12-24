// BRO-9847 (follow-up to BRO-4688): every JS `git cat-file -e <tip>^{commit}`
// probe must set GIT_NO_LAZY_FETCH=1, or in a blob:none clone it lazy-fetches
// the whole history. Static guard over the known landing files + a sweep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILES = { 'scripts/lib/land-branch.js': 4, 'scripts/land.js': 1, 'scripts/visual-approval-land.js': 2 };
const guarded = (line) => /GIT_NO_LAZY_FETCH|NO_LAZY\b/.test(line);

for (const [file, expected] of Object.entries(FILES)) {
  test(`${file}: every cat-file commit probe sets GIT_NO_LAZY_FETCH`, () => {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
    const probes = lines.map((l, i) => [l, i + 1]).filter(([l]) => /'cat-file',\s*'-e'/.test(l));
    assert.equal(probes.length, expected, `${file}: expected ${expected} probes, found ${probes.length} (update FILES if intentional)`);
    for (const [l, n] of probes) assert.ok(guarded(l), `${file}:${n} probes a commit without GIT_NO_LAZY_FETCH`);
  });
}

test('NO_LAZY in land-branch.js really sets GIT_NO_LAZY_FETCH=1', () => {
  const s = fs.readFileSync(path.join(ROOT, 'scripts/lib/land-branch.js'), 'utf8');
  assert.match(s, /const NO_LAZY = \{ env: \{ \.\.\.process\.env, GIT_NO_LAZY_FETCH: '1' \} \}/);
});

test('no other scripts/*.js probe uses an unguarded cat-file -e <x>^{commit}', () => {
  const dirs = ['scripts', 'scripts/lib'];
  const bad = [];
  for (const d of dirs) for (const f of fs.readdirSync(path.join(ROOT, d))) {
    if (!/\.(js|mjs)$/.test(f) || /\.test\./.test(f)) continue;
    const rel = `${d}/${f}`;
    fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').forEach((l, i) => {
      if (/'cat-file',\s*'-e'/.test(l) && /\^\{commit\}/.test(l) && !guarded(l)) bad.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});
