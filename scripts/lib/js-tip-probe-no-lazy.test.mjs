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

test('no scripts/** (js/mjs/cjs/ts) cat-file commit probe is unguarded', () => {
  const bad = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const r = `${rel}/${ent.name}`;
      if (ent.isDirectory()) { if (ent.name !== 'node_modules') walk(r); continue; }
      if (!/\.(js|mjs|cjs|ts)$/.test(ent.name) || /\.test\./.test(ent.name)) continue;
      fs.readFileSync(path.join(ROOT, r), 'utf8').split('\n').forEach((l, i) => {
        const commitProbe = (/-e\b/.test(l) && (/\^\{commit\}/.test(l) || /,\s*baseSha\]/.test(l))) || (/-t\b/.test(l) && /,\s*hash\]/.test(l));
        if (/cat-file/.test(l) && commitProbe && !/^\s*(\*|\/\/)/.test(l) && !guarded(l)) bad.push(`${r}:${i + 1}`);
      });
    }
  };
  walk('scripts');
  assert.deepEqual(bad, []);
});
